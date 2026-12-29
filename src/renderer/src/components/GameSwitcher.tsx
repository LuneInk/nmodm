import { useTranslation } from 'react-i18next'
import * as Drop from '@radix-ui/react-dropdown-menu'
import { Check, ChevronDown, CircleDot, Flame, Hexagon, MoonStar, Swords, type LucideIcon } from 'lucide-react'
import {
  allGameIds,
  gameDefinition,
  type BuiltinGameId,
  type GameId,
  type GameRegistryData,
} from '../../../shared/games'
import { CoverThumbnail } from './GameCover'
import { shortGameName } from '../utils/workspaceNavigation'
import type { Destination } from './navigation/destinations'
import i18n from '../i18n'

const marks: Record<BuiltinGameId, LucideIcon> = {
  nightreign: MoonStar,
  'elden-ring': CircleDot,
  sekiro: Swords,
  ds3: Flame,
  armoredcore6: Hexagon,
}
export const gameBase = (id: GameId) => gameDefinition(id).baseGame || (id as BuiltinGameId)
export function gameName(id: GameId) {
  const game = gameDefinition(id)
  return game.baseGame ? game.name : i18n.t('common:games.' + id, { defaultValue: game.name })
}
export function GameMark({ id, configured, previewFor }: { id: GameId; configured?: boolean; previewFor?: GameId }) {
  const base = gameBase(id),
    Mark = marks[base]
  return (
    <span aria-hidden className="desk-game-mark" data-game={base}>
      <Mark size={18} />
      {previewFor && <CoverThumbnail id={id} active={previewFor} />}
      {configured !== undefined && <i data-configured={configured} />}
    </span>
  )
}

export default function GameSwitcher({
  games,
  manage,
  managing,
  onChange,
  onPick,
}: {
  games: GameRegistryData | null
  manage: Destination
  managing: boolean
  onChange: (id: GameId) => void
  onPick: (entry: Destination) => void
}) {
  const { t } = useTranslation('desk')
  const active = games?.activeGameId
  const visible = games?.visibleGames ?? allGameIds
  const name = active ? gameName(active) : t('nav.jumpGames')
  const ManageIcon = manage.icon
  return (
    <Drop.Root>
      <Drop.Trigger
        type="button"
        className="game-picker titlebar-no-drag"
        data-game-id={active}
        data-managing={managing || undefined}
        aria-label={t('nav.jumpGames') + ' · ' + name}
        title={name}
        disabled={!active}
      >
        {active && <GameMark key={active} id={active} previewFor={active} />}
        <span className="game-picker-name">{active === 'nightreign' ? t('shortNight') : name}</span>
        <span className="game-picker-code">{active && shortGameName(active, name)}</span>
        <ChevronDown size={15} />
      </Drop.Trigger>
      <Drop.Portal>
        <Drop.Content
          className="ui-popup game-popup"
          align="start"
          sideOffset={7}
          collisionPadding={8}
          loop
          aria-label={t('nav.jumpGames')}
        >
          <Drop.Label className="tools-label">{t('nav.jumpGames')}</Drop.Label>
          <Drop.RadioGroup
            className="game-choices ui-scroll"
            value={active}
            onValueChange={(id) => {
              const next = visible.find((game) => game === id)
              if (next && next !== active) onChange(next)
            }}
          >
            {games &&
              visible.map((id) => {
                const title = gameName(id)
                return (
                  <Drop.RadioItem
                    key={id}
                    className="ui-option game-choice"
                    value={id}
                    data-game-id={id}
                    title={title}
                    textValue={title}
                    aria-label={title}
                  >
                    <GameMark
                      id={id}
                      previewFor={active}
                      configured={games.installations[id]?.executablePath ? true : undefined}
                    />
                    <span className="game-choice-name">{title}</span>
                    <Drop.ItemIndicator className="game-check">
                      <Check size={16} />
                    </Drop.ItemIndicator>
                  </Drop.RadioItem>
                )
              })}
          </Drop.RadioGroup>
          <Drop.Separator className="ui-divider" />
          <Drop.Item
            className="ui-option desk-link game-manage"
            data-page={manage.id}
            aria-current={managing ? 'page' : undefined}
            onSelect={() => onPick(manage)}
          >
            <ManageIcon size={16} />
            {manage.name}
          </Drop.Item>
        </Drop.Content>
      </Drop.Portal>
    </Drop.Root>
  )
}
