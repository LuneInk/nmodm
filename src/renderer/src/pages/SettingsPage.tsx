import { CoverEditor, invalidateThumbnail } from '../components/GameCover'
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowUpRight,
  Check,
  Copy,
  Download,
  FolderOpen,
  PanelLeft,
  PanelTop,
  RefreshCw,
  RotateCcw,
} from 'lucide-react'
import type { ManagerPreferences, ManagerSettings, ToolSource } from '../../../shared/managerSettings'
import {
  Badge,
  Busy,
  Button,
  EmptyState,
  Heading,
  IconButton,
  Notice,
  Segments,
  Select,
  Toggle,
  readableError,
  useUI,
} from '../components/UI'
import { gameBase, gameName } from '../components/GameSwitcher'
import { invoke, manager, useOperation, type PageProps, type SettingsSection } from '../hooks/useManager'
import type { NavigationPosition } from '../utils/workspaceNavigation'
import type { DownloadProgress, ToolLatestInfo } from '../types'

const EngineComponents = lazy(() => import('./Me3Page'))
const native = import.meta.env.MODE === 'tauri'
type Version = { tag: string; date: string; prerelease: boolean }
function Box({ title, detail, children }: { title: string; detail?: string; children: ReactNode }) {
  return (
    <section className="ui-panel ui-stack ui-section settings-block">
      <h2 className="ui-panel-title">{title}</h2>
      {detail && <p className="ui-muted">{detail}</p>}
      {children}
    </section>
  )
}
function Help({ gameId, version }: Pick<PageProps, 'gameId'> & { version: string }) {
  const { t, i18n } = useTranslation('desk')
  const ui = useUI()
  const [size, setSize] = useState(() => window.innerWidth + ' × ' + window.innerHeight)
  useEffect(() => {
    const resize = () => setSize(window.innerWidth + ' × ' + window.innerHeight)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const open = async (link: string) => {
    try {
      const res = await window.electronAPI.openExternalUrl('https://github.com/LuneInk/nmodm' + link)
      if (!res.success) throw Error(res.error || t('failed'))
    } catch (e) {
      ui.fail(e)
    }
  }
  const details = ['Nmodm ' + version, gameName(gameId), size, i18n.language.replace('_', '-')].join(' · ')
  return (
    <>
      <Box title={t('guide.faq')}>
        {(['missing', 'save', 'failed'] as const).map((key) => (
          <details className="help-answer" key={key}>
            <summary>{t('guide.' + key + 'Title')}</summary>
            <p className="ui-muted">{t('guide.' + key)}</p>
          </details>
        ))}
      </Box>
      <Box title={t('about') + ' Nmodm'} detail={t('guide.share')}>
        <div className="ui-row">
          <span className="can-copy text-xs">{details}</span>
          <IconButton
            className="ml-auto"
            icon={Copy}
            label={t('guide.copy')}
            onClick={() =>
              void navigator.clipboard
                .writeText(details)
                .then(() => ui.toast(t('copied')))
                .catch(ui.fail)
            }
          />
        </div>
        <div className="ui-actions">
          <Button icon={ArrowUpRight} onClick={() => void open('#readme')}>
            {t('guide.docs')}
          </Button>
          <Button icon={ArrowUpRight} onClick={() => void open('/issues')}>
            {t('guide.issues')}
          </Button>
        </div>
      </Box>
    </>
  )
}
type Props = PageProps & {
  version: string
  position: NavigationPosition
  onPosition: (next: NavigationPosition) => void
}
export default function SettingsPage({
  gameId,
  onBusyChange,
  onNavigate,
  version,
  settingsSection,
  position,
  onPosition,
}: Props) {
  const { t } = useTranslation('desk')
  const [data, setData] = useState<ManagerPreferences | null>(null)
  const [error, setError] = useState('')
  const [versions, setVersions] = useState<Version[]>([])
  const [transfer, setTransfer] = useState<DownloadProgress>()
  const [canceling, setCanceling] = useState(false)
  const [tag, setTag] = useState('')
  const [latest, setLatest] = useState('')
  const [noRelease, setNoRelease] = useState(false)
  const [customIssue, setCustomIssue] = useState('')
  const tab = settingsSection ?? 'appearance'
  const [childBusy, setChildBusy] = useState(false)
  const [checkingMe3, setCheckingMe3] = useState(false)
  const [checkingAll, setCheckingAll] = useState(false)
  const [me3, setMe3] = useState<ToolLatestInfo & { error?: string }>()
  const [engineRevision, setEngineRevision] = useState(0)
  const [engineHint, setEngineHint] = useState('')
  useEffect(() => {
    let live = true
    setEngineHint('')
    if (native && tab === 'engines') {
      void invoke<{ profileId: string }>(gameId, 'game:workspace')
        .then(({ profileId }) => invoke<{ preference: string; packPath: string | null }>(
          gameId, 'game:engine', profileId, { op: 'status' },
        ))
        .then((engine) => {
          if (live) setEngineHint(engine.packPath ? 'packView.managed' : engine.preference !== 'auto' ? 'packView.local' : '')
        })
        .catch((error) => { if (live) setCustomIssue(readableError(error)) })
    }
    return () => { live = false }
  }, [gameId, tab, engineRevision])
  const { run, busy: saving } = useOperation(onBusyChange)
  const busy = saving || childBusy
  const setTab = (section: SettingsSection) => {
    if (!busy && section !== tab) onNavigate('settings', { section })
  }
  const childOperation = (working: boolean) => {
    setChildBusy(working)
    onBusyChange(working)
  }
  const checkMe3 = async () => {
    if (checkingMe3) return
    setCheckingMe3(true)
    try {
      const info = await window.electronAPI.getMe3Latest()
      if (!info?.tagName) throw Error(t('kit.noRelease'))
      setMe3(info)
    } catch (error) {
      setMe3((old) => ({ tagName: '', prerelease: false, ...old, error: readableError(error) }))
    } finally {
      setCheckingMe3(false)
    }
  }
  const checkAll = () =>
    run(async () => {
      setCheckingAll(true)
      try {
        setLatest('')
        setNoRelease(false)
        const [app] = await Promise.allSettled([manager<{ version: string }>(gameId, 'app-latest'), checkMe3()])
        if (app.status === 'fulfilled') setLatest(app.value.version)
        else if (native && /No public app release|暂无公开版本/.test(readableError(app.reason))) setNoRelease(true)
        else throw app.reason
      } finally {
        setCheckingAll(false)
      }
    })
  const ui = useUI()
  const query = (...args: unknown[]) => manager<ManagerPreferences>(gameId, ...args)
  const load = () => {
    setError('')
    void query('settings')
      .then(setData)
      .catch((e) => setError(readableError(e)))
  }
  useEffect(load, [gameId])
  useEffect(() => {
    setCustomIssue('')
    if (!native || tab !== 'engines' || data?.manager.source !== 'custom') return
    let active = true
    void manager<{ error?: string | null }>(gameId, 'me3-status')
      .then((probe) => {
        if (active && probe.error) setCustomIssue(probe.error)
      })
      .catch((error) => {
        if (active) setCustomIssue(readableError(error))
      })
    return () => {
      active = false
    }
  }, [gameId, data, tab])
  const save = (...args: unknown[]) =>
    run(async () => {
      const next = await query(...args)
      if (next) {
        setData(next)
        if (tab === 'engines') setEngineRevision((rev) => rev + 1)
        if (next.manager.steamPath !== data?.manager.steamPath) invalidateThumbnail()
        ui.toast(t('saved'))
      }
    })
  const change = (settings: Partial<ManagerSettings>) => save('preferences', 'manager', settings)
  const toggle = (key: 'startSteam' | 'startSteamOnOpen' | 'checkMe3' | 'checkMods' | 'checkApp') => (
    <div className="ui-option-line" key={key}>
      <span>{t('prefs.' + key)}</span>
      <Toggle
        label={t('prefs.' + key)}
        checked={!!data?.manager[key]}
        disabled={busy}
        onChange={(value) => void change({ [key]: value })}
      />
    </div>
  )
  const pathField = (key: 'steamPath' | 'me3Path') => {
    const value = data?.manager[key]
    const label = t('prefs.' + key)
    return (
      <div className="ui-field">
        <span>{label}</span>
        <div className="ui-row">
          <input
            aria-label={label}
            readOnly
            className="ui-input"
            title={value || ''}
            value={value || ''}
            placeholder={key === 'me3Path' ? t('pathMissing') : t('defaultDir')}
          />
          <IconButton
            label={t('browse') + ' · ' + label}
            variant="subtle"
            icon={FolderOpen}
            disabled={busy}
            onClick={() => void save('settings-browse', key)}
          />
          <IconButton
            label={t('reset') + ' · ' + label}
            icon={RotateCcw}
            disabled={busy || !value}
            onClick={() =>
              void save('preferences', 'manager', {
                [key]: null,
                ...(key === 'me3Path' && data?.manager.source === 'custom' ? { source: 'auto' } : {}),
              })
            }
          />
        </div>
      </div>
    )
  }
  if (error)
    return (
      <EmptyState title={t('failed')} detail={error}>
        <Button onClick={load}>{t('retry')}</Button>
      </EmptyState>
    )
  if (!data) return <Busy />
  const prefs = data.manager
  const loadReleases = () =>
    run(async () => {
      const releases = await manager<Version[]>(gameId, 'me3-versions')
      if (!releases.length) throw Error(t('prefs.noRelease'))
      setVersions(releases)
      setTag(releases[0].tag)
    })
  const install = async () => {
    if (
      !tag ||
      !(await ui.ask({
        title: t('prefs.portablePrompt', { tag }),
        detail: t(native ? 'kit.switchInfo' : 'prefs.installNotice'),
        confirm: t('prefs.portableInstall'),
        danger: !native,
      }))
    )
      return
    if (!native) return void save('me3-version', tag)
    void run(async () => {
      const off = window.electronAPI.onDownloadProgress((progress) => {
        if (progress.taskId === 'me3-portable') setTransfer(progress)
      })
      try {
        const next = await query('me3-version', tag)
        if (next) {
          setData(next)
          setEngineRevision((rev) => rev + 1)
          ui.toast(t('kit.selectedVersion', { tag }))
        }
      } catch (e) {
        if (!/cancelled|canceled|已取消/i.test(readableError(e))) throw e
      } finally {
        off?.()
        setTransfer(undefined)
        setCanceling(false)
      }
    })
  }
  const cancelTransfer = async () => {
    setCanceling(true)
    try {
      const result = await window.electronAPI.cancelDownload('me3-portable')
      if (!result.success) throw Error(result.error || t('failed'))
      ui.toast(t('cancelled'), 'info')
    } catch (e) {
      setCanceling(false)
      ui.fail(e)
    }
  }
  return (
    <div className="ui-fill settings-page">
      <Heading title={t('settings')} />
      <Segments<SettingsSection>
        tabs
        disabled={busy}
        value={tab}
        label={t('settings')}
        items={[
          { value: 'appearance', label: t('nav.appearance') },
          { value: 'general', label: t('nav.general') },
          { value: 'engines', label: t('nav.components') },
          { value: 'updates', label: t('nav.updates') },
          { value: 'help', label: t('guide.tab') },
        ]}
        onChange={setTab}
      />
      <div className="ui-scroll settings-scroll" key={tab}>
        <div className="settings-columns" data-section={tab}>
          {tab === 'help' && <Help gameId={gameId} version={version} />}
          {tab === 'appearance' && (
            <>
              <Box title={t('nav.appearanceInterface')}>
                <div className="ui-option-line">
                  <span>{t('nav.position')}</span>
                  <Segments<NavigationPosition>
                    value={position}
                    label={t('nav.position')}
                    items={[
                      { label: t('nav.top'), value: 'top', icon: PanelTop },
                      { label: t('nav.left'), value: 'left', icon: PanelLeft },
                    ]}
                    onChange={onPosition}
                  />
                </div>
                <div className="ui-option-line">
                  <span>{t('prefs.zoom')}</span>
                  <Select
                    value={String(prefs.zoom)}
                    items={[85, 90, 95, 100, 105, 110, 115, 120, 125].map((n) => ({
                      label: n + '%',
                      value: String(n),
                    }))}
                    label={t('prefs.zoom')}
                    disabled={busy}
                    onChange={(v) => void change({ zoom: Number(v) })}
                  />
                </div>
              </Box>
              <Box title={t('nav.covers')}>
                <CoverEditor
                  key={gameId}
                  id={gameId}
                  base={gameBase(gameId)}
                  name={gameName(gameId)}
                  busy={busy}
                  change={(action) => run(() => invoke<boolean>(gameId, 'game:cover', action))}
                />
              </Box>
            </>
          )}
          {tab === 'general' && (
            <>
              <Box title={t('prefs.steam')} detail={t('prefs.guide')}>
                {pathField('steamPath')}
                {toggle('startSteamOnOpen')}
                {toggle('startSteam')}
              </Box>
              <Box title={t('nav.export')}>
                <div className="ui-option-line">
                  <span>{t('prefs.format')}</span>
                  <Segments
                    value={prefs.format}
                    items={[
                      { label: 'ME3 v1', value: 'v1' },
                      { label: 'ME3 v2', value: 'v2' },
                    ]}
                    label={t('prefs.format')}
                    disabled={busy}
                    onChange={(format) => void change({ format })}
                  />
                </div>
              </Box>
            </>
          )}
          {tab === 'engines' && (
            <>
              <div className="ui-stack">
                <Box title={t('prefs.location')} detail={t(native ? 'kit.pinHint' : 'prefs.customHint')}>
                  <div className="ui-option-line">
                    <span>{t('prefs.source')}</span>
                    <Select
                      value={prefs.source}
                      items={(['auto', 'full', 'portable', 'custom'] as ToolSource[]).map((value) => ({
                        value,
                        label: t(value === 'custom' ? 'custom' : 'prefs.' + value),
                      }))}
                      label={t('prefs.source')}
                      disabled={busy}
                      onChange={(source) =>
                        void (source === 'custom' && !prefs.me3Path
                          ? save('settings-browse', 'me3Path')
                          : change({ source }))
                      }
                    />
                  </div>
                  {engineHint && <Notice>{t(engineHint)}</Notice>}
                  {pathField('me3Path')}
                  {customIssue && (
                    <Notice
                      tone="warn"
                      action={
                        <Button
                          small
                          disabled={busy}
                          icon={FolderOpen}
                          onClick={() => void save('settings-browse', 'me3Path')}
                        >
                          {t('kit.reselect')}
                        </Button>
                      }
                    >
                      {customIssue}
                    </Notice>
                  )}
                </Box>
                <Box title={t('prefs.history')} detail={t(native ? 'kit.switchInfo' : 'prefs.installNotice')}>
                  <Button icon={RefreshCw} disabled={busy} onClick={loadReleases}>
                    {t('prefs.getVersions')}
                  </Button>
                  {!!versions.length && (
                    <>
                      <Select
                        label={t('version')}
                        value={tag}
                        disabled={busy}
                        onChange={setTag}
                        items={versions.map((v) => ({
                          value: v.tag,
                          label: v.tag + '  ·  ' + (v.date || '') + (v.prerelease ? '  ·  ' + t('prefs.preview') : ''),
                        }))}
                      />
                      <Button
                        variant="primary"
                        icon={Download}
                        disabled={busy || !tag}
                        loading={!!transfer}
                        onClick={install}
                      >
                        {t('prefs.portableInstall')}
                      </Button>
                      {transfer?.status === 'downloading' && (
                        <div className="ui-stack" role="status">
                          <div className="ui-row">
                            <span className="truncate flex-1">{transfer.filename}</span>
                            <span>
                              {transfer.total > 0 ? transfer.percent + '% ' : ''}
                              {transfer.speed}
                            </span>
                            <Button small loading={canceling} onClick={() => void cancelTransfer()}>
                              {t('cancel')}
                            </Button>
                          </div>
                          <progress
                            className="ui-progress"
                            aria-label={transfer.filename}
                            max={100}
                            value={transfer.total > 0 ? transfer.percent : undefined}
                          />
                        </div>
                      )}
                    </>
                  )}
                </Box>
              </div>
              <Suspense fallback={<Busy />}>
                <EngineComponents
                  gameId={gameId}
                  sourceKey={String(engineRevision)}
                  onNavigate={onNavigate}
                  onBusyChange={childOperation}
                  disabled={saving}
                  onChanged={load}
                  me3Release={me3}
                  checkingMe3={checkingMe3}
                  onCheckMe3={checkMe3}
                />
              </Suspense>
            </>
          )}
          {tab === 'updates' && (
            <>
              <div className="ui-stack">
                <Box title={t('nav.appAndComponents')} detail={native ? t('nav.yafsmlUpdate') : undefined}>
                  <div className="ui-row">
                    <strong>Nmodm</strong>
                    <Badge tone="info">v{version.replace(/^v/, '')}</Badge>
                    {latest && <span className="ui-muted">{t('prefs.available', { version: latest })}</span>}
                    {noRelease && <span className="ui-muted">{t('prefs.noRelease')}</span>}
                  </div>
                  <div className="ui-row">
                    <strong>ME3</strong>
                    <span className="ui-muted">{me3?.version || me3?.tagName || t('common:ui.not_checked')}</span>
                    <Button small variant="ghost" disabled={busy} onClick={() => setTab('engines')} icon={ArrowUpRight}>
                      {t('nav.manageEngines')}
                    </Button>
                  </div>
                  {me3?.error && <Notice tone="warn">{me3.error}</Notice>}
                  <div className="ui-actions">
                    <Button
                      loading={checkingAll || checkingMe3}
                      disabled={busy}
                      icon={latest ? Check : RefreshCw}
                      onClick={() => void checkAll()}
                    >
                      {t('nav.checkAll')}
                    </Button>
                    <Button
                      icon={ArrowUpRight}
                      disabled={busy || (native && !latest)}
                      onClick={() => void run(() => manager(gameId, 'app-release'))}
                    >
                      {t('prefs.releases')}
                    </Button>
                  </div>
                </Box>
              </div>
              <div className="ui-stack">
                <Box title={t('prefs.checks')} detail={t('prefs.checkHint')}>
                  {toggle('checkApp')}
                  {toggle('checkMe3')}
                  {toggle('checkMods')}
                  <Button icon={ArrowUpRight} disabled={busy} onClick={() => onNavigate('mods', { modFilter: 'updates' })}>
                    {t('nav.openLibrary')}
                  </Button>
                </Box>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
