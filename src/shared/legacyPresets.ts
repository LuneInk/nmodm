export interface PresetPackage {
  id: string
  source: string
  enabled: boolean
  isExternal: boolean
  comment?: string
  loadAfter?: Array<{ id: string }>
  loadBefore?: Array<{ id: string }>
  missing?: boolean
}

export interface PresetNative {
  path: string
  enabled: boolean
  isExternal: boolean
  optional?: boolean
  initializer?: string
  initializerDelayMs?: number
  finalizer?: string
  loadEarly?: boolean
  comment?: string
  loadAfter?: Array<{ id: string }>
  loadBefore?: Array<{ id: string }>
  missing?: boolean
}

export interface SaveLegacyPreset {
  revision?: string
  id?: string
  name: string
  filename?: string
  description?: string
  icon?: string
  packages?: PresetPackage[]
  natives?: PresetNative[]
  params?: string[]
}

export interface LegacyPreset extends SaveLegacyPreset {
  id: string
  description: string
  icon: string
  filePath: string
  packages: PresetPackage[]
  natives: PresetNative[]
  dependencies: { packages: string[]; natives: string[] }
  missingDeps: string[]
  available: boolean
}
