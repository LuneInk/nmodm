export interface ProfileSummary {
  id: string
  name: string
  path: string
  active: boolean
  modsPath?: string
}
export interface ProfileCatalog {
  activeId: string
  profiles: ProfileSummary[]
}
export interface ProfileDetail extends ProfileSummary {
  content: string
}

export const PROFILE_CHANNELS = [
  'game:profiles-list',
  'game:profiles-read',
  'game:profiles-create',
  'game:profiles-copy',
  'game:profiles-rename',
  'game:profiles-delete',
  'game:profiles-activate',
  'game:profiles-import',
  'game:profiles-export',
] as const

export interface ProfileOptions {
  savefile?: string
  start_online?: boolean
  mem_patch?: boolean
  mem_patch_heap_size?: number
  debug_properties?: Record<string, unknown>
  supports?: Array<{ game: string; [key: string]: unknown }>
}
export interface ProfileEditor extends ProfileDetail {
  defaultMods: string
  packPath?: string | null
  options: ProfileOptions
  version: string
}
export interface ProfileDifference {
  section: 'packages' | 'natives' | 'settings'
  key: string
  left?: string
  right?: string
}

export interface ProfileRequirement {
  section: 'packages' | 'natives'
  index: number
  id?: string
  name: string
  hint: string
  folder: string
  pending: boolean
  path: string
  prompts: Array<{ key: string; label: string; description: string; required: boolean; type: string }>
  configs: string[]
  overrides: Record<string, unknown>
}
export interface RequirementList {
  rows: ProfileRequirement[]
  version: string
  packages: string[]
  natives: string[]
}
