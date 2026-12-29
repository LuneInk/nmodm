export const GAME_DEFINITIONS = [
  {
    id: 'elden-ring',
    nexus: 'eldenring',
    cliId: 'elden-ring',
    profileGame: 'eldenring',
    executable: 'eldenring.exe',
    name: 'ELDEN RING',
    capabilities: { legacyOperations: false },
  },
  {
    id: 'nightreign',
    nexus: 'eldenringnightreign',
    cliId: 'nightreign',
    profileGame: 'nightreign',
    executable: 'nightreign.exe',
    name: 'ELDEN RING NIGHTREIGN',
    capabilities: { legacyOperations: true },
  },
  {
    id: 'sekiro',
    nexus: 'sekiro',
    cliId: 'sekiro',
    profileGame: 'sekiro',
    executable: 'sekiro.exe',
    name: 'SEKIRO',
    capabilities: { legacyOperations: false },
  },
  {
    id: 'ds3',
    nexus: 'darksouls3',
    cliId: 'ds3',
    profileGame: 'darksouls3',
    executable: 'darksoulsiii.exe',
    name: 'DARK SOULS III',
    capabilities: { legacyOperations: false },
  },
  {
    id: 'armoredcore6',
    nexus: 'armoredcore6firesofrubicon',
    cliId: 'armoredcore6',
    profileGame: 'armoredcore6',
    executable: 'armoredcore6.exe',
    name: 'ARMORED CORE VI',
    capabilities: { legacyOperations: false },
  },
] as const
export type BuiltinGameId = (typeof GAME_DEFINITIONS)[number]['id']
export type GameId = BuiltinGameId | `custom-${string}`
export interface GameDefinition {
  id: GameId
  name: string
  nexus: string
  cliId: string
  profileGame: string
  executable: string
  capabilities: { legacyOperations: boolean }
  baseGame?: BuiltinGameId
  modsDir?: string
  profileFile?: string
}
export interface CustomGame extends GameDefinition {
  id: `custom-${string}`
  baseGame: BuiltinGameId
  modsDir: string
  profileFile: string
}
export interface GameInstallation {
  executablePath: string | null
}
export interface GameRegistryData {
  version: 1
  activeGameId: GameId
  visibleGames?: GameId[]
  customGames?: CustomGame[]
  installations: Record<GameId, GameInstallation>
}
const builtinIds: GameId[] = GAME_DEFINITIONS.map((game) => game.id)
export const allGameIds = [...builtinIds]
let registered: CustomGame[] = []
function leaf(value: unknown, suffix = '') {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 95 ||
    value.trim() !== value ||
    /[<>:"/\\|?*\x00-\x1f]|[. ]$|^\./.test(value) ||
    /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(value) ||
    !value.toLowerCase().endsWith(suffix) ||
    value.length <= suffix.length
  )
    throw Error('Invalid game filename / 游戏文件名无效')
  return value
}
export function customGame(input: unknown, id: unknown): CustomGame {
  const data = input as Partial<CustomGame>
  const base = GAME_DEFINITIONS.find((game) => game.id === data?.baseGame)
  if (!base || typeof id !== 'string' || !/^custom-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
    throw Error('Invalid custom game ID')
  const name = typeof data.name === 'string' && data.name.trim()
  const cliId = data.cliId ?? base.cliId,
    nexus = data.nexus ?? base.nexus
  if (
    !name ||
    name.length > 72 ||
    /[\x00-\x1f]/.test(name) ||
    typeof cliId !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(cliId) ||
    typeof nexus !== 'string' ||
    !/^[a-z0-9]{1,64}$/.test(nexus)
  )
    throw Error('Invalid game settings / 游戏设置无效')
  const modsDir = leaf(data.modsDir ?? 'Mods')
  if (/^(?:profiles|presets|logs|backups|downloads|.*\.(?:json|me3))$/i.test(modsDir))
    throw Error('Reserved Mods directory')
  return {
    id: id as CustomGame['id'],
    baseGame: base.id,
    name,
    cliId,
    nexus,
    profileGame: base.profileGame,
    modsDir,
    profileFile: leaf(data.profileFile ?? 'default.me3', '.me3'),
    executable: leaf(data.executable ?? base.executable, '.exe').toLowerCase(),
    capabilities: { legacyOperations: false },
  }
}
export function checkedCustomGames(value: unknown = []): CustomGame[] {
  if (!Array.isArray(value) || value.length > 100) throw Error('Invalid custom game list')
  const records = value.map((item) => customGame(item, item?.id))
  const names = new Set<string>(),
    ids = new Set<string>()
  for (const item of [...GAME_DEFINITIONS, ...records]) {
    const name = item.name.toLowerCase()
    if (names.has(name) || ids.has(item.id)) throw Error('Duplicate game / 游戏已存在')
    names.add(name)
    ids.add(item.id)
  }
  return records
}
export function registerGames(value?: unknown) {
  registered = checkedCustomGames(value)
  allGameIds.splice(0, allGameIds.length, ...builtinIds, ...registered.map((game) => game.id))
}
export function gameDefinition(id: unknown): GameDefinition {
  const game = GAME_DEFINITIONS.find((game) => game.id === id) || registered.find((game) => game.id === id)
  if (!game) throw new Error('Unknown game ID')
  return game
}
export function defaultInstallations(): GameRegistryData['installations'] {
  return Object.fromEntries(
    builtinIds.map((id) => [id, { executablePath: null }])
  ) as GameRegistryData['installations']
}
export function visibleGameIds(value: unknown, active: GameId): GameId[] {
  if (!Array.isArray(value) || !value.includes(active) || new Set(value).size !== value.length)
    throw new Error('Invalid game selection')
  return value.map((id) => gameDefinition(id).id)
}
