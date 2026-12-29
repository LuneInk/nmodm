import type { useDownloads } from '../hooks/useDownloads'
import { SearchBox } from '../components/library/Common'
import type { GameRegistryData, GameId } from '../../../shared/games'
import type { LaunchState } from '../../../shared/launchLogs'
import type { WorkspaceSession } from '../utils/workspaceSession'
import { useLaunchInspection } from '../hooks/useLaunchInspection'
import type { EngineStatus, EngineAction } from '../../../shared/engines'
import { PackContentsView, ForkDialog } from '../components/workspace/ProfileActions'
import LaunchDock from '../components/workspace/LaunchDock'
import { ResourceBrowser, useWorkspaceResources, type ModSource } from '../components/workspace/WorkspaceResources'
import { useModInstall } from '../components/library/useModInstall'
import { changed } from '../components/library/model'
import { gameBase } from '../components/GameSwitcher'
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useDesktopLayout } from '../hooks/useDesktopLayout'
import { useTranslation } from 'react-i18next'
import {
  FolderTree,
  FileCog,
  Pencil,
  FolderOpen,
  ArchiveRestore,
  Link2Off,
  Trash2,
  Eye,
  ListFilter,
  ArrowDownUp,
  Box,
  Boxes,
  Puzzle,
  TriangleAlert,
  MessageSquare,
  Download,
  ListOrdered,
  PackagePlus,
  CloudDownload,
  ChevronRight,
  FilePlus,
  GripVertical,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react'
import type { NativeItem } from '../types'
import {
  invoke,
  manager,
  useJob,
  useOperation,
  type PageProps,
  type ProfileLink,
  type PageLink,
} from '../hooks/useManager'
import { itemKey, itemName, itemPath, useInventory, type Item } from '../hooks/useInventory'
import { gameApi } from '../gameApi'
import { modMatches } from '../components/ModFilters'
import { RowMenu, type Action, type ContextOrigin } from '../components/UI'
import {
  presentationScope,
  displayKey,
  groupSelection,
  readAliases,
  renamePresentation,
  copyGroupSelections,
  writeAlias,
} from '../utils/modPresentation'
import { Badge, Busy, Button, EmptyState, IconButton, Notice, Segments, Select, Toggle, useUI } from '../components/UI'
import { Conflicts, Details, ScalingModal } from '../components/ModInspector'
import { ModPager, ModViewOptions } from '../components/ModViewOptions'
import {
  groupInstallations,
  canDetach,
  detachItem,
  addedRuleConflict,
  sameRuleSelection,
  installationRoot,
  listPreferences,
  windowItems,
  type ListView,
  type ModFolder,
} from '../utils/modList'
import { ModPane, useModPane } from '../components/ModPane'
import { conflictPartners } from '../utils/modConflicts'
import WorkspaceHeader from '../components/workspace/WorkspaceHeader'
import {
  DirectoryActions,
  VersionDialog,
  type VersionTarget,
  type DirectoryAction,
} from '../components/workspace/DirectoryActions'
import { nativeDesktop } from '../platform'

import type { InstallResult } from '../components/library/model'

type Scale = { healthScaling: number; damageScaling: number; postureScaling: number; version?: string }
type Group = 'packages' | 'natives'
type Tab = 'details' | 'conflicts' | 'toml'
const section = (item: Item): Group => ('source' in item ? 'packages' : 'natives')
const hasRules = (item: Item) => !!item.loadBefore?.length || !!item.loadAfter?.length

type Props = Partial<PageProps> & {
  visible?: boolean
  intent?: PageLink
  gamePath?: string | null
  apply?: (games: GameRegistryData) => void
  launchState?: LaunchState
  sessions?: Map<GameId, WorkspaceSession>
  queue?: ReturnType<typeof useDownloads>
}
const ignore = () => {}

function restoreScroll(el: HTMLElement, top: number) {
  el.scrollTop = top
  if (el.scrollTop >= top - 1) return ignore
  const observer = new ResizeObserver(() => {
    el.scrollTop = top
    if (el.scrollTop >= top - 1) done()
  })
  const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown']
  const done = () => {
    observer.disconnect()
    for (const type of inputs) el.removeEventListener(type, done)
  }
  for (const type of inputs) el.addEventListener(type, done, { passive: true })
  observer.observe(el)
  return done
}

export default function ModsPage({
  gameId = 'nightreign',
  onBusyChange = ignore,
  onNavigate = ignore,
  visible: active = true,
  intent,
  gamePath = null,
  apply = ignore,
  launchState,
  sessions,
  queue,
}: Props = {}) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const inv = useInventory(gameId, active)
  const { run, busy } = useOperation(onBusyChange)
  const job = useJob()
  const [history, setHistory] = useState<VersionTarget>()
  const [source, setSource] = useState<ModSource>('local')
  const [options, setOptions] = useState(false)
  const [request, setRequest] = useState<ProfileLink>()
  const scope = JSON.stringify([inv.rows?.catalog.activeId, inv.rows?.modsPath])
  const inspection = useLaunchInspection(
    { gameId, gamePath, activeId: inv.rows?.catalog.activeId ?? '', snapshot: inv.snapshot },
    active && !!inv.rows && !inv.reading,
  )
  const linked = !!(inspection.selection ? inspection.selection.packPath : inv.rows?.packPath)
  const [fork, setFork] = useState<{ id: string; save: boolean; patch: boolean; revision: string; blank: boolean }>()
  const changeEngine = async (action: EngineAction) => {
    await run(async () => {
      const id = inv.rows?.catalog.activeId
      if (!id || !(await inv.flush())) return
      const next = await invoke<EngineStatus>(gameId, 'game:engine', id, action)
      inspection.acceptSelection(next)
      if (action.op !== 'select') {
        selectSource('local')
        await inv.reload()
      }
    })
  }
  const [panelBusy, setPanelBusy] = useState(false)
  const [hover, setHover] = useState(false)
  const panelState = (value: boolean) => {
    setPanelBusy(value)
    onBusyChange(value)
  }
  const launching = launchState === 'running' || launchState === 'preparing'
  const locked = inv.reading || busy || !!history || panelBusy || !active
  const editLocked = locked || launching || linked
  const [memory] = useState(() => sessions?.get(gameId))
  const [query, setQuery] = useState(memory?.query ?? '')
  const [installation, setInstallation] = useState(memory?.installation)
  const [filter, setFilter] = useState<string>(memory?.filter ?? 'all')
  const [key, setKey] = useState(memory?.key ?? '')
  const [context, setContext] = useState<{ key: string; scope: string; at: ContextOrigin }>()
  const [aliasVersion, setAliasVersion] = useState(0)
  const space = inv.rows?.modsPath ? presentationScope(gameId, inv.rows.modsPath) : ''
  const aliases = useMemo(() => (space ? readAliases(space) : new Map<string, string>()), [space, aliasVersion])
  const aliasFor = (item: Item) => aliases.get(displayKey(item))
  const groups = useMemo(
    () => groupSelection(space, inv.rows?.catalog.activeId ?? ''),
    [space, inv.rows?.catalog.activeId],
  )
  const [tab, setTab] = useState<Tab>(memory?.tab ?? 'details')
  const [conflictSource, setConflictSource] = useState(memory?.conflictSource ?? '')
  const partners = useMemo(() => conflictPartners(inv.conflicts?.conflicts), [inv.conflicts])
  const { narrow, width, setSurface, open: requested, setOpen } = useModPane(memory?.docked)
  const [coop, setCoop] = useState<Scale | null>(null)
  const [fold, setFold] = useState(memory?.fold ?? { packages: false, natives: false })
  const [view, setView] = useState(listPreferences)
  const [viewOpen, setViewOpen] = useState(false)
  const [pageIndex, setPageIndex] = useState(memory?.pageIndex ?? 0)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => memory?.collapsed ?? new Set())
  const scroll = useRef<HTMLDivElement>(null)
  const moved = useRef<'keyboard' | 'pointer' | null>(null)
  const inspector = useRef<HTMLDivElement>(null)
  const restored = useRef(false)
  const plan = useRef(memory?.scope)
  const session = useRef<WorkspaceSession>()
  const resetSelection = () => {
    setQuery('')
    setInstallation(undefined)
    setFilter('all')
    setKey('')
    setTab('details')
    setConflictSource('')
    setPageIndex(0)
    setCollapsed(new Set())
    setFold({ packages: false, natives: false })
  }
  const selectSource = (next: ModSource) => {
    if (narrow) setOpen(false)
    setSource(next)
    setHover(false)
  }
  const props = { gameId, onNavigate, onBusyChange: panelState }
  const resources = useWorkspaceResources({
    ...props,
    active: active && !inv.reading,
    snapshot: inv.catalogRevision,
    scope,
    locked: editLocked,
    run,
    flush: inv.flush,
    onRefresh: inv.reload,
    onSource: (next) => {
      setRequest(undefined)
      selectSource(next)
    },
  })
  const setup = useModInstall({
    gameId,
    onNavigate,
    busy: editLocked,
    run,
    beforeInstall: inv.flush,
    onRefresh: inv.reload,
    workspace: true,
  })
  const lastIntent = useRef<PageLink>()
  useDesktopLayout(() => {
    const rows = inv.rows
    if (!rows || !active || inv.reading) return
    if (plan.current && plan.current !== scope) {
      resetSelection()
      setup.clear()
      setRequest(undefined)
      resources.clearInitial()
      selectSource('local')
      restored.current = true
    }
    plan.current = scope
    if (intent && lastIntent.current !== intent) {
      lastIntent.current = intent
      if (
        linked &&
        (('source' in intent && intent.source !== 'local') ||
          ('profileId' in intent && intent.requirement) ||
          'installed' in intent ||
          'modFilter' in intent ||
          'dropFiles' in intent)
      ) {
        selectSource('local')
        ui.toast(t('packView.switchFirst'), 'warn')
        return
      }
      if ('profileId' in intent && intent.requirement) {
        resources.clearInitial()
        setRequest(intent)
        selectSource('nexus')
      }
      if ('source' in intent) {
        selectSource(intent.source)
        // Re-selecting Local also resynchronizes external changes when a filesystem
        // watcher is unavailable. Keep the user's current search and selection.
        if (intent.refresh) void inv.reload()
      }
      if ('installed' in intent || 'modFilter' in intent) {
        restored.current = true
        resetSelection()
        selectSource('local')
        if ('installed' in intent) {
          setQuery(intent.installed)
          setInstallation(intent.installed)
          setup.setReceipt(undefined)
        } else setFilter(intent.modFilter)
      }
      if ('dropFiles' in intent) void setup.choose(intent.dropFiles)
    }
  }, [active, intent, inv.reading, scope, linked])
  useDesktopLayout(() => {
    if (!inv.rows || !scroll.current) return
    if (!restored.current) {
      if (memory && memory.scope === scope) {
        restored.current = true
        // An async launch warning can reduce the list height after mount. Retry
        // only the portion clamped by layout, never move it after user input.
        const anchored = restoreScroll(scroll.current, memory.scrollTop)
        const detail = inspector.current && restoreScroll(inspector.current, memory.inspectorTop)
        return () => {
          anchored()
          detail?.()
        }
      }
      restored.current = true
    } else scroll.current.scrollTop = 0
  }, [query, filter, view, pageIndex, inv.rows?.profilePath])
  useDesktopLayout(() => {
    if (!inv.rows) return
    session.current = {
      scope,
      query,
      installation,
      filter,
      key,
      tab,
      conflictSource,
      fold,
      pageIndex,
      collapsed,
      scrollTop: session.current?.scrollTop ?? memory?.scrollTop ?? 0,
      inspectorTop: session.current?.inspectorTop ?? memory?.inspectorTop ?? 0,
      docked: narrow ? (memory?.docked ?? true) : requested,
    }
  })
  useDesktopLayout(
    () => () => {
      if (sessions && session.current) sessions.set(gameId, session.current)
    },
    [gameId, sessions],
  )
  const openMods = () => {
    if (!locked && inv.rows) void run(() => invoke(gameId, 'game:open-mods'))
  }
  useEffect(() => {
    if (!active || source !== 'local') return
    const focus = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        !event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.shiftKey ||
        !['f', 'e', 'i'].includes(event.key.toLowerCase()) ||
        document.querySelector(
          '[role="dialog"]:not(.mod-drawer),[role="alertdialog"],[role="listbox"],[role="menu"],.console-status[aria-expanded="true"]',
        )
      )
        return
      if (event.key.toLowerCase() === 'e') {
        event.preventDefault()
        if (!event.repeat) openMods()
        return
      }
      if (document.querySelector('.mod-drawer')) return
      event.preventDefault()
      if (event.key.toLowerCase() === 'i') {
        if (!event.repeat && linked) ui.toast(t('packView.switchFirst'), 'warn')
        else if (!event.repeat && !editLocked && inv.rows) void setup.choose()
        return
      }
      const input = document.querySelector<HTMLInputElement>(
        linked ? '.pack-view .search-control input' : '.inventory-split .manager-toolbar .search-control input',
      )
      input?.focus()
      input?.select()
    }
    window.addEventListener('keydown', focus)
    return () => window.removeEventListener('keydown', focus)
  }, [active, source, openMods])
  useDesktopLayout(() => {
    if (!moved.current) return
    const row = scroll.current?.querySelector<HTMLElement>('.mod-entry[data-current=true]')
    if (moved.current === 'keyboard') row?.querySelector<HTMLElement>('.entry-grip')?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest' })
    moved.current = null
  }, [inv.rows, view])
  const dragged = useRef<Item | null>(null)
  const [target, setTarget] = useState('')
  const [below, setBelow] = useState(false)
  const rows = inv.rows
  const items: Item[] = rows ? [...rows.packages, ...rows.natives] : []
  const counts = new Map(groupInstallations(items).map((group) => [group.key, group.entries.length]))
  const findRecord = (item: Item) => resources.installed.get(installationRoot(item)?.toLowerCase() ?? '')
  const updateCount = resources.catalog.filter(changed).length
  const filtered = filter !== 'all' || !!query.trim() || !!installation
  const summary = (item: Item) =>
    'source' in item && !inv.dirty ? inv.conflicts?.conflictsByMod[item.source] : undefined
  const matches = (item: Item) => {
    if (installation && installationRoot(item)?.toLowerCase() !== installation.toLowerCase()) return false
    const s = 'source' in item ? inv.conflicts?.conflictsByMod[item.source] : undefined
    return (
      modMatches(
        item,
        query,
        ['conflictOnly', 'external', 'updates'].includes(filter) ? 'all' : filter,
        aliasFor(item),
      ) &&
      (filter !== 'conflictOnly' || !!(s?.overwritesCount || s?.overwrittenByCount)) &&
      (filter !== 'external' || item.isExternal) &&
      (filter !== 'updates' || !!(findRecord(item) && changed(findRecord(item)!)))
    )
  }
  const visible = items.filter(matches)
  const page = windowItems(visible, view, pageIndex)
  const selected = page.items.find((item) => itemKey(item) === key) || page.items[0]
  const open = (!narrow || (active && source === 'local')) && requested && (!!selected || tab !== 'details')
  // Losing the last match dismisses a temporary drawer. A later scan must
  // not open it again. A docked inspector keeps its desktop preference.
  useDesktopLayout(() => {
    if (narrow && requested && (!rows || !open || linked)) setOpen(false)
  }, [narrow, requested, rows, open, linked, setOpen])
  if (!rows)
    return inv.reading ? (
      <Busy />
    ) : (
      <EmptyState title={t('failed')} detail={inv.error}>
        <Button onClick={inv.refresh}>{t('retry')}</Button>
        <Button onClick={() => onNavigate?.('profiles')}>{t('profiles')}</Button>
      </EmptyState>
    )
  const assetRules = rows.packages.some(hasRules)
  const readOrder = filtered
  const changeView = (next: ListView, keepSelection = true) => {
    try {
      localStorage.setItem('nmodm.list', JSON.stringify(next))
    } catch {
      /* keep in memory */
    }
    setView(next)
    const index =
      keepSelection && selected
        ? next.folders
          ? groupInstallations(visible).findIndex((group) => group.entries.includes(selected))
          : visible.indexOf(selected)
        : 0
    setPageIndex(next.size ? Math.floor(Math.max(0, index) / next.size) : 0)
    setFold({ packages: false, natives: false })
    setCollapsed(new Set())
    if (keepSelection && selected) {
      setKey(itemKey(selected))
      moved.current = 'pointer'
    }
  }
  const activeTab = selected || tab !== 'details' ? tab : 'toml'
  const selectedKey = selected ? itemKey(selected) : ''
  const scoped = selected && 'source' in selected && selected.source === conflictSource ? summary(selected) : undefined
  const update = (item: Item, patch: Partial<NativeItem>) => {
    const group = section(item)
    const apply = (confirmed = false) => {
      const applied = inv.change((latest) => {
        const index = rows[group].findIndex((row) => row === item)
        if (index < 0) return
        if (!confirmed && latest[group] !== rows[group]) return
        if (
          confirmed &&
          (latest.catalog.activeId !== rows.catalog.activeId ||
            latest.profilePath !== rows.profilePath ||
            latest.modsPath !== rows.modsPath ||
            latest.packPath !== rows.packPath ||
            !sameRuleSelection(rows, latest))
        )
          return
        return { [group]: latest[group].map((row, i) => (i === index ? { ...row, ...patch } : row)) }
      })
      if (!applied) ui.toast(t('mod.changedWhileConfirming'), 'warn')
      else if (patch.enabled !== undefined) groups.forget(groupInstallations([item])[0].key)
    }
    if (patch.enabled && 'source' in item && (rows.regulationSources?.length ?? 0) > 1) {
      const next = rows.packages.map((row) => (row === item ? { ...row, enabled: true } : row))
      const root = addedRuleConflict(rows.regulationSources, rows.packages, next)
      if (root) {
        void run(async () => {
          const accepted = await ui.ask({
            title: t('mod.extraRule'),
            detail: t('mod.extraRuleInfo', { name: root, source: item.source }),
            confirm: t('mod.extraRuleConfirm'),
            danger: true,
          })
          if (accepted) apply(true)
        })
        return
      }
    }
    apply()
  }
  const reorder = (item: Item, index: number, keyboard = false) => {
    const group = section(item)
    const list: Item[] = [...rows[group]]
    const from = list.indexOf(item)
    if (readOrder || editLocked || from === -1 || index < 0 || index >= list.length || index === from) return
    list.splice(from, 1)
    list.splice(index, 0, item)
    moved.current = keyboard ? 'keyboard' : 'pointer'
    inv.change({ [group]: list })
    setKey(itemKey(item))
    if (view.size) {
      const ordered = group === 'packages' ? [...list, ...rows.natives] : [...rows.packages, ...list]
      const position = view.folders
        ? groupInstallations(ordered).findIndex((folder) => folder.entries.includes(item))
        : ordered.indexOf(item)
      setPageIndex(Math.floor(position / view.size))
    }
    if (list.some(hasRules)) ui.toast(t('mod.activeRules'), 'info')
  }
  const drop = (event: DragEvent, item: Item) => {
    event.preventDefault()
    const source = dragged.current
    setTarget('')
    dragged.current = null
    if (!source || section(source) !== section(item)) return
    reorder(source, (rows[section(item)] as Item[]).indexOf(item))
  }
  const show = (item: Item) => {
    setKey(itemKey(item))
    setConflictSource('')
    setOpen(true)
    setTab('details')
  }
  const remove = (item: Item) => {
    if (locked) return
    void run(async () => {
      if (!(await inv.flush())) return
      const action = t(item.isExternal ? 'mod.unlink' : 'mod.detach')
      if (
        !(await ui.ask({
          title: action + ' · ' + itemName(item),
          detail: t(item.isExternal ? 'mod.unlinkInfo' : 'mod.detachHint'),
          danger: true,
          confirm: action,
        }))
      )
        return
      if (!inv.change((latest) => detachItem(latest, item))) {
        ui.toast(t('mod.changedWhileConfirming'), 'warn')
        return
      }
      if (await inv.flush()) await inv.reload()
    })
  }
  const batch = (enable: boolean, reset = false) => {
    function change<T extends Item>(item: T) {
      if (reset)
        return {
          ...item,
          enabled: false,
          loadBefore: undefined,
          loadAfter: undefined,
          ...('path' in item ? { loadEarly: false } : {}),
        }
      if (!matches(item) || (enable && item.missing)) return item
      return { ...item, enabled: enable }
    }
    // The inventory watcher can finish a new scan while the prompt is open.
    // Only update the latest rows, and only for the originally selected plan.
    let blocked: string | undefined
    const updated = inv.change((latest) => {
      if (
        latest.catalog.activeId !== rows.catalog.activeId ||
        latest.profilePath !== rows.profilePath ||
        latest.modsPath !== rows.modsPath
      )
        return
      const packages = latest.packages.map(change)
      if (enable && !reset) {
        blocked = addedRuleConflict(latest.regulationSources, latest.packages, packages)
        if (blocked) return
      }
      return { packages, natives: latest.natives.map(change) }
    })
    if (blocked) ui.toast(t('mod.chooseRule', { name: blocked }), 'warn')
    else if (!updated) ui.toast(t('mod.changedWhileConfirming'), 'warn')
    else for (const group of groupInstallations(reset ? items : visible)) groups.forget(group.key)
  }
  const reset = () =>
    run(async () => {
      if (!(await inv.flush())) return
      if (await ui.ask({ title: t('mod.reset'), detail: t('mod.resetInfo'), confirm: t('clear'), danger: true }))
        batch(false, true)
    })
  const beginProfile = (blank: boolean, save = false, patch = false) =>
    run(async () => {
      if ((linked && !blank) || launching || !(await inv.flush())) return
      const revision = inv.currentRevision()
      if (revision) setFork({ id: rows.catalog.activeId, save, patch, revision, blank })
    })
  const activate = (id: string) =>
    run(async () => {
      if (!(await inv.flush())) return
      await invoke(gameId, 'game:profiles-activate', id)
      resetSelection()
      await inv.reload()
    })
  const add = (native: boolean) =>
    run(async () => {
      if (!(await inv.flush())) return
      const api = gameApi(gameId)
      const result = await (native ? api.addExternalNative() : api.addExternalMod())
      if (!result.success) {
        if (result.error || result.message) throw Error(result.error || result.message)
        return
      }
      await inv.reload()
    })
  const loadScaling = () =>
    run(async () => {
      const res = await window.electronAPI.loadNrscSettings()
      if (!res.success || !res.settings) throw Error(res.error || t('failed'))
      setCoop({ ...res.settings, version: res.version })
    })
  const saveScaling = (values: Scale) =>
    run(async () => {
      const res = await window.electronAPI.saveNrscSettings({ ...values, version: coop?.version })
      if (!res.success) throw Error(res.error || t('failed'))
      if (!inv.dirty) await inv.reload()
      setCoop(null)
      ui.toast(t('saved'))
    })
  const positions = new Map<Item, number>()
  for (const list of [rows.packages, rows.natives]) list.forEach((item, index) => positions.set(item, index))
  const renderItem = (item: Item) => {
    const record = findRecord(item)
    const group = section(item)
    const index = positions.get(item)!
    const k = itemKey(item),
      label = aliasFor(item) || itemName(item),
      s = summary(item)
    const effectiveRank = assetRules && s ? s.priorityRank + 1 : undefined
    const position = t('mod.position', { index: index + 1 })
    const others = s && partners.get(s.modPath)
    const counts = [
      s?.overwrittenByCount && t('mod.loses', { count: s.overwrittenByCount }),
      s?.overwritesCount && t('mod.wins', { count: s.overwritesCount }),
    ]
      .filter(Boolean)
      .join(' · ')
    const hint =
      others?.losses && !s?.overwritesCount
        ? t('mod.losesTo', { name: others.losses.name })
        : others?.wins && !s?.overwrittenByCount
          ? t('mod.winsOver', { name: others.wins.name })
          : counts
    const conflictLabel = hint === counts ? hint : hint + ' · ' + counts
    const Kind = group === 'packages' ? Box : Puzzle
    const description = [
      label,
      aliasFor(item) && itemName(item),
      itemPath(item) === label ? '' : itemPath(item),
      item.comment,
      hint,
    ]
      .filter(Boolean)
      .join(' · ')
    const first = item.missing ? t('missing') : item.isExternal ? t('external') : ''
    const second = hasRules(item) ? t('mod.rule') : 'path' in item && item.loadEarly ? t('mod.preload') : ''
    return (
      <div
        key={k}
        className="mod-entry"
        data-selected={item === selected && open}
        data-current={item === selected}
        data-drop={target === k ? (below ? 'after' : 'before') : undefined}
        data-active={item.enabled}
        data-type={group}
        data-item={k}
        onDragOver={(event) => {
          const source = dragged.current
          if (!source || source === item || section(source) !== group) {
            setTarget('')
            return
          }
          event.preventDefault()
          setTarget(k)
          setBelow(positions.get(source)! < index)
        }}
        onDrop={(e) => drop(e, item)}
        onContextMenu={(e) => {
          e.preventDefault()
          const button = e.currentTarget.querySelector<HTMLElement>('.entry-main')
          if (button) openContext(item, button, e.clientX, e.clientY)
        }}
      >
        <button
          type="button"
          disabled={editLocked || readOrder}
          className="entry-grip"
          aria-label={t('mod.move', { name: label })}
          title={filtered ? t('mod.locked') : t('drag') + ' · ↑ ↓'}
          draggable={!editLocked && !readOrder}
          onDragStart={(e) => {
            dragged.current = item
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', label)
          }}
          onDragEnd={() => {
            setTarget('')
            dragged.current = null
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault()
              reorder(item, index + (e.key === 'ArrowUp' ? -1 : 1), true)
            }
          }}
        >
          <GripVertical size={17} />
        </button>
        <span
          className="entry-order"
          data-priority={effectiveRank}
          title={effectiveRank ? position + ' · ' + t('mod.priorityRank', { index: effectiveRank }) : position}
        >
          {effectiveRank ? '#' + effectiveRank : String(index + 1).padStart(2, '0')}
        </span>
        <Toggle
          disabled={editLocked || (!!item.missing && !item.enabled && !('path' in item && item.optional))}
          checked={item.enabled}
          label={t('mod.load', { name: label })}
          onChange={(enabled) => {
            setKey(k)
            update(item, { enabled })
          }}
        />
        <button
          className="entry-main"
          type="button"
          title={description}
          aria-label={label + ' · ' + t('mod.inspect')}
          aria-pressed={item === selected && open}
          onClick={() => show(item)}
          onKeyDown={(event) => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault()
              openContext(item, event.currentTarget)
            }
          }}
        >
          <Kind size={17} aria-hidden />
          <span className="entry-text">
            <strong>{label}</strong>
          </span>
          {record && changed(record) && (
            <Badge tone="warn" title={t('lib.changed')}>
              {record.nexus?.latest}
            </Badge>
          )}
          {item.comment && <MessageSquare className="entry-comment" size={14} aria-label={item.comment} />}
          {first && <Badge tone={item.missing ? 'danger' : 'normal'}>{first}</Badge>}
          {second && <Badge tone="info">{second}</Badge>}
        </button>
        {hint && (
          <button
            type="button"
            className="entry-warning"
            data-win={!s?.overwrittenByCount}
            title={conflictLabel}
            aria-label={t('mod.shortcutConflict') + ' · ' + label + ' · ' + conflictLabel}
            onClick={() => {
              setKey(k)
              setConflictSource(s?.modPath ?? '')
              setOpen(true)
              setTab('conflicts')
            }}
          >
            <TriangleAlert size={15} />
            <span>{hint}</span>
          </button>
        )}
      </div>
    )
  }
  const renderGroup = (group: Group) => {
    const isPackage = group === 'packages'
    const name = isPackage ? t('mod.files') : 'DLL'
    const list = page.items.filter((item) => section(item) === group)
    if (!list.length) return null
    const total = page.pages > 1 ? visible.filter((item) => section(item) === group).length : list.length
    return (
      <div data-group={group}>
        <button
          className="mod-group"
          aria-expanded={!fold[group]}
          onClick={() => setFold({ ...fold, [group]: !fold[group] })}
        >
          <ChevronRight size={15} />
          {name}
          <span>{list.length === total ? total : list.length + ' / ' + total}</span>
        </button>
        {!fold[group] && list.map(renderItem)}
      </div>
    )
  }
  const renderFolder = ({ key, name, entries }: ModFolder) => {
    if (entries.length === 1) return renderItem(entries[0])
    const partial = entries.length !== (counts.get(key) ?? entries.length)
    const folded = collapsed.has(key) && !filtered
    const toggleFold = () => {
      const next = new Set(collapsed)
      if (folded) next.delete(key)
      else next.add(key)
      setCollapsed(next)
    }
    const on = entries.filter((item) => item.enabled).length
    const available = entries.filter((item) => !item.missing || item.enabled)
    const disable = on > 0
    const restoring = !disable && !!groups.read(key)
    const toggle = () => {
      if (partial || editLocked) return
      const members = new Set(entries)
      const { enabled, remember } = groups.plan({ key, name, entries })
      function change<T extends Item>(item: T) {
        return members.has(item) ? { ...item, enabled: enabled.has(item) } : item
      }
      const packages = rows.packages.map(change)
      if (!disable && addedRuleConflict(rows.regulationSources, rows.packages, packages)) {
        if (folded) toggleFold()
        ui.toast(t('mod.chooseRule', { name }), 'warn')
        return
      }
      if (!inv.change((latest) => (latest === rows ? { packages, natives: rows.natives.map(change) } : undefined))) {
        ui.toast(t('mod.changedWhileConfirming'), 'warn')
        return
      }
      remember()
      if (restoring && !enabled.size) ui.toast(t('mod.groupGone'), 'warn')
    }
    return (
      <div className="mod-directory" key={key}>
        <div className="mod-group">
          <button className="ui-row min-w-0 flex-1" disabled={filtered} aria-expanded={!folded} onClick={toggleFold}>
            <ChevronRight size={14} />
            <FolderTree size={16} />
            <span className="truncate" title={name}>
              {name}
            </span>
            <Badge>
              {on} / {entries.length}
            </Badge>
          </button>
          <Button
            small
            variant="ghost"
            disabled={editLocked || !available.length || partial}
            title={partial ? t('mod.partialFolder') : undefined}
            onClick={toggle}
          >
            {t(disable ? 'mod.groupOff' : restoring ? 'mod.restoreGroup' : 'mod.groupOn')}
          </Button>
        </div>
        {!folded && entries.map(renderItem)}
      </div>
    )
  }
  const folder = selected ? installationRoot(selected) : undefined
  const manage = (op: DirectoryAction, folder: string) =>
    run(async () => {
      if (!folder || !(await inv.flush())) return
      const id = rows.catalog.activeId
      if (op === 'versions') {
        setHistory({ name: folder, id, modsPath: rows.modsPath })
        return
      }
      const context = { profileId: id, modsPath: rows.modsPath }
      if (op === 'rename') {
        const next = (
          await ui.prompt({ title: t('rename'), field: t('lib.packageName'), initial: folder, limit: 140 })
        )?.trim()
        if (!next || next === folder) return
        const current = await invoke<{ profileId: string; modsPath: string }>(gameId, 'game:workspace')
        if (id !== current.profileId || current.modsPath !== rows.modsPath) throw Error(t('mod.planChanged'))
        const result = await job<{ name: string }>(gameId, op, folder, next, nativeDesktop ? context : null)
        if (!result) return
        const renamed = result.name
        if (!renamed || renamed !== next) throw Error(t('mod.planChanged'))
        const persisted = renamePresentation(
          space,
          rows.catalog.profiles.map((profile) => profile.id),
          folder,
          renamed,
        )
        setAliasVersion((value) => value + 1)
        setup.setReceipt(undefined)
        ui.toast(t(persisted ? 'saved' : 'mod.localOnly'), persisted ? 'success' : 'warn')
        await inv.reload(false, false, (fresh) => {
          if (fresh.catalog.activeId !== id || presentationScope(gameId, fresh.modsPath) !== space) return
          resetSelection()
          setQuery(renamed)
          setInstallation(renamed)
        })
        return
      }
      if (op === 'remove') {
        if (!(await job(gameId, op, folder, null, nativeDesktop ? context : null))) return
        setup.setReceipt(undefined)
        ui.toast(t('lib.removeOK'))
        setInstallation(undefined)
        setQuery('')
      } else {
        const result = await job<InstallResult>(gameId, op, null, folder, nativeDesktop ? context : null)
        if (!result) return
        setup.installed(result)
        return
      }
      await inv.reload()
    })
  const openContext = (item: Item, returnTo: HTMLElement, x = 0, y = 0) => {
    if (editLocked) return
    const rect = returnTo.getBoundingClientRect()
    const key = itemKey(item)
    setKey(key)
    setContext({ key, scope, at: { returnTo, x: x || rect.left + 12, y: y || rect.bottom } })
  }
  const renameAlias = (item: Item) =>
    void run(async () => {
      const value = await ui.prompt({
        title: t('mod.alias'),
        field: itemName(item),
        initial: aliasFor(item) ?? '',
        detail: t('mod.aliasHint'),
        allowEmpty: true,
        limit: 80,
        confirm: t('save'),
      })
      if (value === null) return
      writeAlias(space, item, value)
      setAliasVersion((version) => version + 1)
    })
  const menuItems = (item: Item): Action[] => {
    const local = findRecord(item)
    const name = installationRoot(item)
    const actions: Action[] = [{ label: t('mod.inspect'), icon: Eye, run: () => show(item) }]
    if (local || nativeDesktop)
      actions.push({
        label: t('openFolder'),
        icon: FolderOpen,
        disabled: !!item.missing,
        run: () =>
          local
            ? resources.showFolder(local.name)
            : run(async () => {
                if (await inv.flush())
                  await manager(gameId, 'reveal-item', {
                    profileId: rows.catalog.activeId,
                    kind: section(item),
                    revision: inv.currentRevision(),
                    item: itemPath(item),
                    external: !!item.isExternal,
                  })
              }),
      })
    if (local) actions.push({ label: t('lib.config'), icon: FileCog, run: () => resources.editConfig(local.name) })
    actions.push({ label: t('mod.alias'), icon: Pencil, run: () => renameAlias(item) })
    if (name && nativeDesktop)
      actions.push({
        divider: true,
        label: t('nav.history'),
        icon: ArchiveRestore,
        run: () => manage('versions', name),
      })
    if (local)
      actions.push({
        label: t('lib.remove') + ' · ' + local.name,
        icon: Trash2,
        danger: true,
        run: () => manage('remove', local.name),
      })
    if (item.isExternal || (nativeDesktop && canDetach(item, rows[section(item)]))) {
      actions.push({
        label: t(item.isExternal ? 'mod.unlink' : 'mod.detach'),
        icon: Link2Off,
        danger: true,
        run: () => remove(item),
      })
    }
    return actions
  }
  const knownFolders = new Set(
    items
      .map(installationRoot)
      .filter(Boolean)
      .map((name) => name!.toLowerCase()),
  )
  // The library can contain recognized folders that add no loadable
  // rows. Preserve file management for those without a second local Mods page.
  const otherFolders =
    filter === 'all'
      ? resources.catalog.filter(
          (item) =>
            !knownFolders.has(item.name.toLowerCase()) && item.name.toLowerCase().includes(query.trim().toLowerCase()),
        )
      : []
  const installationActions = (folder: string, missing = false) => (
    <DirectoryActions folder={folder} missing={missing} resources={resources} editLocked={editLocked} manage={manage} />
  )
  const selectedGroup: Item[] = selected ? rows[section(selected)] : []
  const canDrop =
    source === 'local' && !editLocked && !setup.batch.length && !options && !viewOpen && !coop && !(narrow && open)
  const acceptsDrop = () =>
    canDrop &&
    !document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],.console-backdrop')
  const openInstall = () => {
    if (!editLocked) void setup.choose()
  }
  const switchSource = (next: ModSource) => {
    if (next === source || locked) return
    void run(async () => {
      if (!(await inv.flush())) return
      selectSource(next)
    })
  }
  const showOrder = () => {
    selectSource('local')
    resetSelection()
    changeView({ ...view, folders: false }, false)
  }
  const dropProps = nativeDesktop
    ? {}
    : {
        onDragOver: (e: DragEvent) => {
          if (!e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          if (acceptsDrop()) setHover(true)
        },
        onDragLeave: (e: DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setHover(false)
        },
        onDrop: (e: DragEvent) => {
          if (!e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          setHover(false)
          if (acceptsDrop())
            void setup.choose(Array.from(e.dataTransfer.files, (file) => window.electronAPI.pathForDrop(file)))
        },
      }
  return (
    <div
      className="ui-fill mods-page"
      ref={setSurface}
      data-syncing={inv.reading}
      data-source={source}
      data-game={gameBase(gameId)}
      data-droppable={canDrop}
      data-drop-reason={launching ? 'running' : linked ? 'pack' : undefined}
      {...dropProps}
    >
      {hover && (
        <div className="native-drop-overlay">
          <Download size={32} />
          {t('lib.dropHere')}
        </div>
      )}
      {viewOpen && <ModViewOptions value={view} onChange={changeView} close={() => setViewOpen(false)} />}
      <WorkspaceHeader
        {...props}
        catalog={rows.catalog}
        inv={inv}
        setup={setup}
        locked={locked}
        editLocked={editLocked}
        switchingLocked={locked || launching}
        linked={linked}
        beforePreview={() => run(inv.flush)}
        compact={width <= 875}
        canCheck={resources.catalog.some((item) => item.nexus)}
        hasItems={!!items.length}
        hasResults={!!visible.length}
        source={source}
        downloads={queue?.inbox.files.length ?? 0}
        activate={activate}
        create={beginProfile}
        batch={batch}
        reset={reset}
        add={add}
        switchSource={switchSource}
        openInstall={openInstall}
        openMods={openMods}
        options={() => setOptions(true)}
        check={() => void resources.check()}
      />
      {context && !editLocked && context.scope === scope && selected && itemKey(selected) === context.key && (
        <RowMenu at={context.at} items={menuItems(selected)} close={() => setContext(undefined)} />
      )}
      {setup.batchDialog}
      {resources.dialogs}
      <div className="workspace-feedback ui-scroll">
        {setup.feedback}
        {resources.failure && (
          <Notice
            tone="warn"
            action={
              <Button small disabled={locked} onClick={resources.refresh}>
                {t('retry')}
              </Button>
            }
          >
            {t('mod.directoryReadError')}
          </Notice>
        )}
      </div>
      {rows.scanLimitAt && (
        <div className="mb-3">
          <Notice tone="warn">{t('mod.scanLimit', { path: rows.scanLimitAt })}</Notice>
        </div>
      )}
      {!!rows.skippedFolders?.length && (
        <div className="mb-3">
          <Notice tone="warn">{t('mod.deepFolder', { path: rows.skippedFolders[0] })}</Notice>
        </div>
      )}
      {inv.rows?.reconciled && !inv.error && (
        <div className="mb-3">
          <Notice tone="warn">{t('nightReconciled')}</Notice>
        </div>
      )}
      {inv.error && (
        <div className="mb-3">
          <Notice
            tone="danger"
            action={
              <Button small onClick={inv.dirty ? () => void inv.flush() : inv.refresh}>
                {t('retry')}
              </Button>
            }
          >
            {inv.error}
          </Notice>
        </div>
      )}
      {linked ? (
        <PackContentsView
          key={scope + (inspection.selection?.packPath || rows.packPath)}
          engine={inspection.selection}
          path={inspection.selection?.packPath || rows.packPath || ''}
          checking={inspection.checking}
          locked={locked || launching}
          onUnlink={() => void changeEngine({ op: 'unbind' })}
        />
      ) : (
        <>
          <ResourceBrowser
            key={scope}
            request={request}
            locked={locked}
            {...props}
            source={source}
            initial={resources.initial}
            catalog={resources.catalog}
            queue={queue}
            onInstall={setup.installed}
          />
          <div className="inventory-split" data-panel={open && !narrow} hidden={source !== 'local'}>
            <section className="ui-fill ui-panel">
              <div className="ui-row manager-toolbar">
                <SearchBox
                  query={query}
                  shortcut="Control+F"
                  placeholder={t('mod.find')}
                  onChange={(value) => {
                    setInstallation(undefined)
                    setQuery(value)
                    setPageIndex(0)
                  }}
                />
                <Select
                  label={t('mod.filter')}
                  value={filter}
                  onChange={(value) => {
                    setFilter(value)
                    setPageIndex(0)
                  }}
                  className="mod-filter"
                  items={[
                    'all',
                    'enabled',
                    'activePackages',
                    'activeNatives',
                    'disabled',
                    'missing',
                    'external',
                    'conflictOnly',
                    'updates',
                  ].map((value) => ({
                    value,
                    label:
                      value === 'updates'
                        ? t('lib.changed') + ' ' + updateCount
                        : t(value === 'conflictOnly' ? 'mod.conflictOnly' : value),
                  }))}
                />
                <div className="mode-switch">
                  <IconButton
                    className="mode-tree"
                    label={t('mod.folder')}
                    icon={FolderTree}
                    aria-pressed={view.folders}
                    onClick={() => {
                      if (!view.folders) changeView({ ...view, folders: true })
                    }}
                  />
                  <IconButton
                    className="mode-order"
                    label={t('mod.sequence')}
                    icon={ListOrdered}
                    aria-pressed={!view.folders}
                    onClick={() => {
                      if (view.folders) changeView({ ...view, folders: false })
                    }}
                  />
                </div>
                <IconButton
                  className="mod-view"
                  icon={ListFilter}
                  label={t('mod.view')}
                  aria-pressed={page.pages > 1}
                  onClick={() => setViewOpen(true)}
                />
                <IconButton
                  className="mod-pane-trigger"
                  label={t('mod.togglePane')}
                  aria-expanded={open}
                  icon={open ? PanelRightClose : PanelRightOpen}
                  onClick={() => {
                    if (!open && !selected) setTab('toml')
                    setOpen(!open)
                  }}
                />
              </div>
              {items.length > 0 && (
                <div className="mod-rank-hint">
                  {view.folders ? <FolderTree size={13} /> : <ArrowDownUp size={13} />}
                  {filtered ? t('mod.locked') : view.folders ? t('mod.treeHint') : t('mod.orderHint')}
                </div>
              )}
              <div
                ref={scroll}
                className="ui-scroll inventory-list"
                data-tree={view.folders}
                onScroll={(event) => {
                  if (session.current && active && source === 'local')
                    session.current.scrollTop = event.currentTarget.scrollTop
                }}
              >
                {view.folders ? (
                  page.groups.map(renderFolder)
                ) : (
                  <>
                    {renderGroup('packages')}
                    {renderGroup('natives')}
                  </>
                )}
                {otherFolders.length > 0 && page.page === page.pages - 1 && (
                  <div className="unlisted-folders">
                    <small>{t('mod.otherFolders')}</small>
                    {otherFolders.map((item) => (
                      <details key={item.name} open={installation === item.name}>
                        <summary>{item.name}</summary>
                        {installationActions(item.name)}
                      </details>
                    ))}
                  </div>
                )}
                {!visible.length && !otherFolders.length && (
                  <EmptyState
                    icon={Boxes}
                    title={items.length ? t('common:library.match') : t('lib.drop')}
                    detail={!items.length && t('lib.dropTip')}
                  >
                    {!items.length && (
                      <div className="ui-actions">
                        <Button variant="primary" icon={FilePlus} onClick={openInstall} disabled={editLocked}>
                          {t('mod.install')}
                        </Button>
                        <Button
                          className="empty-install"
                          icon={PackagePlus}
                          onClick={() => void setup.chooseFolder()}
                          disabled={editLocked}
                        >
                          {t('lib.installFolder')}
                        </Button>
                      </div>
                    )}
                    {filter === 'updates' && resources.catalog.some((item) => item.nexus) && (
                      <Button small disabled={locked} icon={CloudDownload} onClick={() => void resources.check()}>
                        {t('lib.check')}
                      </Button>
                    )}
                    {filtered && (
                      <Button
                        small
                        onClick={() => {
                          setInstallation(undefined)
                          setQuery('')
                          setFilter('all')
                          setPageIndex(0)
                        }}
                      >
                        {t('mod.resetFilter')}
                      </Button>
                    )}
                  </EmptyState>
                )}
              </div>
              {page.pages > 1 && <ModPager page={page.page} pages={page.pages} count={page.count} go={setPageIndex} />}
            </section>
            {open && (
              <ModPane narrow={narrow} close={() => setOpen(false)}>
                <div className="manager-toolbar">
                  <Segments
                    tabs
                    label={t('mod.details')}
                    value={activeTab}
                    onChange={(value: Tab) => {
                      setConflictSource('')
                      setTab(value)
                    }}
                    items={[
                      { label: t('mod.details'), value: 'details', disabled: !selected },
                      {
                        label:
                          t('mod.conflicts') +
                          (!inv.dirty && inv.conflicts?.totalConflicts
                            ? ' ' + (inv.conflicts.totalConflicts > 99 ? '99+' : inv.conflicts.totalConflicts)
                            : ''),
                        value: 'conflicts',
                      },
                      { label: 'TOML', value: 'toml' },
                    ]}
                  />
                </div>
                <div
                  className="ui-scroll ui-section inspector-body"
                  ref={inspector}
                  onScroll={(event) => {
                    if (session.current && active && source === 'local')
                      session.current.inspectorTop = event.currentTarget.scrollTop
                  }}
                  key={activeTab + ':' + (activeTab === 'details' ? selectedKey : '')}
                >
                  {activeTab === 'details' &&
                    (selected ? (
                      <Details
                        key={itemKey(selected)}
                        row={selected}
                        alias={aliasFor(selected)}
                        rename={() => renameAlias(selected)}
                        modsPath={rows.modsPath}
                        list={selectedGroup}
                        filtered={readOrder || editLocked}
                        summary={summary(selected)}
                        change={(patch) => {
                          if (!editLocked) update(selected, patch)
                        }}
                        disabled={editLocked}
                        remove={
                          selected.isExternal || (nativeDesktop && canDetach(selected, selectedGroup))
                            ? () => remove(selected)
                            : undefined
                        }
                        installation={folder && installationActions(folder, selected.missing)}
                        move={(delta) => reorder(selected, selectedGroup.indexOf(selected) + delta)}
                        coop={
                          gameId === 'nightreign' && /^SeamlessCoop[\\/]nrsc\.dll$/i.test(itemPath(selected))
                            ? loadScaling
                            : undefined
                        }
                        nighter={
                          gameId === 'nightreign' && itemName(selected).toLowerCase() === 'nighter.dll'
                            ? () => onNavigate?.('quicklaunch')
                            : undefined
                        }
                      />
                    ) : (
                      <EmptyState title={t('mod.blank')} icon={Box} />
                    ))}
                  {activeTab !== 'details' && inv.dirty && <Notice tone="warn">{inv.error || t('mod.pending')}</Notice>}
                  {activeTab === 'conflicts' && !inv.dirty && (
                    <Conflicts
                      key={scoped?.modPath}
                      scan={inv.conflicts}
                      waiting={inv.scanning}
                      error={inv.scanError}
                      scoped={scoped}
                      clearScope={() => setConflictSource('')}
                      locked={editLocked || inv.saving}
                      prioritize={
                        !nativeDesktop
                          ? undefined
                          : (file, provider) =>
                              void run(async () => {
                                if (!(await inv.flush())) return
                                const revision = inv.currentRevision()
                                if (!revision) return
                                const name = provider.modName
                                if (
                                  !(await ui.ask({
                                    title: t('mod.prioritize') + ' · ' + name,
                                    detail: file.relativePath + '\n' + t('mod.priorityQuestion', { name }),
                                    confirm: t('mod.prioritize'),
                                  }))
                                )
                                  return
                                const changed = await manager<{ rules: boolean }>(gameId, 'inventory-prioritize', {
                                  revision,
                                  profileId: rows.catalog.activeId,
                                  file: file.relativePath,
                                  winner: file.winningModPath,
                                  source: provider.modPath,
                                })
                                await inv.reload()
                                ui.toast(t(changed.rules ? 'mod.priorityRule' : 'mod.priorityDone', { name }))
                              })
                      }
                    />
                  )}
                  {activeTab === 'toml' && !inv.dirty && <pre className="code-view">{inv.preview || t('empty')}</pre>}
                </div>
              </ModPane>
            )}
          </div>
        </>
      )}
      <LaunchDock
        {...props}
        gamePath={gamePath}
        apply={apply}
        launchState={launchState}
        intent={intent}
        visible={active && !inv.reading}
        rows={rows}
        inspection={inspection}
        locked={locked}
        dirty={inv.dirty}
        saving={inv.saving}
        flush={inv.flush}
        run={run}
        install={openInstall}
        order={showOrder}
        options={options}
        setOptions={setOptions}
        onEngine={changeEngine}
        onFork={(save, patch) => void beginProfile(false, save, patch)}
      />
      {fork && fork.id === rows.catalog.activeId && (!linked || fork.blank) && (
        <ForkDialog
          gameId={gameId}
          rows={rows}
          initial={fork}
          locked={locked || launching}
          close={() => setFork(undefined)}
          submit={(options) =>
            void run(async () => {
              const result = await invoke<{ id: string; savefile?: string; modsPath?: string }>(
                gameId,
                fork.blank ? 'game:profiles-create' : 'game:profiles-copy',
                fork.id,
                {
                  ...options,
                  revision: fork.revision,
                },
              )
              const persisted = fork.blank || copyGroupSelections(space, fork.id, result.id)
              setFork(undefined)
              resetSelection()
              await inv.reload()
              ui.toast(result.savefile ? t('fork.activatedSave', { name: result.savefile }) : t('fork.activated'))
              if (!persisted) ui.toast(t('mod.localOnly'), 'warn')
            })
          }
        />
      )}
      {history && (
        <VersionDialog
          {...props}
          history={history}
          onClose={() => setHistory(undefined)}
          onChanged={() => {
            setup.setReceipt(undefined)
            void inv.reload()
          }}
        />
      )}
      {coop && <ScalingModal values={coop} save={saveScaling} cancel={() => setCoop(null)} busy={busy} />}
    </div>
  )
}
