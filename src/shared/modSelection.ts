/** Portable selection data shared by presets, the renderer and legacy profiles. */
export interface ModPackage {
  id: string
  source: string
  enabled: boolean
  isExternal: boolean
  comment?: string
  loadAfter?: Array<{ id: string; optional?: boolean }>
  loadBefore?: Array<{ id: string; optional?: boolean }>
  missing?: boolean
}

export interface ModNative {
  path: string
  enabled: boolean
  isExternal: boolean
  optional?: boolean
  initializer?: string
  initializerDelayMs?: number
  finalizer?: string
  loadEarly?: boolean
  comment?: string
  loadAfter?: Array<{ id: string; optional?: boolean }>
  loadBefore?: Array<{ id: string; optional?: boolean }>
  missing?: boolean
}
