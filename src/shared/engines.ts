export type EngineId = 'me3' | 'yafsml'
export type EnginePreference = 'auto' | EngineId | 'custom'

/** The renderer never supplies executable or pack paths. The host must use its native file picker. */
export type EngineAction = { op: 'select'; preference: EnginePreference } | { op: 'bind' | 'unbind' }

export interface PackContents {
  packages: Array<{ id: string; source: string; zipRoot?: string }>
  natives: Array<{ path: string; loadEarly: boolean; dataReady: boolean }>
  savefile: string | null
  packResolved: boolean
}

export interface EngineStatus {
  preference: EnginePreference
  engine: EngineId
  selected: string | null
  version: string | null
  customPath: string | null
  packPath: string | null
  packContents?: PackContents | null
  warnings: string[]
  error: string | null
  source?: 'bundled' | 'manager' | 'custom'
}
