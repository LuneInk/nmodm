import type { BuiltinGameId } from '../../shared/games'

// Keep these in sync with nmodm_engines::supports_cli_id. The host checks
// the selected alias before it creates a new custom game.
export const gameAliases: Record<BuiltinGameId, readonly string[]> = {
  'elden-ring': ['elden-ring', 'eldenring', 'er'],
  nightreign: ['nightreign', 'nr', 'nightrein'],
  ds3: ['ds3', 'darksouls3'],
  sekiro: ['sekiro', 'sdt'],
  armoredcore6: ['armoredcore6', 'ac6'],
}

export function needsCliRepair(base: BuiltinGameId, cli: string) {
  return !gameAliases[base].includes(cli.toLowerCase())
}
