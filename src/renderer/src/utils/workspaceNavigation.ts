import type { BuiltinGameId, GameId } from '../../../shared/games'

export const gameCodes: Record<BuiltinGameId, string> = {
  nightreign: 'NR',
  'elden-ring': 'ER',
  sekiro: 'SK',
  ds3: 'DS3',
  armoredcore6: 'AC6',
}

const nicknames: Record<BuiltinGameId, string[]> = {
  nightreign: ['黑夜君临', '夜临', 'nightreign'],
  'elden-ring': ['法环', '老头环'],
  sekiro: ['只狼', 'Sekiro Shadows Die Twice'],
  ds3: ['黑魂3', 'Dark Souls 3'],
  armoredcore6: ['装甲核心VI', 'Armored Core 6'],
}

export function gameAliases(id: GameId, original: string, localized: string) {
  if (id.startsWith('custom-')) return [original]
  return [original, localized, ...nicknames[id as BuiltinGameId]]
}

export function shortGameName(id: GameId, name: string) {
  if (!id.startsWith('custom-')) return gameCodes[id as BuiltinGameId]
  const words = name.trim().split(/\s+/u)
  const hint = words.length > 1 ? words.map((part) => Array.from(part)[0]).join('') : words[0]
  return Array.from(hint.toUpperCase()).slice(0, 3).join('')
}

export interface SearchTarget {
  id: string
  name: string
  terms?: string
  aliases?: string[]
  shortcut?: string
}

const clean = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s._-]+/gu, '')

const gameShortcuts = new Map(Object.entries(gameCodes).map(([id, code]) => [clean(code), id]))

// Match all query terms in any order. A short game code is an exact jump,
// so e.g. "ER" cannot unexpectedly open "Mod versions" or a custom folder.
export function matchDestinations<T extends SearchTarget>(targets: T[], query: string): T[] {
  const key = clean(query)
  if (!key) return targets
  // A custom game's generated initials can coincide with a built-in code.
  // Prefer the built-in only when the user has kept it visible.
  const builtin = gameShortcuts.get(key)
  if (builtin) {
    const game = targets.find((entry) => entry.id === builtin)
    if (game) return [game]
  }
  const shortcuts = targets.filter((target) => target.shortcut && clean(target.shortcut) === key)
  if (shortcuts.length) return shortcuts
  const exact = targets.filter((target) => [target.name, ...(target.aliases ?? [])].some((v) => clean(v) === key))
  // If NR is hidden, never fall through to the middle of "eldeN Ring".
  if (exact.length || builtin) return exact
  const terms = query.trim().split(/\s+/u).map(clean).filter(Boolean)
  return targets.filter((entry) => {
    const fields = [entry.name, entry.id, entry.terms, entry.shortcut, ...(entry.aliases ?? [])].map((field) =>
      clean(field || ''),
    )
    return terms.every((term) => fields.some((field) => field.includes(term)))
  })
}

// Counts are independent of how many optional tools a game supports.
export function tabLimit(width: number) {
  if (width < 540) return 0
  if (width < 740) return 1
  if (width < 940) return 2
  if (width < 1200) return 3
  return 4
}

export type NavigationPosition = 'top' | 'left'
export type NavigationMode = NavigationPosition | 'drawer'

export function navigationPosition(saved: string | null): NavigationPosition {
  return saved === 'left' ? 'left' : 'top'
}

// A compact window still uses the user's chosen side navigation, on demand.
export function navigationMode(position: NavigationPosition, width: number): NavigationMode {
  return position === 'left' && width < 1080 ? 'drawer' : position
}
