import { useLaunch } from '../../hooks/useLaunch'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Box,
  PackageOpen,
  CheckCircle2,
  AlertTriangle,
  Boxes,
  ChevronRight,
  CircleCheck,
  Copy,
  Cpu,
  FileCog,
  Folder,
  FolderOpen,
  Gamepad2,
  Layers3,
  ListChecks,
  Play,
  RefreshCw,
  ShieldCheck,
  Puzzle,
  X,
  TerminalSquare,
  type LucideIcon,
} from 'lucide-react'
import type { GameRegistryData } from '../../../../shared/games'
import type { LaunchState } from '../../../../shared/launchLogs'
import type { useLaunchInspection } from '../../hooks/useLaunchInspection'
import { usesGameSaves } from '../../utils/modList'
import { invoke, manager, type PageProps, type PageLink, type useOperation } from '../../hooks/useManager'
import { Button, IconButton, Modal, Notice, Select, readableError, useUI } from '../UI'
import type { Inventory } from '../../hooks/useInventory'
import { nativeDesktop } from '../../platform'
import { pickedGamePath } from '../../nativeResponses'
import { NightScaling } from '../NightGameInfo'
import LaunchPreferences from './LaunchPreferences'
import EngineSelector from '../engines/EngineSelector'
import type { EngineAction } from '../../../../shared/engines'
import '../../pages/LaunchGuide.css'

type Summary = { mods: number; dlls: number; missing: number; warnSave: boolean; savefile?: string }
function counts({ packages, natives }: Inventory, savefile?: string): Summary {
  const mods = packages.filter((p) => p.enabled),
    dlls = natives.filter((n) => n.enabled)
  return {
    savefile,
    warnSave: !!(mods.length || dlls.length) && usesGameSaves(savefile, dlls),
    mods: mods.length,
    dlls: dlls.length,
    missing: mods.filter((p) => p.missing).length + dlls.filter((p) => p.missing && !p.optional).length,
  }
}
function PathRow({
  icon: Icon,
  label,
  path,
  hint,
  action,
  edit,
}: {
  icon: LucideIcon
  label: string
  path?: string | null
  hint?: string
  action: () => void
  edit?: boolean
}) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const drive = path?.match(/^[a-z]:[\\/]/i)?.[0] || ''
  return (
    <div className="path-line">
      <Icon size={17} />
      <div className="min-w-0 flex-1">
        <strong>{label}</strong>
        <p className="can-copy" title={path || hint || ''}>
          {path ? (
            <>
              {drive}
              <span className="path-tail" dir="rtl">
                <bdi dir="ltr">{path.slice(drive.length)}</bdi>
              </span>
            </>
          ) : (
            path || hint || '—'
          )}
        </p>
      </div>
      {path && (
        <IconButton
          icon={Copy}
          small
          label={t('copy') + ' · ' + label}
          onClick={() =>
            void navigator.clipboard
              .writeText(path)
              .then(() => ui.toast(t('copiedPath')))
              .catch(ui.fail)
          }
        />
      )}
      {edit && !path ? (
        <Button small variant="ghost" icon={FolderOpen} onClick={action}>
          {t('browse')}
        </Button>
      ) : (
        <IconButton
          icon={edit ? FileCog : FolderOpen}
          small
          label={(edit ? t('home.openPath') : t('showFolder')) + ' · ' + label}
          onClick={action}
        />
      )}
    </div>
  )
}

type DockProps = PageProps & {
  gamePath: string | null
  apply: (games: GameRegistryData) => void
  launchState?: LaunchState
  intent?: PageLink
  rows: Inventory
  inspection: ReturnType<typeof useLaunchInspection>
  visible: boolean
  locked: boolean
  dirty: boolean
  saving: boolean
  flush: () => Promise<boolean>
  run: ReturnType<typeof useOperation>['run']
  install: () => void
  order: () => void
  options: boolean
  setOptions: (value: boolean) => void
  onEngine: (value: EngineAction) => Promise<void>
  onFork: (save: boolean, patch: boolean) => void
}

export default function LaunchDock({
  gameId,
  gamePath,
  onNavigate,
  onBusyChange,
  apply,
  launchState,
  rows,
  inspection,
  visible,
  locked,
  dirty,
  saving,
  flush,
  run,
  install,
  order,
  options,
  setOptions,
  intent,
  onEngine,
  onFork,
}: DockProps) {
  const { t, i18n } = useTranslation('desk')
  const ui = useUI()
  const requestLaunch = useLaunch(gameId)
  const legacy = gameId === 'nightreign'
  const activeId = rows.catalog.activeId
  const { checking, workspace, engine, selection, report, savefile, error, revision, refresh } = inspection
  const [guide, setGuide] = useState(() => {
    try {
      return localStorage.getItem('nmodm.guide') !== 'done'
    } catch {
      return true
    }
  })
  const guideTarget = useRef<HTMLButtonElement>(null)
  const restoreGuide = useRef(false)
  const toggleGuide = () => {
    try {
      if (guide) localStorage.setItem('nmodm.guide', 'done')
      else localStorage.removeItem('nmodm.guide')
    } catch {
      // A read-only profile can still show and dismiss the guide in this view.
    }
    setGuide(!guide)
    requestAnimationFrame(() => {
      if (guide) document.querySelector<HTMLButtonElement>('.workspace-setup')?.focus({ preventScroll: true })
      else guideTarget.current?.focus({ preventScroll: true })
    })
  }
  const engineOrigin = useRef<HTMLButtonElement | null>(null)
  const handledLink = useRef<PageLink>()
  const [engineOpen, setEngineOpen] = useState(false)
  const [packOpen, setPackOpen] = useState(false)
  const inventory = counts(rows, savefile)
  const [scalingBusy, setScalingBusy] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [showAllAlerts, setShowAllAlerts] = useState(false)
  const busy = locked || scalingBusy
  useEffect(() => {
    setShowAllAlerts(false)
  }, [gameId])
  const custom = legacy || workspace?.launchMode === 'custom'
  const pathMissing = custom && (!gamePath || workspace?.executableReady === false)
  const unverifiedSteam = !custom && !!report?.issues.some((issue) => issue.code === 'steam-unverified')
  const linked = !!(selection ? selection.packPath : rows.packPath)
  const needsReview = !linked && !!inventory?.missing
  const blockers = report?.issues.filter((issue) => issue.severity === 'error') || []
  const language = i18n.language.startsWith('en') ? 'en' : 'zh'
  const mods = linked ? selection?.packContents?.packages.length : inventory.mods
  const dlls = linked ? selection?.packContents?.natives.length : inventory.dlls
  const emptyPack = linked && !checking && !selection?.packContents?.packResolved
  const offerGuide = nativeDesktop && !error && !linked && !!inventory && !mods && !dlls
  const activeLaunch =
    launchState === 'running' || launchState === 'preparing' ? launchState : submitting ? 'preparing' : undefined
  const engineLocked = busy || checking || !!activeLaunch
  const showEngines = useCallback(
    (origin?: HTMLButtonElement) => {
      if (!nativeDesktop) return onNavigate('me3')
      if (activeLaunch) return ui.toast(t('nav.engineLocked'), 'warn')
      if (!selection) {
        ui.toast(error || t('home.checkFailed'), 'warn')
        refresh((v) => v + 1)
        return
      }
      if (selection.packPath) {
        setPackOpen(true)
        return
      }
      if (selection.preference === 'custom' && selection.error) {
        setOptions(true)
        return
      }
      engineOrigin.current = origin ?? null
      setEngineOpen(true)
    },
    [activeLaunch, error, onNavigate, selection, setOptions, t, ui],
  )
  useEffect(() => {
    setEngineOpen(false)
    setPackOpen(false)
  }, [gameId, activeId])
  useEffect(() => {
    // A normal autosave triggers a new preflight. Keep an open picker in
    // place and disable its choices until that preflight has settled.
    if (busy || activeLaunch) setEngineOpen(false)
    if (!intent || handledLink.current === intent || !visible || checking || busy) return
    handledLink.current = intent
    if ('focusEngine' in intent) showEngines()
    if ('gameSetup' in intent) setOptions(true)
  }, [activeLaunch, checking, visible, busy, showEngines, intent, setOptions])
  const state =
    activeLaunch ??
    (checking
      ? 'checking'
      : error
        ? 'error'
        : pathMissing
          ? 'path'
          : !engine?.selected || !!selection?.error
            ? 'engine'
            : needsReview
              ? 'missing'
              : report && !report.ok
                ? 'blocked'
                : 'ready')
  const pick = (discover = false) =>
    run(async () => {
      if (!(await flush())) return
      let selected: string | null = null
      let fromSteam = false
      if (discover && nativeDesktop && !workspace?.executableReady) {
        const found = await invoke<Record<string, string>>(gameId, 'game:library', 'discover').catch(
          () => ({}) as Record<string, string>,
        )
        const candidate = found[gameId]
        if (candidate) {
          if (!(await ui.ask({ title: t('foundGame'), detail: candidate, confirm: t('usePath') }))) return
          selected = candidate
          fromSteam = true
        }
      }
      if (discover && nativeDesktop && unverifiedSteam && workspace?.executableReady && gamePath) selected = gamePath
      selected ||= pickedGamePath(await window.electronAPI.browseGameInstallation(gameId))
      if (!selected) return
      if (nativeDesktop && !legacy && !fromSteam) {
        if (!custom && !(await ui.ask({ title: t('switchToExecutable'), detail: selected, confirm: t('usePath') })))
          return
        apply(await invoke<GameRegistryData>(gameId, 'game:set-mode', 'custom', selected))
      } else {
        const result = await window.electronAPI.saveGameInstallation(gameId, selected)
        if (!result.success || !result.data) throw Error(result.error || t('failed'))
        apply(result.data)
      }
      refresh((v) => v + 1)
      ui.toast(t('common:games.saved'))
    })
  const submit = (origin: HTMLButtonElement) => {
    if (activeLaunch) {
      window.dispatchEvent(new Event('show-launch-log'))
      return
    }
    if (state === 'path') return void pick(true)
    if (state === 'engine') return showEngines(origin)
    if (state === 'blocked') return onNavigate('diagnostics')
    if (state === 'missing') return onNavigate('mods', { modFilter: 'missing' })
    if (state === 'error') return refresh((v) => v + 1)
    if (state !== 'ready') return
    void run(async () => {
      setSubmitting(true)
      try {
        if (await flush()) await requestLaunch(activeId)
      } finally {
        setSubmitting(false)
      }
    })
  }
  const primary = {
    running: t('common:launchLog.view'),
    preparing: t('common:launchLog.view'),
    checking: t('home.checking'),
    error: t('retry'),
    path: t('home.selectGame'),
    engine: nativeDesktop ? t('selectEngine') : t('common:home.install'),
    blocked: t('fixLaunch'),
    missing: t('home.review'),
    ready: unverifiedSteam ? t('reviewLaunch') : t('home.LAUNCH'),
  }[state]
  const status = {
    preparing: t('common:launchLog.preparing'),
    running: t('common:launchLog.running'),
    checking: t('home.checking'),
    error: t('home.checkFailed'),
    path: gamePath ? t('home.pathError') : t('home.choosePath'),
    engine: nativeDesktop ? t('selectEngine') : t('home.needEngine'),
    blocked: t('home.checkFailed'),
    missing: t('home.missingFiles', { count: inventory?.missing ?? 0 }),
    ready:
      launchState === 'failed'
        ? t('home.failedPreviously')
        : custom
          ? t('home.ready')
          : unverifiedSteam
            ? t('home.steamUnverified')
            : t('home.steamReady'),
  }[state]
  const engineVersion = engine?.version
  const alerts: Array<{
    key: string
    tone: 'danger' | 'warn'
    text: string
    action?: { label: string; run: () => void }
  }> = []
  if (!linked && selection?.preference === 'auto' && selection.error) {
    alerts.push({
      key: 'global-engine',
      text: readableError(selection.error),
      tone: 'danger',
      action: { label: t('packView.fallback'), run: () => void onEngine({ op: 'select', preference: 'me3' }) },
    })
  }
  if (state === 'blocked' && blockers[0]) {
    alerts.push({
      key: 'blocked',
      tone: 'danger',
      text: blockers[0][language],
      action: blockers[0].target === 'launch' ? { label: t('mod.gameSetup'), run: () => setOptions(true) } : undefined,
    })
  }
  if (error) {
    alerts.push({
      key: 'error',
      tone: 'danger',
      text: error,
      action: { label: t('profiles'), run: () => onNavigate('profiles') },
    })
  }
  if (!linked && !!inventory?.missing) {
    alerts.push({
      key: 'missing',
      tone: 'warn',
      text: t('home.needMods', { count: inventory.missing }),
      action:
        state === 'missing'
          ? undefined
          : {
              label: t('home.review'),
              run: () => onNavigate('mods', { modFilter: 'missing' }),
            },
    })
  }
  if (!checking && !error && !needsReview && !linked) {
    const patch = !!report?.issues.some((issue) => issue.code === 'memory-patch-enabled')
    if (inventory.warnSave || patch) {
      const copy = nativeDesktop && activeId === 'default'
      alerts.push({
        key: inventory.warnSave ? 'save' : 'memory',
        tone: 'warn',
        text: t(inventory.warnSave ? 'home.sharedSaves' : 'fork.patchWarn'),
        action: {
          label: t(copy ? 'fork.create' : 'fork.edit'),
          run: () => (copy ? onFork(inventory.warnSave, patch) : onNavigate('profiles', { profileId: activeId })),
        },
      })
    }
  }
  const visibleAlerts = showAllAlerts ? alerts : alerts.slice(0, 1)
  const go: PageProps['onNavigate'] = (page, link) => {
    setOptions(false)
    onNavigate(page, link)
  }
  const engineAction = async (action: EngineAction) => {
    engineOrigin.current = null
    await onEngine(action)
  }
  const enginePicker = (compact: boolean, packOnly = false) => (
    <EngineSelector
      compact={compact}
      packOnly={packOnly}
      disabled={engineLocked}
      disclosure={{
        open: !packOnly && engineOpen && compact !== options,
        onOpenChange: setEngineOpen,
        onCloseAutoFocus: (event) => {
          const origin = engineOrigin.current
          engineOrigin.current = null
          if (!origin?.isConnected || origin.disabled) return
          event.preventDefault()
          if (!document.querySelector('[role="dialog"], [role="alertdialog"]')) origin.focus()
        },
      }}
      value={selection}
      onReview={() => setPackOpen(true)}
      onAction={engineAction}
    />
  )

  return (
    <>
      {offerGuide && guide && (
        <nav className="launch-guide" aria-label={t('firstPlay')}>
          <strong>{t('firstPlay')}</strong>
          <button ref={guideTarget} disabled={busy} onClick={() => void pick(true)}>
            {!checking && !pathMissing && !unverifiedSteam ? (
              <CircleCheck className="desk-ok" />
            ) : (
              <span aria-hidden>1</span>
            )}
            {t('locateGame')}
          </button>
          <ChevronRight />
          <button disabled={busy} onClick={install}>
            <span aria-hidden>2</span>
            {t('installMods')}
          </button>
          <ChevronRight />
          <button disabled={busy} onClick={order}>
            <span aria-hidden>3</span>
            {t('setOrder')}
          </button>
          <IconButton small label={t('skipGuide')} icon={X} onClick={toggleGuide} />
        </nav>
      )}

      {visibleAlerts.length > 0 && (
        <div className="launch-alerts ui-scroll" data-kind={visibleAlerts[0]?.key}>
          {visibleAlerts.map((item, idx) => (
            <Notice
              key={item.key}
              tone={item.tone}
              action={
                (item.action || (idx === 0 && alerts.length > 1)) && (
                  <div className="launch-alert-actions">
                    {idx === 0 && alerts.length > 1 && (
                      <Button small variant="ghost" onClick={() => setShowAllAlerts((v) => !v)}>
                        {showAllAlerts ? t('home.hideNotices') : t('home.moreNotices', { count: alerts.length - 1 })}
                      </Button>
                    )}
                    {item.action && (
                      <Button small disabled={busy} onClick={item.action.run}>
                        {item.action.label}
                      </Button>
                    )}
                  </div>
                )
              }
            >
              {item.text}
            </Notice>
          ))}
        </div>
      )}

      <footer className="inventory-footer launch-dock" data-game={gameId}>
        <div className="dock-stats">
          {emptyPack ? (
            <span className="dash-pack-note">
              <PackageOpen size={16} />
              {t('nav.packUnknown')}
            </span>
          ) : (
            (['package', 'native'] as const).map((kind) => {
              const isPackage = kind === 'package'
              const Icon = isPackage ? Box : Puzzle
              const label = t(isPackage ? 'home.enabledMods' : 'home.enabledDlls')
              return (
                <button
                  key={kind}
                  data-action={kind}
                  type="button"
                  title={t(linked ? 'nav.packItems' : 'mods') + ' · ' + label}
                  aria-label={label + ' ' + (isPackage ? mods : dlls)}
                  onClick={() =>
                    linked
                      ? onNavigate('diagnostics', { graphKind: kind })
                      : onNavigate('mods', { modFilter: isPackage ? 'activePackages' : 'activeNatives' })
                  }
                  disabled={busy || (linked && checking)}
                >
                  <Icon size={16} />
                  <span>{isPackage ? 'Mod' : 'DLL'}</span>
                  <b>{(isPackage ? mods : dlls) ?? '—'}</b>
                  {!linked && <small>/{isPackage ? rows.packages.length : rows.natives.length}</small>}
                </button>
              )
            })
          )}
          <button
            className="save-state"
            type="button"
            data-pending={dirty || saving}
            aria-label={saving ? t('mod.saving') : dirty ? t('mod.pending') : t('mod.saved')}
            disabled={busy || saving || !dirty}
            onClick={() => void flush()}
          >
            {dirty ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
            <span>{saving ? t('mod.saving') : dirty ? t('mod.pending') : t('mod.saved')}</span>
          </button>
        </div>
        <span
          className="hero-status truncate"
          role="status"
          title={status}
          data-state={
            state === 'ready' && launchState === 'failed'
              ? 'error'
              : state === 'ready' && unverifiedSteam
                ? 'unverified'
                : state
          }
        >
          {status}
        </span>
        <div className="dock-controls">
          {nativeDesktop && enginePicker(true)}
          {nativeDesktop && !linked && (
            <button
              type="button"
              className="dock-pack"
              aria-haspopup="dialog"
              data-linked={false}
              title={t('mod.pack')}
              aria-label={t('mod.pack')}
              disabled={engineLocked || !selection}
              onClick={() => setPackOpen(true)}
            >
              <PackageOpen size={16} />
              <span>{t('mod.pack')}</span>
            </button>
          )}
          {nativeDesktop && (
            <Button
              className="dock-check"
              icon={ShieldCheck}
              disabled={busy}
              aria-label={t('preflight')}
              title={status}
              variant="ghost"
              onClick={() => onNavigate('diagnostics')}
            >
              <span>{t('mod.health')}</span>
              {!checking && !!report?.warnings && report.ok && (
                <b className="check-count" aria-label={t('checkWarnings', { count: report.warnings })}>
                  {report.warnings}
                </b>
              )}
            </Button>
          )}
          <Button
            className="hero-launch"
            data-state={state}
            variant="primary"
            loading={busy || checking}
            icon={
              activeLaunch
                ? TerminalSquare
                : state === 'ready'
                  ? Play
                  : state === 'error'
                    ? RefreshCw
                    : state === 'path'
                      ? FolderOpen
                      : state === 'missing'
                        ? Boxes
                        : Cpu
            }
            title={status}
            disabled={busy || checking}
            onClick={(event) => submit(event.currentTarget)}
          >
            {primary}
          </Button>
        </div>
      </footer>
      {packOpen && (
        <Modal open locked={busy} title={t('mod.pack')} className="pack-options" onClose={() => setPackOpen(false)}>
          <div className="ui-stack">
            <strong>{rows.catalog.profiles.find((p) => p.id === activeId)?.name || t('default')}</strong>
            {!linked && <p className="ui-muted">{t('mod.packHint')}</p>}
            {enginePicker(false, true)}
          </div>
        </Modal>
      )}
      {options && (
        <Modal
          open
          wide
          locked={busy}
          className="game-setup"
          returnFocus={() => {
            const focus = restoreGuide.current
            restoreGuide.current = false
            return focus ? guideTarget.current : null
          }}
          title={t('mod.gameSetup')}
          onClose={() => setOptions(false)}
        >
          <div className="launch-grid">
            <section className="ui-panel launch-card">
              <div className="ui-panel-bar">
                <h2 className="ui-panel-title">{t('home.launchOptions')}</h2>
              </div>
              <div className="launch-flags">
                {nativeDesktop ? (
                  enginePicker(false)
                ) : (
                  <div className="ui-option-line">
                    <span>
                      <Layers3 size={17} />
                      Mod Engine 3
                    </span>
                    <Button small variant="ghost" onClick={() => go('me3')} disabled={busy}>
                      {engine?.selected
                        ? engineVersion || t('common:home.installed')
                        : checking
                          ? '—'
                          : t('home.noEngine')}
                      <ChevronRight size={14} />
                    </Button>
                  </div>
                )}
                {nativeDesktop && (
                  <div className="ui-option-line">
                    <span>
                      <Cpu size={17} />
                      {t('nav.components')}
                    </span>
                    <Button
                      small
                      variant="ghost"
                      onClick={() => go('settings', { section: 'engines' })}
                      disabled={busy}
                    >
                      {t('nav.manageEngines')}
                      <ChevronRight size={14} />
                    </Button>
                  </div>
                )}
                {nativeDesktop && legacy ? (
                  <NightScaling
                    key={workspace?.profileId + ':' + revision}
                    disabled={busy || linked}
                    onBusyChange={(value) => {
                      setScalingBusy(value)
                      onBusyChange(value)
                    }}
                  />
                ) : (
                  <div className="ui-option-line">
                    <span>
                      <Play size={17} />
                      {t('home.track')}
                    </span>
                    {legacy ? (
                      <Button small variant="ghost" onClick={() => go('config')} disabled={busy}>
                        {t('home.custom')}
                        <ChevronRight size={14} />
                      </Button>
                    ) : (
                      <Select
                        value={workspace?.launchMode || 'steam'}
                        label={t('home.track')}
                        disabled={!workspace || busy}
                        onChange={(value) =>
                          void run(async () => {
                            if (!(await flush())) return
                            await invoke(gameId, 'game:set-mode', value)
                            refresh((v) => v + 1)
                          })
                        }
                        items={[
                          { label: t('home.steam'), value: 'steam' },
                          { label: t('home.custom'), value: 'custom' },
                        ]}
                      />
                    )}
                  </div>
                )}
              </div>
            </section>

            <section className="ui-panel launch-card">
              <div className="ui-panel-bar">
                <h2 className="ui-panel-title">{t('home.workspace')}</h2>
                {offerGuide && !guide && (
                  <Button
                    small
                    className="setup-reopen ml-auto"
                    icon={ListChecks}
                    variant="ghost"
                    onClick={() => {
                      restoreGuide.current = true
                      setOptions(false)
                      toggleGuide()
                    }}
                  >
                    {t('firstPlay')}
                  </Button>
                )}
              </div>
              <div className="launch-paths">
                <PathRow
                  icon={Gamepad2}
                  label={t('home.gamePath')}
                  path={nativeDesktop && !custom ? report?.detectedGamePath : gamePath}
                  hint={custom ? t('pathMissing') : unverifiedSteam ? t('home.steamUnverified') : t('home.locating')}
                  action={() => void pick(pathMissing || unverifiedSteam)}
                  edit
                />
                <PathRow
                  icon={Folder}
                  label={t('home.modFolder')}
                  path={workspace?.modsPath}
                  action={() => void run(() => invoke(gameId, 'game:open-mods'))}
                />
                {!linked && inventory?.savefile && (
                  <PathRow
                    icon={FileCog}
                    label={t('home.savePath')}
                    path={inventory.savefile}
                    action={() => go('profiles')}
                    edit
                  />
                )}
                <PathRow
                  icon={FileCog}
                  label={t('home.profilePath')}
                  path={workspace?.profilePath}
                  action={() => void run(() => manager(gameId, 'reveal-profile'))}
                />
              </div>
              <LaunchPreferences
                gameId={gameId}
                configPaused={linked || selection?.engine === 'yafsml'}
                disabled={busy || !!activeLaunch}
                onBusyChange={(value) => {
                  setScalingBusy(value)
                  onBusyChange(value)
                }}
                onChanged={() => refresh((value) => value + 1)}
              />
            </section>
          </div>
        </Modal>
      )}
    </>
  )
}
