import * as Dialog from '@radix-ui/react-dialog'
import * as Drop from '@radix-ui/react-dropdown-menu'
import { Check, ChevronDown, Menu, Minus, Square, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { GameId, GameRegistryData } from '../../../../shared/games'
import {
  navigationMode,
  navigationPosition,
  tabLimit,
  type NavigationMode,
  type NavigationPosition,
} from '../../utils/workspaceNavigation'
import GameSwitcher from '../GameSwitcher'
import LanguageSelector from '../LanguageSelector'
import { IconButton, useUI } from '../UI'
import type { Destination, DestinationGroup } from './destinations'
import QuickJump from './QuickJump'

interface NavigationProps {
  groups: DestinationGroup[]
  tab: string
  onPick: (entry: Destination) => void
}
interface SidebarGamePicker {
  games: GameRegistryData | null
  onChange: (id: GameId) => void
  managing: boolean
}
interface Props extends NavigationProps {
  version: string
  games: GameRegistryData | null
  onChange: (id: GameId) => void
  onClose: () => void
  mode: NavigationMode
}

const positionKey = 'nmodm.navigation.position'

function onWindowResize(notify: () => void) {
  window.addEventListener('resize', notify)
  return () => window.removeEventListener('resize', notify)
}

export function useNavigationPosition() {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const [position, setPosition] = useState<NavigationPosition>(() => {
    try {
      return navigationPosition(localStorage.getItem(positionKey))
    } catch {
      return 'top'
    }
  })
  // Re-render the workspace only when the visible navigation actually changes.
  const mode = useSyncExternalStore(onWindowResize, () => navigationMode(position, window.innerWidth))
  const limit = useSyncExternalStore(onWindowResize, () => (position === 'top' ? tabLimit(window.innerWidth) : 0))
  const change = (next: NavigationPosition) => {
    if (next === position) return
    setPosition(next)
    try {
      localStorage.setItem(positionKey, next)
    } catch {
      ui.toast(t('nav.temporary'), 'warn')
    }
  }
  return { position, mode, change, limit }
}

function Count({ value }: { value?: number }) {
  return value ? <small className="nav-count">{value > 99 ? '99+' : value}</small> : null
}

function moveFocus(event: KeyboardEvent<HTMLElement>, vertical: boolean, selector = 'button:enabled') {
  if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return
  const dir = vertical ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight']
  if (![...dir, 'Home', 'End'].includes(event.key) || !event.currentTarget.contains(event.target as Node)) return
  const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(selector))
  const index = nodes.indexOf(event.target as HTMLButtonElement)
  if (index < 0) return
  event.preventDefault()
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? nodes.length - 1
        : (index + (event.key === dir[0] ? -1 : 1) + nodes.length) % nodes.length
  nodes[next].focus()
}

function destinations(groups: DestinationGroup[]) {
  // Game management lives in the switcher. Settings stays reachable outside the scrolling list.
  return groups.flatMap((group) => group.items)
}

export function WorkspaceSidebar({
  groups,
  tab,
  onPick,
  gamePicker,
}: NavigationProps & { gamePicker?: SidebarGamePicker }) {
  const { t } = useTranslation('desk')
  const rail = useRef<HTMLElement>(null)
  const items = destinations(groups)
  const settings = items.find((item) => item.id === 'settings')!
  const manage = items.find((item) => item.id === 'games')!
  useLayoutEffect(() => {
    rail.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' })
  }, [tab])
  const link = (entry: Destination) => {
    const Icon = entry.icon
    return (
      <button
        type="button"
        className="desk-link"
        data-page={entry.id}
        key={entry.id}
        aria-current={tab === entry.id ? 'page' : undefined}
        onClick={() => onPick(entry)}
        title={entry.name}
      >
        <Icon size={17} />
        <span>{entry.name}</span>
        <Count value={entry.count} />
      </button>
    )
  }
  return (
    <nav
      ref={rail}
      className="workspace-side"
      aria-label={t('sidebar:navigation')}
      onKeyDown={(e) => moveFocus(e, true, 'button.desk-link:enabled')}
    >
      {gamePicker && (
        <div className="side-game">
          <GameSwitcher
            games={gamePicker.games}
            onChange={gamePicker.onChange}
            manage={manage}
            managing={gamePicker.managing}
            onPick={onPick}
          />
        </div>
      )}
      <div className="side-pages ui-scroll">
        {groups.map((group) => {
          const entries = group.items.filter((entry) => entry.id !== 'settings' && entry.id !== 'games')
          return (
            entries.length > 0 && (
              <div role="group" className="side-group" key={group.title} aria-label={group.title}>
                <div className="tools-label">{group.title}</div>
                {entries.map(link)}
              </div>
            )
          )
        })}
      </div>
      <div className="side-settings">{link(settings)}</div>
    </nav>
  )
}

function NavigationDrawer({ groups, tab, onPick }: NavigationProps) {
  const { t } = useTranslation('desk')
  const [open, setOpen] = useState(false)
  const active = destinations(groups).find((item) => item.id === tab)
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger className="desk-menu-trigger titlebar-no-drag" aria-label={t('sidebar:navigation')}>
        <Menu size={17} />
        <span>{active?.name}</span>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay
          className="ui-shade side-shade"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setOpen(false)
          }}
        />
        <Dialog.Content
          className="side-drawer"
          aria-describedby={undefined}
          onPointerDownOutside={() => setOpen(false)}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            const node = event.target as HTMLElement
            const current = node.querySelector<HTMLElement>('[aria-current="page"]')
            ;(current || node.querySelector<HTMLElement>('.desk-link'))?.focus()
          }}
        >
          <div className="side-drawer-head">
            <Dialog.Title>{t('sidebar:navigation')}</Dialog.Title>
            <Dialog.Close asChild>
              <IconButton icon={X} label={t('close')} />
            </Dialog.Close>
          </div>
          <WorkspaceSidebar
            groups={groups}
            tab={tab}
            onPick={(entry) => {
              setOpen(false)
              onPick(entry)
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function TopNavigation({ groups, tab, onPick, limit }: NavigationProps & { limit: number }) {
  const { t, i18n } = useTranslation('desk')
  const row = useRef<HTMLElement>(null)
  const tabs = groups[0].items.slice(0, limit)
  const inMenu = !tabs.some((i) => i.id === tab) && tab !== 'settings' && tab !== 'games'
  const active = destinations(groups).find((i) => i.id === tab)
  const secondary = groups
    .map((group, index) => ({
      ...group,
      items: group.items.filter((entry, n) => (index > 0 || n >= limit) && !['settings', 'games'].includes(entry.id)),
    }))
    .filter((g) => g.items.length)
  const menuLabel =
    secondary.length === 1 && secondary[0].title !== groups[0].title ? secondary[0].title : t('nav.more')
  const toolsLabel = inMenu && active ? active.name : menuLabel
  useLayoutEffect(() => {
    const bar = row.current
    if (!bar) return
    const current = bar.querySelector<HTMLElement>('[aria-current="page"],[data-parent="true"]')
    const underline = bar.querySelector<HTMLElement>('.workspace-cursor')!
    if (!current) {
      underline.hidden = true
      return
    }
    const measure = () => {
      underline.hidden = false
      underline.style.width = current.offsetWidth + 'px'
      underline.style.transform = 'translateX(' + current.offsetLeft + 'px)'
    }
    measure()
    const observe = new ResizeObserver(measure)
    // Responsive padding and gaps move the active tab even when its text
    // doesn't resize. Measure the border boxes, including the row itself.
    observe.observe(bar, { box: 'border-box' })
    for (const child of Array.from(bar.children)) {
      if (child !== underline) observe.observe(child, { box: 'border-box' })
    }
    return () => observe.disconnect()
  }, [tab, limit, i18n.language, toolsLabel])

  return (
    <nav
      ref={row}
      onKeyDown={(event) => moveFocus(event, false)}
      className="workspace-tabs titlebar-no-drag"
      aria-label={t('sidebar:navigation')}
    >
      {tabs.map((entry) => (
        <button
          key={entry.id}
          type="button"
          data-page={entry.id}
          className="desk-link"
          aria-current={entry.id === tab ? 'page' : undefined}
          aria-label={entry.name}
          onClick={() => onPick(entry)}
        >
          {entry.name}
          <Count value={entry.count} />
        </button>
      ))}
      {secondary.length > 0 && (
        <Drop.Root>
          <Drop.Trigger
            className="desk-tools"
            data-parent={inMenu}
            aria-label={menuLabel}
            title={inMenu ? active?.name : menuLabel}
          >
            <span>{toolsLabel}</span>
            <ChevronDown size={15} />
          </Drop.Trigger>
          <Drop.Portal>
            <Drop.Content className="ui-popup tools-popup" align="end" sideOffset={7} collisionPadding={10} loop>
              {secondary.map(({ title, items }) => (
                <Drop.Group key={title}>
                  <Drop.Label className="tools-label">{title}</Drop.Label>
                  {items.map((entry) => {
                    const Icon = entry.icon
                    return (
                      <Drop.Item
                        className="desk-link ui-option"
                        key={entry.id}
                        data-page={entry.id}
                        aria-current={entry.id === tab ? 'page' : undefined}
                        onSelect={() => onPick(entry)}
                      >
                        <Icon size={16} />
                        <span>{entry.name}</span>
                        <Count value={entry.count} />
                        {entry.id === tab && <Check className="ml-auto" size={15} />}
                      </Drop.Item>
                    )
                  })}
                </Drop.Group>
              ))}
            </Drop.Content>
          </Drop.Portal>
        </Drop.Root>
      )}
      <span className="workspace-cursor" aria-hidden />
    </nav>
  )
}

export const visibleGroups = (groups: DestinationGroup[]) =>
  groups
    .map((group) => ({ ...group, items: group.items.filter((entry) => !entry.jumpOnly) }))
    .filter((group) => group.items.length)

export default function WorkspaceBar({
  groups: searchGroups,
  tab,
  version,
  games,
  onChange,
  onPick,
  onClose,
  mode,
  limit,
}: Props & { limit: number }) {
  const { t } = useTranslation('desk')
  const groups = visibleGroups(searchGroups)
  const items = destinations(groups)
  const settings = items.find((item) => item.id === 'settings')!
  const manage = items.find((item) => item.id === 'games')!
  const top = mode === 'top'
  return (
    <header className="desk-titlebar titlebar-drag">
      <div className="desk-brand" title={'Nmodm ' + version}>
        <strong>Nmodm</strong>
        <span className="desk-version" aria-label={version}>
          {version.match(/\d+\.\d+/)?.[0]}
        </span>
      </div>
      {mode !== 'left' && (
        <GameSwitcher games={games} onChange={onChange} manage={manage} managing={tab === 'games'} onPick={onPick} />
      )}
      {top && <TopNavigation tab={tab} groups={groups} onPick={onPick} limit={limit} />}
      {mode === 'drawer' && <NavigationDrawer tab={tab} groups={groups} onPick={onPick} />}
      <div className="desk-system titlebar-no-drag">
        <QuickJump groups={searchGroups} games={games} onPick={onPick} />
        {top && (
          <IconButton
            data-page="settings"
            className="desk-link desk-settings"
            label={settings.name}
            aria-current={tab === 'settings' ? 'page' : undefined}
            icon={settings.icon}
            onClick={() => onPick(settings)}
          />
        )}
        <LanguageSelector />
        <IconButton label={t('minimize')} icon={Minus} onClick={() => window.electronAPI.minimize()} />
        <IconButton label={t('maximize')} icon={Square} onClick={() => window.electronAPI.maximize()} />
        <IconButton label={t('close')} icon={X} onClick={onClose} />
      </div>
    </header>
  )
}
