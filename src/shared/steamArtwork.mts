import type { BuiltinGameId } from './games.ts'

export const STEAM_COVER_BYTES = 4 * 1024 * 1024
// Built-in Steam AppIDs for local librarycache artwork lookup. Never accept a
// Steam ID or file path from the renderer or from an imported custom game.
export const artwork: Record<BuiltinGameId, { appId: string; folder?: string }> = {
  nightreign: { appId: '2622380', folder: 'd3fec2085d29f131be9ff47b5aea72d360d4e453' },
  'elden-ring': { appId: '1245620' },
  sekiro: { appId: '814380' },
  ds3: { appId: '374320' },
  armoredcore6: { appId: '1888160' },
}
