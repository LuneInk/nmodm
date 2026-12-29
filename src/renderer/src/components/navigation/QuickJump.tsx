import * as Dialog from '@radix-ui/react-dialog'
import { ArrowDown, ArrowUp, CornerDownLeft, Gamepad2, Search, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { allGameIds, gameDefinition, type GameRegistryData } from '../../../../shared/games'
import { gameAliases, matchDestinations, shortGameName } from '../../utils/workspaceNavigation'
import { gameName } from '../GameSwitcher'
import type { Destination, DestinationGroup } from './destinations'

interface Props {
  groups: DestinationGroup[]
  games: GameRegistryData | null
  onPick: (entry: Destination) => void
}
export default function QuickJump({ groups, games, onPick }: Props) {
  const { t } = useTranslation('desk')
  const [open, setOpen] = useState(false)
  const [term, setTerm] = useState('')
  const [cursor, setCursor] = useState(0)
  const list = useId()
  const input = useRef<HTMLInputElement>(null)
  const prior = useRef<HTMLElement | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const scrollIntoView = useRef(false)

  const change = (value: boolean) => {
    if (value) {
      scrollIntoView.current = true
      setCursor(0)
      setTerm('')
      prior.current = document.activeElement as HTMLElement | null
    }
    setOpen(value)
  }
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        !event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        event.metaKey ||
        event.isComposing ||
        event.key.toLowerCase() !== 'k'
      )
        return
      if (!open && document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]')) return
      event.preventDefault()
      if (!event.repeat) change(!open)
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [open])

  const sections: DestinationGroup[] = open ? [...groups] : []
  if (open && games)
    sections.push({
      title: t('nav.jumpGames'),
      items: (games.visibleGames || allGameIds).map((game) => {
        const name = gameName(game)
        return {
          id: game,
          name,
          icon: Gamepad2,
          game,
          shortcut: shortGameName(game, name),
          aliases: gameAliases(
            game,
            gameDefinition(game).name,
            t('common:games.' + game, { lng: 'zh_CN', defaultValue: name }),
          ),
        }
      }),
    })
  const results = matchDestinations(
    sections.flatMap((group) => group.items),
    term,
  )
  const index = Math.min(cursor, results.length - 1)
  const selected = results[index]
  useLayoutEffect(() => {
    if (!open || !selected || !scrollIntoView.current) return
    scrollIntoView.current = false
    document.getElementById(list + '-' + selected.id)?.scrollIntoView({ block: 'nearest' })
  }, [open, list, selected?.id, term])

  const pick = (entry: Destination) => {
    change(false)
    onPick(entry)
  }
  return (
    <Dialog.Root open={open} onOpenChange={change}>
      <Dialog.Trigger asChild>
        <button
          className="quick-jump-trigger titlebar-no-drag"
          aria-keyshortcuts="Control+K"
          aria-label={t('nav.find')}
          title={t('nav.find') + ' · Ctrl+K'}
          type="button"
          ref={trigger}
        >
          <Search size={18} />
          <kbd>Ctrl K</kbd>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay
          className="ui-shade jump-shade"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) change(false)
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) change(false)
          }}
        />
        <Dialog.Content
          className="jump-dialog"
          aria-describedby={undefined}
          onPointerDownOutside={() => change(false)}
          onInteractOutside={() => change(false)}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            input.current?.focus()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (document.querySelector('[role="alertdialog"],.ui-modal[data-state="open"]')) return
            const back = prior.current
            ;(back?.isConnected && back !== document.body ? back : trigger.current)?.focus({ preventScroll: true })
          }}
        >
          <Dialog.Title className="sr-only">{t('nav.find')}</Dialog.Title>
          <div className="jump-field">
            <Search size={20} />
            <input
              ref={input}
              aria-label={t('nav.find')}
              value={term}
              onChange={(event) => {
                scrollIntoView.current = true
                setTerm(event.target.value)
                setCursor(0)
              }}
              placeholder={t('nav.find')}
              autoComplete="off"
              spellCheck={false}
              role="combobox"
              aria-expanded={true}
              aria-controls={list}
              aria-autocomplete="list"
              aria-activedescendant={selected ? list + '-' + selected.id : undefined}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || !results.length) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  scrollIntoView.current = true
                  setCursor((index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length)
                } else if (event.key === 'Enter' && selected) {
                  event.preventDefault()
                  pick(selected)
                }
              }}
            />
            <Dialog.Close type="button" className="jump-close" aria-label={t('close')} title={t('close') + ' · Esc'}>
              <X size={16} />
            </Dialog.Close>
          </div>
          <div className="jump-results ui-scroll" id={list} role="listbox" aria-label={t('nav.found')}>
            {sections.map((group) => {
              const entries = group.items.filter((entry) => results.includes(entry))
              if (!entries.length) return null
              return (
                <div key={group.title} role="group" aria-label={group.title}>
                  <h3>{group.title}</h3>
                  {entries.map((entry) => {
                    const Icon = entry.icon
                    return (
                      <div
                        role="option"
                        key={entry.id}
                        data-result={entry.id}
                        id={list + '-' + entry.id}
                        aria-selected={entry === selected}
                        onPointerMove={(e) => {
                          if (e.pointerType === 'mouse' && (e.movementX || e.movementY)) {
                            scrollIntoView.current = false
                            setCursor(results.indexOf(entry))
                          }
                        }}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pick(entry)}
                      >
                        <Icon size={18} />
                        <span>{entry.name}</span>
                        {entry.shortcut && <small>{entry.shortcut}</small>}
                        {entry === selected && <CornerDownLeft size={16} />}
                      </div>
                    )
                  })}
                </div>
              )
            })}
            {!results.length && <p role="status">{t('nav.noResult')}</p>}
          </div>
          <footer>
            <span>
              <kbd>
                <ArrowUp />
              </kbd>
              <kbd>
                <ArrowDown />
              </kbd>{' '}
              {t('nav.select')}
            </span>
            <span>
              <kbd>Enter</kbd> {t('open')}
            </span>
            <span>
              <kbd>Esc</kbd> {t('close')}
            </span>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
