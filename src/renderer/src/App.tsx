import { newerRelease } from '../../shared/releaseVersion'
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, X, CircleAlert, Download, RefreshCw } from 'lucide-react'
import WorkspaceBar, {
  useNavigationPosition,
  visibleGroups,
  WorkspaceSidebar,
} from './components/navigation/WorkspaceBar'
import { useDestinations, type Destination } from './components/navigation/destinations'
import { useDownloads } from './hooks/useDownloads'
import {
  LeaveProvider,
  TaskProvider,
  manager,
  library,
  type LeaveGuard,
  type PageLink,
  type ResourceLink,
} from './hooks/useManager'
import LaunchLogPanel from './components/LaunchLogPanel'
import { Busy, Button, EmptyState, Modal, readableError, useUI } from './components/UI'
import guideImage from './assets/gamepad-guide.png'
import { notifyLaunch } from './hooks/useLaunch'
import type { WorkspaceSession } from './utils/workspaceSession'
import type { LaunchLog } from '../../shared/launchLogs'
import { registerGames, gameDefinition, type GameId, type GameRegistryData } from '../../shared/games'
import type { ManagerPreferences } from '../../shared/managerSettings'
import i18n from './i18n'
import { nativeDesktop } from './platform'

const GamePresetsPage = lazy(() => import('./pages/GamePresetsPage'))
const ProfilesPage = lazy(() => import('./pages/ProfilesPage'))
const QuickLaunchPage = lazy(() => import('./pages/QuickLaunchPage'))
const ConfigPage = import.meta.env.MODE === 'tauri' ? null : lazy(() => import('./pages/ConfigPage'))
const ModsPage = lazy(() => import('./pages/ModsPage'))
const LanGamingPage = import.meta.env.MODE === 'tauri' ? null : lazy(() => import('./pages/LanGamingPage'))
const VirtualLanPage = lazy(() => import('./pages/VirtualLanPage'))
const MiscPage = lazy(() => import('./pages/MiscPage'))
const LibraryPage = lazy(() => import('./pages/LibraryPage'))
const GamesPage = lazy(() => import('./pages/GamesPage'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
const NativeToolsPage = lazy(() => import('./pages/NativeToolsPage'))

class PageBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {}
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    if (this.state.error)
      return (
        <EmptyState icon={CircleAlert} title={i18n.t('desk:failed')} detail={readableError(this.state.error)}>
          <Button onClick={() => this.setState({ error: undefined })}>{i18n.t('desk:retry')}</Button>
        </EmptyState>
      )
    return this.props.children
  }
}
function ControllerGuide() {
  const { t } = useTranslation('desk')
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener('nmodm-gamepad-guide', show)
    return () => window.removeEventListener('nmodm-gamepad-guide', show)
  }, [])
  if (!open) return null
  return (
    <Modal open wide title={t('saves.gamepad')} onClose={() => setOpen(false)} description={t('misc_page:guide.note')}>
      <img src={guideImage} alt={t('misc_page:guide.alt')} className="block w-full h-auto select-auto" />
    </Modal>
  )
}

export default function App() {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const [tab, setTab] = useState('mods')
  const sessions = useRef(new Map<GameId, WorkspaceSession>())
  const workOrigin = useRef<HTMLElement | null>(null)
  const layerBack = useRef<HTMLButtonElement>(null)
  const previousTab = useRef('mods')
  const [trail, setTrail] = useState<Array<{ tab: string; link?: PageLink }>>([])
  const [pageLink, setPageLink] = useState<PageLink>()
  const lastResource = useRef<ResourceLink['resource']>('backups')
  const rememberResource = useCallback((tab: ResourceLink['resource']) => {
    lastResource.current = tab
  }, [])
  const [dragFiles, setDragFiles] = useState(false)
  const [appVersion, setAppVersion] = useState('')
  const [games, setGames] = useState<GameRegistryData | null>(null)
  const [gameError, setGameError] = useState('')
  const [busy, setBusy] = useState(false)
  const [logOverlay, setLogOverlay] = useState(false)
  const [activity, setActivity] = useState<Pick<LaunchLog, 'gameId' | 'state'> | null>(null)
  const [working, setWorking] = useState(false)
  const [hasGuard, setHasGuard] = useState(false)
  const leave = useRef(new Set<LeaveGuard>())
  // A nested modal can own a draft while the editor underneath is dirty too.
  const guard = useMemo(
    () => ({
      register: (fn: LeaveGuard) => {
        leave.current.add(fn)
        setHasGuard(true)
        return () => {
          leave.current.delete(fn)
          setHasGuard(leave.current.size > 0)
        }
      },
    }),
    [],
  )
  const pending = useRef(false)
  const gameId = games?.activeGameId
  const downloads = useDownloads(gameId)
  const locked = busy || working
  const applyGames = useCallback((data: GameRegistryData) => {
    registerGames(data.customGames)
    setGames(data)
  }, [])
  const load = useCallback(async () => {
    setGameError('')
    try {
      const result = await window.electronAPI.getGames()
      if (!result.success || !result.data) throw Error(result.error || i18n.t('common:games.failed'))
      applyGames(result.data)
    } catch (e) {
      setGameError(readableError(e))
    }
  }, [applyGames])
  useEffect(() => {
    void load()
    void window.electronAPI
      .getLanguage()
      .then((result) => {
        if (result?.language) void i18n.changeLanguage(result.language)
      })
      .catch(() => {})
    void window.electronAPI
      .getAppVersion()
      .then(setAppVersion)
      .catch(() => {})
  }, [load])
  useEffect(() => {
    document.documentElement.lang = i18n.language === 'en_US' ? 'en' : 'zh-CN'
  }, [t])
  const checked = useRef(new Set<string>())
  useEffect(() => {
    if (!gameId || !appVersion || checked.current.has(gameId)) return
    const first = !checked.current.size
    checked.current.add(gameId)
    void manager<ManagerPreferences>(gameId, 'settings')
      .then(async ({ manager: settings }) => {
        if (first && settings.checkApp)
          void manager<{ version: string }>(gameId, 'app-latest')
            .then(({ version }) => {
              if (newerRelease(version, appVersion)) ui.toast(t('newApp', { version }), 'info')
            })
            .catch(() => {})
        if (first && settings.checkMe3)
          void Promise.all([window.electronAPI.getMe3Status(), window.electronAPI.getMe3Latest()])
            .then(([engine, latest]) => {
              const found = [engine.fullVersion, engine.portableVersion].filter(Boolean)
              if (latest?.tagName && found.length && found.every((v) => newerRelease(latest.tagName, v)))
                ui.toast(t('newMe3', { version: latest.tagName }), 'info')
            })
            .catch(() => {})
        if (first && settings.checkMods) {
          const result = await library<{ changed: string[] }>(gameId, 'nexus-check', null, true)
          if (result.changed.length) ui.toast(t('newMods', { count: result.changed.length }), 'info')
        }
      })
      .catch(() => {})
  }, [gameId, appVersion])
  const lastEdit = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  const guarded = async (action: () => void | Promise<void>) => {
    if (pending.current) return
    if (locked) {
      ui.toast(t('busy'), 'warn')
      return
    }
    pending.current = true
    try {
      for (const check of [...leave.current].reverse()) {
        if (leave.current.has(check) && !(await check())) {
          // Restore the editor after the confirmation layer has released its focus trap.
          const field = lastEdit.current
          requestAnimationFrame(() => {
            if (field?.isConnected && !document.querySelector('[role="dialog"],[role="alertdialog"]'))
              field.focus({ preventScroll: true })
          })
          return
        }
      }
      await action()
    } catch (error) {
      ui.fail(error)
    } finally {
      pending.current = false
    }
  }
  const close = () =>
    guarded(async () => {
      if (nativeDesktop) {
        const result = await window.electronAPI.getEasyTierStatus()
        if (result.running) {
          if (
            !(await ui.ask({
              title: t('disconnectQuit'),
              detail: t('disconnectInfo'),
              confirm: t('disconnectQuit'),
              danger: true,
            }))
          )
            return
          const stopped = await window.electronAPI.stopEasyTier()
          if (!stopped.success) throw Error(stopped.error || t('failed'))
        }
      }
      window.electronAPI.close()
    })
  useEffect(() => {
    const blocked = () => ui.toast(t('busy'), 'warn')
    const reloadBlocked = () => ui.toast(t('reloadBlocked'), 'warn')
    window.addEventListener('nmodm-busy-close', blocked)
    window.addEventListener('nmodm-reload-blocked', reloadBlocked)
    return () => {
      window.removeEventListener('nmodm-busy-close', blocked)
      window.removeEventListener('nmodm-reload-blocked', reloadBlocked)
    }
  }, [t, ui])
  useLayoutEffect(() => {
    window.electronAPI.guardClose?.(hasGuard || locked)
  }, [hasGuard, locked])
  const verifyClose = useRef(close)
  verifyClose.current = close
  useEffect(() => window.electronAPI.onVerifyClose?.(() => verifyClose.current()), [])
  const navigate = (next: string, link?: PageLink, fromTool = false): void => {
    // Keep legacy links (including links from game-specific tools) and search results
    // pointing to the same nested pages. Every path goes through the leave guard.
    if (next === 'welcome') return navigate('mods', link)
    if (next === 'game-setup' || next === 'game-options' || (next === 'config' && nativeDesktop) ||
      (next === 'settings' && link && 'section' in link && link.section === 'game'))
      return navigate('mods', { gameSetup: true })
    if (next === 'me3') return navigate('settings', { section: 'engines' }, fromTool)
    if (next === 'updates' || next === 'help') return navigate('settings', { section: next }, fromTool)
    if (next === 'vault') return navigate('library', { resource: 'backups' }, fromTool)
    if (next === 'downloads') return navigate('library', { resource: next }, fromTool)
    if (next === 'nexus' || next === 'community') return navigate('mods', { source: next })
    // An explicit “Manage Mods” button always opens the local list. Back/Esc
    // returns to whichever source the user was browsing, with its state intact.
    if (next === 'mods' && fromTool && !link) link = { source: 'local' }
    if (next === 'mods' || !fromTool) setTrail([])
    else if (tab !== 'mods' && tab !== next) {
      // Keep only navigational state. File drops and engine-picker requests are one-shot intents.
      const safe =
        pageLink &&
        ('profileId' in pageLink || 'section' in pageLink || 'resource' in pageLink || 'graphKind' in pageLink)
      const backLink = tab === 'library' ? { resource: lastResource.current } : safe ? pageLink : undefined
      setTrail((path) => {
        const index = path.findIndex((entry) => entry.tab === next)
        if (index !== -1) return path.slice(0, index)
        if (['profiles', 'quicklaunch'].includes(next) && ['profiles', 'quicklaunch'].includes(tab)) return path
        return [...path, { tab, link: backLink }].slice(-6)
      })
    }
    if (tab === 'mods' && next !== 'mods') workOrigin.current = document.activeElement as HTMLElement | null
    if (tab !== next || link) setPageLink(link)
    setTab(next)
  }
  const goBack = () =>
    void guarded(() => {
      const last = trail[trail.length - 1]
      if (!last) return navigate('mods')
      setTrail((path) => path.slice(0, -1))
      setTab(last.tab)
      setPageLink(last.link)
    })
  useLayoutEffect(() => {
    const old = previousTab.current
    previousTab.current = tab
    if (tab === old) return
    let pendingFocus: MutationObserver | undefined
    const frame = requestAnimationFrame(() => {
      if (document.querySelector('[role="dialog"],[role="alertdialog"],[role="listbox"],[role="menu"]')) return
      if (tab !== 'mods') {
        const active = document.activeElement
        const fromWorkspace = active === document.body || active?.closest('.mod-workspace[inert]')
        const layer = layerBack.current ?? (fromWorkspace ? document.querySelector<HTMLElement>('.tool-layer') : null)
        layer?.focus({ preventScroll: true })
      } else {
        const origin = workOrigin.current
        const fallback = document.querySelector<HTMLElement>('.mods-page .desk-profile-picker')
        if (origin?.isConnected && origin !== document.body) {
          // Returning to the workspace starts a fresh inventory scan. Wait for
          // the originating control without stealing focus from a new action.
          if (origin.matches(':disabled') && origin.closest('.mod-workspace')) {
            const active = document.activeElement
            pendingFocus = new MutationObserver(() => {
              if (origin.matches(':disabled')) return
              pendingFocus?.disconnect()
              if (origin.isConnected && document.activeElement === active && !origin.closest('[inert],[hidden]'))
                origin.focus({ preventScroll: true })
            })
            pendingFocus.observe(origin, { attributes: true, attributeFilter: ['disabled'] })
            return
          }
          origin.focus({ preventScroll: true })
        }
        if (document.activeElement === document.body) fallback?.focus({ preventScroll: true })
      }
    })
    return () => {
      cancelAnimationFrame(frame)
      pendingFocus?.disconnect()
    }
  }, [tab])
  useEffect(() => {
    if (tab === 'mods') return
    const escape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape' || event.isComposing || event.repeat) return
      if (
        document.querySelector(
          '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],.console-status[aria-expanded=true]',
        )
      )
        return
      // A search control can consume Escape to clear its query. In text
      // editors the first Escape exits editing without closing the tool.
      const field = document.activeElement
      if (field instanceof HTMLInputElement && field.type === 'search' && field.value) return
      if (
        field instanceof HTMLElement &&
        (field.isContentEditable ||
          field instanceof HTMLTextAreaElement ||
          (field instanceof HTMLInputElement && !['button', 'radio', 'checkbox', 'range'].includes(field.type)))
      ) {
        event.preventDefault()
        field.blur()
        return
      }
      event.preventDefault()
      goBack()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  })
  useEffect(() => {
    if (!nativeDesktop) return
    const available = () =>
      !!gameId &&
      !locked &&
      (tab === 'profiles' ||
        (tab === 'mods' && !!document.querySelector('.mods-page[data-source="local"][data-droppable="true"]'))) &&
      !document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],.console-backdrop')
    const enter = (event: Event) => setDragFiles(available() && (event as CustomEvent).detail === true)
    const fail = (event: Event) => ui.fail(Error(String((event as CustomEvent).detail)))
    const dropped = (event: Event) => {
      setDragFiles(false)
      const files: unknown = (event as CustomEvent).detail
      if (!available()) {
        const reason =
          tab === 'mods' && document.querySelector<HTMLElement>('.mods-page[data-source="local"]')?.dataset.dropReason
        if (reason === 'pack') return ui.toast(t('packView.switchFirst'), 'warn')
        if (reason === 'running') return ui.toast(t('mod.dropRunning'), 'warn')
        return ui.toast(t(locked ? 'busy' : 'mod.dropBlocked'), 'warn')
      }
      if (!Array.isArray(files) || !files.length || !files.every((v) => typeof v === 'string' && v))
        return ui.toast(t('lib.unsupported'), 'warn')
      setPageLink({ dropFiles: files })
    }
    window.addEventListener('nmodm-drag', enter)
    window.addEventListener('nmodm-drop', dropped)
    window.addEventListener('nmodm-drop-error', fail)
    return () => {
      window.removeEventListener('nmodm-drag', enter)
      window.removeEventListener('nmodm-drop', dropped)
      window.removeEventListener('nmodm-drop-error', fail)
    }
  })
  const changeGame = async (id: GameId) => {
    if (id === gameId) return
    setBusy(true)
    try {
      const result = await window.electronAPI.selectGame(id)
      if (!result.success || !result.data) throw Error(result.error)
      applyGames(result.data)
      // Keep the current section, never file paths, Mods or profile IDs from the last game.
      if (tab === 'library') setPageLink({ resource: lastResource.current })
      else if (tab !== 'settings') setPageLink(undefined)
      navigate(['config', 'lan', 'vlan', 'misc'].includes(tab) ? 'mods' : tab)
    } catch (error) {
      ui.fail(error)
    } finally {
      setBusy(false)
    }
  }
  const saveGamePath = async (value: string) => {
    const result = await window.electronAPI.setGamePath(value.trim())
    if (!result.success) throw Error(result.error || t('failed'))
    await load()
    return true
  }
  const legacy = gameId && gameDefinition(gameId).capabilities.legacyOperations
  const [shortcutSerial, updateShortcut] = useState(0)
  const checkedShortcut = useRef(-1)
  useEffect(() => {
    const queued = () => updateShortcut((n) => n + 1)
    window.addEventListener('nmodm-shortcut', queued)
    return () => window.removeEventListener('nmodm-shortcut', queued)
  }, [])
  useEffect(() => {
    if (!nativeDesktop || !gameId || locked || checkedShortcut.current === shortcutSerial) return
    checkedShortcut.current = shortcutSerial
    void import('./native')
      .then(async ({ reviewShortcut, launchShortcut, cancelShortcut }) => {
        const shortcut = await reviewShortcut()
        if (!shortcut) return
        const { name, profileName, token, report } = shortcut
        const lang = i18n.language.startsWith('en') ? 'en' : 'zh'
        const details = [
          name + ' · ' + (profileName || t('default')) + ' · ' + report.engine.toUpperCase(),
          ...report.issues
            .filter((issue) => issue.severity !== 'info')
            .slice(0, 6)
            .map((issue) => issue[lang]),
        ].join('\n')
        if (!report.ok) throw Error(details)
        if (
          !(await ui.ask({
            title: t('confirmShortcut'),
            detail: details,
            confirm: t('home.LAUNCH'),
            danger: !!report.warnings,
          }))
        ) {
          await cancelShortcut(token)
          return
        }
        setBusy(true)
        try {
          if (shortcut.gameId === gameId) window.dispatchEvent(new Event('show-launch-log'))
          const info = await launchShortcut(token)
          notifyLaunch(ui, name + ' · ' + t('home.prepared'), info?.warning)
        } finally {
          setBusy(false)
          window.dispatchEvent(new Event('refresh-launch-log'))
        }
      })
      .catch(ui.fail)
  }, [gameId, locked, shortcutSerial, t, ui])
  const groups = useDestinations(!!legacy, downloads.inbox.files.length)
  const navigation = useNavigationPosition()
  const pickDestination = (entry: Destination) => {
    if (entry.game) {
      const id = entry.game
      if (id !== gameId) void guarded(() => changeGame(id))
    } else if (tab !== entry.id || entry.id === 'mods')
      void guarded(() =>
        navigate(entry.id, entry.id === 'mods' ? { source: 'local', refresh: tab === 'mods' } : undefined),
      )
  }
  const drawer = nativeDesktop && tab === 'library' && pageLink && 'resource' in pageLink && pageLink.resource === 'downloads'
  const overlay = nativeDesktop && (tab === 'library' || tab === 'diagnostics')
  const parentTab = overlay ? 'mods' : tab === 'quicklaunch' ? 'profiles' : tab
  const pageTitle = nativeDesktop && tab === 'library'
    ? t(drawer ? 'lib.downloads' : 'nav.history')
    : groups.flatMap((group) => group.items).find((entry) => entry.id === tab)?.name ||
    t(tab === 'settings' ? 'settings' : 'mods')
  useEffect(() => {
    document.title = 'Nmodm · ' + pageTitle
  }, [pageTitle])
  const currentPath = games ? games.installations[games.activeGameId].executablePath : null
  const shared = gameId
    ? {
        gameId,
        onBusyChange: setBusy,
        resourceLink: pageLink && 'resource' in pageLink ? pageLink : undefined,
        settingsSection: pageLink && 'section' in pageLink ? pageLink.section : undefined,
        presetId: pageLink && 'presetId' in pageLink ? pageLink.presetId : undefined,
        focusEngine: !!pageLink && 'focusEngine' in pageLink,
        dropFiles: pageLink && 'dropFiles' in pageLink ? pageLink.dropFiles : undefined,
        profileLink: pageLink && 'profileId' in pageLink ? pageLink : undefined,
        installed: pageLink && 'installed' in pageLink ? pageLink.installed : undefined,
        modFilter: pageLink && 'modFilter' in pageLink ? pageLink.modFilter : undefined,
        graphKind: pageLink && 'graphKind' in pageLink ? pageLink.graphKind : undefined,
        onNavigate: (next: string, link?: PageLink) => void guarded(() => navigate(next, link, true)),
      }
    : null
  const back = trail[trail.length - 1]
  const backName =
    nativeDesktop && back?.tab === 'library'
      ? t(back.link && 'resource' in back.link && back.link.resource === 'downloads' ? 'lib.downloads' : 'nav.history')
      : groups.flatMap((g) => g.items).find((item) => item.id === back?.tab)?.name || t('mod.workspace')
  const showReturn = overlay || trail.length > 0 || !['library', 'profiles', 'quicklaunch', 'diagnostics', 'settings'].includes(tab)
  const fill = ['mods', 'library', 'profiles', 'games', 'settings', 'quicklaunch', 'misc'].includes(tab)
  return (
    <LeaveProvider value={guard}>
      <TaskProvider onBusy={setWorking}>
        <ControllerGuide />
        <div className="desk-frame" data-current={tab} data-navigation={navigation.mode}>
          {dragFiles && (
            <div role="status" className="native-drop-overlay">
              <Download size={34} />
              <strong>{t(tab === 'profiles' ? 'prof.import' : 'installMods')}</strong>
              <span>{t('dropReview')}</span>
            </div>
          )}
          <WorkspaceBar
            mode={navigation.mode}
            limit={navigation.limit}
            onChange={(id) => void guarded(() => changeGame(id))}
            version={appVersion}
            games={games}
            groups={groups}
            tab={parentTab}
            onPick={pickDestination}
            onClose={() => void close()}
          />
          <div className="desk-body">
            {navigation.mode === 'left' && (
              <WorkspaceSidebar
                groups={visibleGroups(groups)}
                tab={parentTab}
                onPick={pickDestination}
                gamePicker={{
                  games,
                  onChange: (id) => void guarded(() => changeGame(id)),
                  managing: tab === 'games',
                }}
              />
            )}
            <div className="desk-work">
              <main
                className="desk-main"
                onInputCapture={(e) => {
                  if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement)
                    lastEdit.current = e.target
                }}
                {...(logOverlay ? { inert: '' } : {})}
              >
                {gameError ? (
                  <EmptyState icon={CircleAlert} title={t('common:games.failed')} detail={gameError}>
                    <Button icon={RefreshCw} onClick={load}>
                      {t('retry')}
                    </Button>
                  </EmptyState>
                ) : !games || !shared ? (
                  <Busy />
                ) : (
                  <>
                    <div
                      key={shared.gameId}
                      className="app-page page-fit mod-workspace"
                      data-behind-drawer={!!drawer}
                      data-view={tab === 'mods' ? 'mods' : undefined}
                      {...(tab !== 'mods' ? { inert: '' } : {})}
                    >
                      <PageBoundary>
                        <Suspense fallback={<Busy />}>
                          <ModsPage
                            {...shared}
                            sessions={sessions.current}
                            intent={tab === 'mods' ? pageLink : undefined}
                            visible={tab === 'mods'}
                            gamePath={currentPath}
                            apply={applyGames}
                            queue={downloads}
                            launchState={activity?.gameId === gameId ? activity?.state : undefined}
                          />
                        </Suspense>
                      </PageBoundary>
                    </div>
                    {tab !== 'mods' && (
                      <section className="tool-layer" data-drawer={!!drawer} aria-label={pageTitle} tabIndex={-1}>
                        {drawer && <button className="drawer-shade" tabIndex={-1} aria-label={t('mod.back')} onClick={goBack} />}
                        {showReturn && (
                          <div className="tool-return">
                            <button type="button" ref={layerBack} onClick={goBack} className="tool-back">
                              <ArrowLeft size={16} />
                              {t('mod.return', { name: backName })}
                            </button>
                            <span className="tool-context">{pageTitle}</span>
                            <kbd>Esc</kbd>
                            <button
                              type="button"
                              className="tool-close"
                              onClick={() => void guarded(() => navigate('mods'))}
                              aria-label={t('mod.back')}
                              title={t('mod.back')}
                            >
                              <X size={16} />
                            </button>
                          </div>
                        )}
                        <div
                          key={shared.gameId + ':' + tab}
                          className={'app-page ' + (fill ? 'page-fit' : 'page-scroll')}
                          data-view={tab}
                        >
                          <PageBoundary>
                            <Suspense fallback={<Busy />}>
                              {tab === 'games' && (
                                <GamesPage
                                  games={games}
                                  busy={busy}
                                  setBusy={setBusy}
                                  apply={applyGames}
                                  select={(id) => void guarded(() => changeGame(id))}
                                />
                              )}
                              {tab === 'library' && (
                                <LibraryPage key={nativeDesktop ? shared.resourceLink?.resource : undefined} {...shared} downloads={downloads} onResourceChange={rememberResource} />
                              )}
                              {nativeDesktop && tab === 'diagnostics' && <NativeToolsPage {...shared} />}
                              {tab === 'profiles' && <ProfilesPage {...shared} />}
                              {tab === 'settings' && (
                                <SettingsPage
                                  {...shared}
                                  version={appVersion}
                                  position={navigation.position}
                                  onPosition={navigation.change}
                                />
                              )}
                              {tab === 'quicklaunch' &&
                                (legacy ? <QuickLaunchPage {...shared} /> : <GamePresetsPage {...shared} />)}
                              {legacy && ConfigPage && tab === 'config' && (
                                <ConfigPage
                                  key={currentPath || ''}
                                  gamePath={currentPath}
                                  onSavePath={saveGamePath}
                                  onBusyChange={setBusy}
                                />
                              )}
                              {legacy && !nativeDesktop && LanGamingPage && tab === 'lan' && (
                                <LanGamingPage onBusyChange={setBusy} onNavigate={shared.onNavigate} />
                              )}
                              {legacy && tab === 'vlan' && (
                                <VirtualLanPage onBusyChange={setBusy} onNavigate={shared.onNavigate} />
                              )}
                              {legacy && tab === 'misc' && <MiscPage onBusyChange={setBusy} />}
                            </Suspense>
                          </PageBoundary>
                        </div>
                      </section>
                    )}
                  </>
                )}
              </main>
              {gameId && (
                <LaunchLogPanel gameId={gameId} page={tab} onOverlay={setLogOverlay} onActivity={setActivity} />
              )}
            </div>
          </div>
        </div>
      </TaskProvider>
    </LeaveProvider>
  )
}
