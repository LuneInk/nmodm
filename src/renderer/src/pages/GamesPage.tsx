import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowDown,
  ArrowUp,
  Check,
  FolderOpen,
  GripVertical,
  MonitorCog,
  Plus,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react'
import {
  GAME_DEFINITIONS,
  allGameIds,
  gameDefinition,
  type BuiltinGameId,
  type GameId,
  type GameRegistryData,
} from '../../../shared/games'
import { GameMark, gameName } from '../components/GameSwitcher'
import { Badge, Button, Heading, IconButton, Menu, Modal, Notice, Select, Toggle, useUI } from '../components/UI'
import { invoke, library, useLeaveGuard, useOperation } from '../hooks/useManager'
import { nativeDesktop } from '../platform'
import { pickedGamePath } from '../nativeResponses'
import { gameAliases, needsCliRepair } from '../gameCli'

interface Props {
  games: GameRegistryData
  busy: boolean
  setBusy: (value: boolean) => void
  apply: (value: GameRegistryData) => void
  select: (id: GameId) => void
}
const initial = (baseGame: BuiltinGameId) => {
  const { executable, cliId, nexus } = gameDefinition(baseGame)
  return { baseGame, name: '', executable, cliId, nexus, profileFile: 'default.me3', modsDir: 'Mods' }
}
type Custom = ReturnType<typeof initial>
function GameForm({ busy, add, onClose }: { busy: boolean; add: (value: Custom) => void; onClose: () => void }) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const [draft, setDraft] = useState(() => initial('elden-ring'))
  const dirty = !!draft.name || JSON.stringify(draft) !== JSON.stringify(initial(draft.baseGame))
  useLeaveGuard(dirty)
  const close = async () => {
    if (
      !busy &&
      (!dirty || (await ui.ask({ title: t('leave'), detail: t('dirty'), danger: true, confirm: t('discard') })))
    )
      onClose()
  }
  const field = (key: Exclude<keyof Custom, 'baseGame'>, label: string, maxLength = 95) => (
    <label className="ui-field">
      <span>{t('game.' + label)}</span>
      <input
        required
        disabled={busy}
        maxLength={maxLength}
        spellCheck={false}
        className="ui-input"
        value={draft[key]}
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
      />
    </label>
  )
  return (
    <Modal
      open
      title={t('game.add')}
      description={t('game.hint')}
      onClose={close}
      locked={busy}
      footer={
        <>
          <Button disabled={busy} onClick={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" loading={busy} type="submit" form="custom-game" disabled={!draft.name.trim()}>
            {t('game.add')}
          </Button>
        </>
      }
    >
      <form
        id="custom-game"
        className="ui-stack"
        onSubmit={(e) => {
          e.preventDefault()
          add({ ...draft, nexus: draft.nexus.toLowerCase() })
        }}
      >
        {field('name', 'name', 72)}
        <div className="ui-field">
          <span>{t('game.base')}</span>
          <Select
            label={t('game.base')}
            value={draft.baseGame}
            onChange={(id) =>
              setDraft({
                ...draft,
                ...initial(id),
                name: draft.name,
                profileFile: draft.profileFile,
                modsDir: draft.modsDir,
              })
            }
            items={GAME_DEFINITIONS.map((g) => ({
              value: g.id,
              label: gameName(g.id),
              prefix: <GameMark id={g.id} />,
            }))}
          />
        </div>
        {field('executable', 'exe')}
        <div className="form-pair">
          {nativeDesktop ? (
            <div className="ui-field">
              <span>{t('game.cli')}</span>
              <Select
                label={t('game.cli')}
                value={draft.cliId}
                disabled={busy}
                items={gameAliases[draft.baseGame].map((cli) => ({ value: cli, label: cli }))}
                onChange={(cliId) => setDraft({ ...draft, cliId })}
              />
            </div>
          ) : (
            field('cliId', 'cli', 64)
          )}
          {field('nexus', 'nexus', 64)}
        </div>
        <div className="form-pair">
          {field('profileFile', 'profile')}
          {field('modsDir', 'mods')}
        </div>
      </form>
    </Modal>
  )
}

export default function GamesPage({ games, busy, setBusy, apply, select }: Props) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const { run } = useOperation(setBusy)
  const [paths, setPaths] = useState<Partial<Record<GameId, string>>>({})
  const [creating, setCreating] = useState(false)
  const [edit, setEdit] = useState<{ id: GameId; path: string } | null>(null)
  const [target, setTarget] = useState<GameId | null>(null)
  const drag = useRef<GameId | null>(null)
  const active = games.activeGameId
  const [modes, setModes] = useState<Partial<Record<GameId, 'custom' | 'steam' | 'unknown'>>>({})
  useEffect(() => {
    let live = true
    invoke<typeof modes>(active, 'game:catalog', 'modes')
      .then((result) => {
        if (live) setModes(result || {})
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [games])
  const visible = games.visibleGames || allGameIds
  const list = [...visible, ...allGameIds.filter((id) => !visible.includes(id))]
  const change = (...args: unknown[]) =>
    run(async () => {
      const data = await invoke<GameRegistryData>(active, 'game:catalog', ...args)
      apply(data)
      setCreating(false)
      ui.toast(t('saved'))
    })
  const remove = async (id: GameId) => {
    if (
      await ui.ask({
        title: t('game.remove') + ' · ' + gameName(id),
        detail: t('game.removeHint'),
        danger: true,
        confirm: t('delete'),
      })
    )
      await change('remove', id)
  }
  const restore = async () => {
    if (await ui.ask({ title: t('game.restore'), detail: t('game.restoreInfo') })) await change('restore')
  }
  const arrange = (ids: GameId[]) => run(async () => apply(await invoke<GameRegistryData>(active, 'game:arrange', ids)))
  const move = (from: number, to: number) => {
    if (busy || from < 0 || from >= visible.length || from === to || to < 0 || to >= visible.length) return
    const next = [...visible]
    next.splice(to, 0, ...next.splice(from, 1))
    void arrange(next)
  }
  const discover = () =>
    run(async () => {
      const result = await library<Partial<Record<GameId, string>>>(active, 'discover')
      const count = Object.keys(result).length
      setPaths(result)
      ui.toast(count ? t('game.discover', { count }) : t('game.none'), 'info')
    })
  const save = (id: GameId, value: string | null) =>
    run(async () => {
      if (nativeDesktop && value && id === active && id !== 'nightreign' && modes[id] !== 'custom') {
        if (!(await ui.ask({ title: t('switchToExecutable'), detail: value, confirm: t('usePath') }))) return
        apply(await invoke<GameRegistryData>(id, 'game:set-mode', 'custom', value))
      } else {
        const result = await window.electronAPI.saveGameInstallation(id, value)
        if (!result.success || !result.data) throw Error(result.error || t('failed'))
        apply(result.data)
      }
      setEdit(null)
      ui.toast(t('saved'))
    })
  const clear = async (id: GameId) => {
    if (
      await ui.ask({
        title: t('game.clearPath') + ' · ' + gameName(id),
        detail: games.installations[id].executablePath || '',
        confirm: t('clear'),
      })
    )
      await save(id, null)
  }
  const browse = () =>
    run(async () => {
      if (!edit) return
      const value = pickedGamePath(await window.electronAPI.browseGameInstallation(edit.id))
      if (value) setEdit({ ...edit, path: value })
    })
  const edited = !!edit && edit.path !== (games.installations[edit.id].executablePath || '')
  useLeaveGuard(edited)
  const close = async () => {
    if (
      !busy &&
      (!edited || (await ui.ask({ title: t('leave'), detail: t('dirty'), danger: true, confirm: t('discard') })))
    )
      setEdit(null)
  }
  return (
    <div className="ui-fill games-page">
      <Heading title={t('games')}>
        <IconButton label={t('game.restore')} disabled={busy} icon={RotateCcw} onClick={restore} />
        <Button disabled={busy} icon={Search} onClick={discover}>
          {t('game.auto')}
        </Button>
        <Button disabled={busy} icon={Plus} variant="primary" onClick={() => setCreating(true)}>
          {t('game.add')}
        </Button>
      </Heading>
      <section className="ui-fill ui-panel games-list">
        <div className="ui-panel-bar">
          <span className="ui-muted">{t('game.drag')}</span>
          <Badge>
            {visible.length} / {allGameIds.length}
          </Badge>
        </div>
        <div className="ui-scroll">
          {list.map((id, index) => {
            const game = gameDefinition(id),
              saved = games.installations[id].executablePath,
              name = gameName(id)
            const shown = visible.includes(id),
              current = active === id
            const found = paths[id] && paths[id]?.toLowerCase() !== saved?.toLowerCase() ? paths[id] : null
            return (
              <div
                className="game-record"
                data-entry={id}
                data-visible={shown}
                data-current={current}
                key={id}
                data-drop={
                  target === id && drag.current
                    ? visible.indexOf(drag.current) < index
                      ? 'after'
                      : 'before'
                    : undefined
                }
                onDragOver={(e) => {
                  if (shown && drag.current && drag.current !== id) {
                    e.preventDefault()
                    setTarget(id)
                  } else setTarget(null)
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  if (drag.current && shown) move(visible.indexOf(drag.current), index)
                  drag.current = null
                  setTarget(null)
                }}
              >
                <button
                  type="button"
                  className="entry-grip"
                  disabled={busy || !shown}
                  draggable={shown && !busy}
                  aria-label={t('mod.move', { name })}
                  title={t('drag') + ' · ↑ ↓'}
                  onDragStart={(e) => {
                    drag.current = id
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData('text/plain', id)
                  }}
                  onDragEnd={() => {
                    drag.current = null
                    setTarget(null)
                  }}
                  onKeyDown={(e) => {
                    if (['ArrowUp', 'ArrowDown'].includes(e.key)) {
                      e.preventDefault()
                      move(index, index + (e.key === 'ArrowUp' ? -1 : 1))
                    }
                  }}
                >
                  <GripVertical size={17} />
                </button>
                <GameMark id={id} previewFor={active} />
                <div className="min-w-0 flex-1">
                  <div className="ui-row">
                    <strong className="truncate" title={name}>
                      {name}
                    </strong>
                    {current && <Badge tone="success">{t('current')}</Badge>}
                    {game.baseGame && <Badge>{t('game.custom')}</Badge>}
                  </div>
                  <p className="ui-muted truncate can-copy" title={saved || game.executable}>
                    {saved ||
                      game.executable +
                        ' · ' +
                        t(
                          id === 'nightreign' || modes[id] === 'custom'
                            ? 'pathMissing'
                            : modes[id] === 'steam'
                              ? 'home.locating'
                              : modes[id] === 'unknown'
                                ? 'game.modeUnknown'
                                : 'loading',
                        )}
                  </p>
                  {nativeDesktop && game.baseGame && needsCliRepair(game.baseGame, game.cliId) && (
                    <div className="ui-row mt-2">
                      <span className="ui-muted truncate" title={game.cliId}>
                        {t('game.cli')} · {game.cliId}
                      </span>
                      <Button small disabled={busy} onClick={() => void change('repair-cli', id)}>
                        {t('game.repairCli', { id: game.baseGame })}
                      </Button>
                    </div>
                  )}
                  {found && (
                    <div className="ui-row mt-2">
                      <span className="ui-muted can-copy truncate" title={found}>
                        {found}
                      </span>
                      <Button small icon={Check} disabled={busy} onClick={() => void save(id, found)}>
                        {t('game.save')}
                      </Button>
                    </div>
                  )}
                </div>
                <Button small icon={MonitorCog} disabled={busy || !shown || current} onClick={() => select(id)}>
                  {t('game.activate')}
                </Button>
                <IconButton
                  icon={FolderOpen}
                  disabled={busy}
                  label={t('game.path') + ' · ' + name}
                  onClick={() => setEdit({ id, path: saved || '' })}
                />
                <div title={current ? t('game.current') : t('game.show')} className="ui-row">
                  <Toggle
                    disabled={busy || current}
                    label={t('game.show') + ' · ' + name}
                    checked={shown}
                    onChange={(v) => void arrange(v ? [...visible, id] : visible.filter((value) => value !== id))}
                  />
                </div>
                <Menu
                  disabled={busy}
                  label={t('more') + ' · ' + name}
                  items={[
                    {
                      label: t('prior'),
                      icon: ArrowUp,
                      disabled: !shown || index === 0,
                      run: () => move(index, index - 1),
                    },
                    {
                      label: t('later'),
                      icon: ArrowDown,
                      disabled: !shown || index >= visible.length - 1,
                      run: () => move(index, index + 1),
                    },
                    {
                      label: t('game.clearPath'),
                      divider: true,
                      icon: RotateCcw,
                      disabled: !saved,
                      run: () => clear(id),
                    },
                    ...(game.baseGame
                      ? [
                          {
                            label: t('game.remove'),
                            divider: true,
                            icon: Trash2,
                            danger: true,
                            disabled: current,
                            run: () => remove(id),
                          },
                        ]
                      : []),
                  ]}
                />
              </div>
            )
          })}
        </div>
        <footer className="ui-footer">
          <p className="ui-muted">{t('game.track')}</p>
        </footer>
      </section>
      {creating && (
        <GameForm busy={busy} add={(draft) => void change('add', draft)} onClose={() => setCreating(false)} />
      )}
      {edit && (
        <Modal
          title={gameName(edit.id)}
          open
          locked={busy}
          onClose={close}
          footer={
            <>
              <Button disabled={busy} onClick={close}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                loading={busy}
                disabled={!edited || !edit.path.trim()}
                type="submit"
                form="save-game-path"
              >
                {t('save')}
              </Button>
            </>
          }
        >
          <form
            id="save-game-path"
            className="ui-stack"
            onSubmit={(e) => {
              e.preventDefault()
              void save(edit.id, edit.path.trim())
            }}
          >
            <label className="ui-field">
              <span>
                {t('game.path')} · {gameDefinition(edit.id).executable}
              </span>
              <input
                className="ui-input"
                required
                placeholder={gameDefinition(edit.id).executable}
                value={edit.path}
                onChange={(e) => setEdit({ ...edit, path: e.target.value })}
                disabled={busy}
              />
            </label>
            <Button disabled={busy} icon={FolderOpen} onClick={browse}>
              {t('browse')}
            </Button>
            <Notice>{t('game.pathHint')}</Notice>
          </form>
        </Modal>
      )}
    </div>
  )
}
