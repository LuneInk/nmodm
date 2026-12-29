import { newerRelease } from '../../../shared/releaseVersion'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowRight,
  ArrowUpRight,
  Download,
  FolderOpen,
  HardDrive,
  Network,
  RefreshCw,
  Settings2,
  Trash2,
  Wrench,
} from 'lucide-react'
import { Badge, Button, IconButton, Menu, Modal, Notice, Segments, readableError, useUI } from '../components/UI'
import { manager, useOperation, type PageProps } from '../hooks/useManager'
import type { DownloadProgress, Me3Status, ToolLatestInfo } from '../types'

type TaskId = 'me3-portable' | 'me3-installer' | 'easytier' | 'vcredist'
type Tool = 'me3' | 'easytier'
type Release = ToolLatestInfo & { error?: string }
type Probe = Me3Status & { selected: string | null; bundled?: boolean; error?: string }
type Tier = Awaited<ReturnType<Window['electronAPI']['getEasyTierToolStatus']>> & { error?: string }
const native = import.meta.env.MODE === 'tauri'
const validate = <T extends { success: boolean; error?: string }>(result: T) => {
  if (!result.success) throw Error(result.error || 'Operation failed')
  return result
}

export default function Me3Page({
  gameId = 'nightreign',
  onBusyChange,
  onNavigate,
  disabled,
  sourceKey,
  onChanged,
  me3Release,
  checkingMe3,
  onCheckMe3,
}: Partial<PageProps> & {
  disabled?: boolean
  sourceKey?: string
  onChanged?: () => void
  me3Release?: Release
  checkingMe3?: boolean
  onCheckMe3?: () => Promise<void>
} = {}) {
  const { t } = useTranslation('desk')
  const ui = useUI(),
    { busy: working, run } = useOperation(onBusyChange)
  const busy = working || !!disabled
  const [me3, setMe3] = useState<Probe | null>(null)
  const [et, setEt] = useState<Tier | null>(null)
  const [mode, setMode] = useState<'portable' | 'full'>('portable')
  const [pre, setPre] = useState<'stable' | 'beta'>('stable')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [release, setRelease] = useState<Partial<Record<Tool, Release>>>({})
  const [checking, setChecking] = useState<Partial<Record<Tool, boolean>>>({})
  const [task, setTask] = useState<TaskId | null>(null)
  const [progress, setProgress] = useState<DownloadProgress>()
  const [canceling, setCanceling] = useState(false)
  const [installer, setInstaller] = useState<string>()
  const [system, setSystem] = useState<{
    status: Awaited<ReturnType<Window['electronAPI']['checkSystemStatus']>>
    paths: Awaited<ReturnType<Window['electronAPI']['getSoftwarePaths']>>
    processes: string[] | null
  }>()
  const ticket = useRef(0),
    selection = useRef(false)
  const refresh = async () => {
    const n = ++ticket.current
    setLoading(true)
    setError('')
    try {
      const [probe, tier] = await Promise.all([
        manager<Probe>(gameId, 'me3-status'),
        window.electronAPI.getEasyTierToolStatus(),
      ])
      if (n !== ticket.current) return
      setMe3(probe)
      setEt(tier)
      if (!selection.current) setMode(probe.fullInstalled && !probe.portableInstalled ? 'full' : 'portable')
    } catch (e) {
      if (n === ticket.current) setError(readableError(e))
    } finally {
      if (n === ticket.current) setLoading(false)
    }
  }
  useEffect(() => {
    void refresh()
    const off = window.electronAPI.onDownloadProgress((event) => {
      if (['me3-portable', 'me3-installer', 'easytier', 'vcredist'].includes(event.taskId)) setProgress(event)
    })
    return () => {
      ticket.current++
      off?.()
    }
  }, [gameId, sourceKey])
  const check = async (tool: Tool) => {
    if (tool === 'me3' && onCheckMe3) return onCheckMe3()
    setChecking((c) => ({ ...c, [tool]: true }))
    try {
      const info = await (tool === 'me3'
        ? window.electronAPI.getMe3Latest()
        : window.electronAPI.getEasyTierLatest(pre === 'beta'))
      if (!info?.tagName) throw Error(t('kit.noRelease'))
      setRelease((r) => ({ ...r, [tool]: info }))
    } catch (e) {
      setRelease((r) => ({
        ...r,
        [tool]: { tagName: '', prerelease: false, ...r[tool], error: readableError(e) },
      }))
    } finally {
      setChecking((c) => ({ ...c, [tool]: false }))
    }
  }
  const checkSystem = () =>
    void run(async () => {
      const api = window.electronAPI
      const [status, paths, report] = await Promise.all([
        api.checkSystemStatus(),
        api.getSoftwarePaths(),
        api.getRunningProcesses().catch(() => null),
      ])
      setSystem({ status, paths, processes: report?.success ? report.processes : null })
    })
  const decideInstaller = (action: 'folder' | 'start' | 'cancel') => {
    if (!installer || busy) return
    const path = installer
    setInstaller(undefined)
    void run(async () => {
      const api = window.electronAPI
      if (action === 'cancel') {
        await api.cancelMe3Installer?.(path)
        return
      }
      if (action === 'folder') {
        validate(await api.installMe3Installer(path))
        ui.toast(t('kit.manualOpened'), 'info')
        return
      }
      if (!api.runMe3Installer) throw Error(t('kit.pickAgain'))
      const result = await api.runMe3Installer(path)
      if (result.cancelled) {
        ui.toast(t('kit.pickAgain'), 'info')
        return
      }
      validate(result)
      if (!result.submitted) throw Error(t('kit.pickAgain'))
      ui.toast(t('kit.submitted'), 'info')
    })
  }
  const install = async (path: string) => {
    if (native) {
      setInstaller(path)
      return
    }
    if (!(await ui.ask({ title: t('kit.run'), detail: path, confirm: t('kit.continue') }))) return
    validate(await window.electronAPI.installMe3Installer(path))
    ui.toast(t('common:ui.me3_installation_complete'))
    await refresh()
  }
  const existing = () =>
    void run(async () => {
      const { path } = validate(await window.electronAPI.browseMe3Installer())
      if (path) await install(path)
    })
  const cancel = async () => {
    if (!task || canceling) return
    setCanceling(true)
    try {
      validate(await window.electronAPI.cancelDownload(task))
      ui.toast(t('cancelled'), 'info')
    } catch (e) {
      ui.fail(e)
    } finally {
      setCanceling(false)
    }
  }
  const download = (id: TaskId) =>
    void run(async () => {
      const api = window.electronAPI
      if (id === 'vcredist') {
        if (
          !(await ui.ask({
            title: t(native ? 'kit.runtimePage' : 'me3_page:fix_runtime'),
            detail: t(native ? 'kit.runtimeInfo' : 'kit.runtime'),
            confirm: t(native ? 'kit.openPage' : 'kit.continue'),
          }))
        )
          return
        if (native) {
          validate(await api.fixVcredist())
          ui.toast(t('kit.runtimeOpened'), 'info')
          return
        }
      }
      setProgress(undefined)
      setTask(id)
      try {
        if (id === 'me3-installer') {
          const { installerPath } = validate(await api.downloadMe3Installer())
          if (installerPath) await install(installerPath)
          else ui.toast(t('common:ui.complete_2'))
          return
        }
        validate(
          await (id === 'me3-portable'
            ? api.downloadMe3Portable()
            : id === 'easytier'
              ? api.downloadEasyTierTool(pre === 'beta')
              : api.fixVcredist()),
        )
        ui.toast(t(native ? 'kit.verified' : 'common:ui.complete_2'))
        await refresh()
        if (id === 'me3-portable') onChanged?.()
      } catch (e) {
        if (!/cancelled|canceled|已取消/i.test(readableError(e))) throw e
      } finally {
        setTask(null)
        setProgress(undefined)
      }
    })
  const cleanup = async () => {
    if (
      !(await ui.ask({
        title: t('common:ui.clear_incomplete_downloads'),
        detail: t(native ? 'kit.cleanupTools' : 'kit.cleanup'),
        confirm: t('clear'),
        danger: true,
      }))
    )
      return
    void run(async () => {
      const { removed } = validate(await window.electronAPI.cleanupIncompleteDownloads())
      ui.toast(t('kit.removed', { count: removed.length }))
    })
  }
  const uninstall = async () => {
    if (
      !(await ui.ask({
        title: t(native ? 'kit.openApps' : 'me3_page:uninstall_full'),
        detail: t(native ? 'kit.appsInfo' : 'kit.remove'),
        danger: !native,
        confirm: t(native ? 'kit.openApps' : 'me3_page:uninstall_full'),
      }))
    )
      return
    void run(async () => {
      validate(await window.electronAPI.uninstallMe3Full())
      ui.toast(t(native ? 'kit.appsOpened' : 'common:ui.me3_uninstaller_started'), 'info')
      if (!native) await refresh()
    })
  }
  const row = (tool: Tool) => {
    const engine = tool === 'me3'
    const portable = mode === 'portable'
    const info = engine && onCheckMe3 ? me3Release : release[tool]
    const pending = engine && onCheckMe3 ? checkingMe3 : checking[tool]
    const installed = engine ? (portable ? me3?.portableInstalled : me3?.fullInstalled) : et?.installed
    const bundled = engine && portable && me3?.bundled
    const statusError = engine ? me3?.error : et?.error
    const version = engine ? (portable ? me3?.portableVersion : me3?.fullVersion) : et?.version
    const latest = info?.version || info?.tagName
    const upgrade = !info?.error && newerRelease(latest, version)
    const id = engine ? (portable ? 'me3-portable' : 'me3-installer') : 'easytier'
    const unavailable =
      !info?.error &&
      (engine
        ? portable
          ? info?.hasPortable === false
          : info?.hasInstaller === false
        : native && info?.hasPortable === false)
    const active = !!task && (engine ? task !== 'easytier' : task === 'easytier')
    const live = active && task === progress?.taskId ? progress : null
    const Icon = engine ? HardDrive : Network
    return (
      <section className="ui-panel ui-section ui-stack kit-panel">
        <div className="ui-row kit-header">
          <span className="library-mark">
            <Icon size={18} />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="ui-panel-title">
              {engine ? 'ME3' : 'EasyTier'}
              {!loading && (
                <Badge tone={installed ? 'success' : 'normal'}>
                  {t(bundled ? 'kit.bundled' : installed ? 'common:ui.installed' : 'common:ui.not_installed')}
                </Badge>
              )}
            </h2>
            <p className="ui-muted">
              {t(
                engine
                  ? bundled
                    ? 'kit.bundledInfo'
                    : native && !portable
                      ? 'kit.fullInfo'
                      : 'kit.engine'
                  : 'kit.network',
              )}
            </p>
          </div>
          {engine ? (
            <Segments
              label={t('common:ui.release_type')}
              disabled={busy}
              value={mode}
              onChange={(v) => {
                selection.current = true
                setMode(v)
              }}
              items={[
                { label: t('me3_page:mode_portable'), value: 'portable' },
                { label: t('me3_page:mode_full'), value: 'full' },
              ]}
            />
          ) : (
            <Segments
              label={t('common:ui.release_type')}
              value={pre}
              disabled={busy || checking.easytier}
              onChange={(v) => {
                setPre(v)
                setRelease((r) => ({ ...r, easytier: undefined }))
              }}
              items={[
                { label: t('common:ui.stable'), value: 'stable' },
                { label: t('common:ui.pre_release'), value: 'beta' },
              ]}
            />
          )}
        </div>
        <div className="ui-actions kit-release">
          <span className="ui-muted">{t('common:ui.installed_version')}</span>
          <strong>{loading ? '…' : version || '—'}</strong>
          <ArrowRight size={14} />
          <span className="ui-muted">
            {t(info?.error && latest ? 'kit.cachedVersion' : 'common:ui.latest_version')}
          </span>
          <strong>{latest || t('common:ui.not_checked')}</strong>
          <Button
            className="ml-auto"
            icon={RefreshCw}
            disabled={busy}
            small
            loading={pending}
            onClick={() => void check(tool)}
          >
            {t('me3_page:check_update')}
          </Button>
        </div>
        {statusError && <Notice tone="warn">{statusError}</Notice>}
        {info?.error ? (
          <Notice tone="warn">{info.error}</Notice>
        ) : (
          unavailable && <Notice tone="warn">{t('kit.noRelease')}</Notice>
        )}
        {active && (
          <div role="status" className="ui-stack">
            <div className="ui-row">
              <span className="flex-1 truncate" title={live?.filename}>
                {live?.filename || t('loading')}
              </span>
              {live?.status === 'downloading' && (
                <>
                  <span>
                    {live.total > 0 && live.percent >= 0 ? live.percent + '% ' : ''}
                    {live.speed}
                  </span>
                  <Button small loading={canceling} onClick={() => void cancel()}>
                    {t('cancel')}
                  </Button>
                </>
              )}
            </div>
            <progress
              className="ui-progress"
              max={100}
              aria-label={live?.filename || t('loading')}
              value={live && live.total > 0 && live.percent >= 0 ? live.percent : undefined}
            />
          </div>
        )}
        <div className="ui-actions">
          <Button
            variant={(engine && !installed) || upgrade ? 'primary' : 'subtle'}
            icon={Download}
            disabled={busy || loading || unavailable || pending}
            onClick={() => download(id)}
          >
            {t(
              !installed || (bundled && !upgrade)
                ? 'me3_page:download'
                : upgrade
                  ? 'me3_page:get_update'
                  : 'me3_page:redownload',
            )}
          </Button>
          {engine && !portable && (
            <Button icon={FolderOpen} disabled={busy} onClick={existing}>
              {t(native ? 'kit.checkInstaller' : 'common:ui.run_downloaded_installer')}
            </Button>
          )}
          {engine && (
            <Button icon={native ? ArrowUpRight : Wrench} disabled={busy} onClick={() => download('vcredist')}>
              {t(native ? 'kit.runtimePage' : 'me3_page:fix_runtime')}
            </Button>
          )}
          {engine && !portable && installed && (
            <Menu
              className="ml-auto"
              disabled={busy}
              items={[
                {
                  label: t(native ? 'kit.openApps' : 'me3_page:uninstall_full'),
                  icon: native ? Settings2 : Trash2,
                  danger: !native,
                  run: uninstall,
                },
              ]}
            />
          )}
        </div>
      </section>
    )
  }
  return (
    <div className="ui-stack tools-page">
      <div className="ui-row kit-location">
        <span>{t('kit.selected')}</span>
        <span className="ui-muted truncate can-copy flex-1" title={me3?.selected || ''}>
          {loading ? t('loading') : me3?.selected || t('kit.unknown')}
        </span>
        <IconButton
          icon={RefreshCw}
          label={t('refresh')}
          disabled={busy}
          loading={loading}
          onClick={() => void refresh()}
        />
      </div>
      {error && <Notice tone="danger">{error}</Notice>}
      {row('me3')}
      {native && (
        <section className="ui-panel ui-section ui-stack kit-panel">
          <div className="ui-row">
            <h2 className="ui-panel-title flex-1">YAFSML</h2>
            <Button
              small
              icon={ArrowUpRight}
              disabled={busy}
              onClick={() => onNavigate?.('mods', { focusEngine: true })}
            >
              {t('home.launchOptions')}
            </Button>
          </div>
          <p className="ui-muted">{t('nav.yafsmlNote')}</p>
        </section>
      )}
      {row('easytier')}
      <details className="ui-panel ui-section kit-advanced">
        <summary>{t('nav.advanced')}</summary>
        <div className="ui-actions">
          {native && (
            <Button disabled={busy || loading} icon={HardDrive} onClick={checkSystem}>
              {t('kit.system')}
            </Button>
          )}
          <Button disabled={busy} icon={Trash2} onClick={() => void cleanup()}>
            {t('common:ui.clear_incomplete_downloads')}
          </Button>
        </div>
      </details>
      {native && system && (
        <Modal
          title={t('kit.system')}
          description={t('kit.detectHint')}
          open
          onClose={() => setSystem(undefined)}
          footer={
            <>
              <Button
                icon={ArrowUpRight}
                disabled={busy}
                onClick={() => {
                  setSystem(undefined)
                  download('vcredist')
                }}
              >
                {t('kit.runtimePage')}
              </Button>
              <Button variant="primary" onClick={() => setSystem(undefined)}>
                {t('close')}
              </Button>
            </>
          }
        >
          <div className="ui-stack" data-system-markers>
            {system.status.details.map((detail) => (
              <div key={detail} className="ui-row">
                {detail}
              </div>
            ))}
            <div className="ui-field">
              <span>{t('kit.processes')}</span>
              <div className="can-copy break-words" data-game-processes>
                {system.processes === null
                  ? t('kit.processError')
                  : system.processes.join(' · ') || t('kit.processEmpty')}
              </div>
            </div>
            <div className="ui-field">
              <span>ME3</span>
              <code className="can-copy break-all">{system.paths.me3Path || t('kit.unknown')}</code>
            </div>
            <div className="ui-field">
              <span>EasyTier</span>
              <code className="can-copy break-all">{system.paths.easyTierPath || t('kit.unknown')}</code>
            </div>
          </div>
        </Modal>
      )}
      {native && installer && (
        <Modal
          title={t('kit.installerVerified')}
          description={t('kit.verifyHint')}
          open
          locked={busy}
          onClose={() => decideInstaller('cancel')}
          footer={
            <>
              <Button disabled={busy} onClick={() => decideInstaller('cancel')}>
                {t('cancel')}
              </Button>
              <Button disabled={busy} icon={FolderOpen} onClick={() => decideInstaller('folder')}>
                {t('kit.openFolder')}
              </Button>
              <Button variant="primary" disabled={busy} icon={ArrowUpRight} onClick={() => decideInstaller('start')}>
                {t('kit.confirmRun')}
              </Button>
            </>
          }
        >
          <code className="can-copy break-all">{installer}</code>
        </Modal>
      )}
    </div>
  )
}
