export type ToolSource = 'auto' | 'full' | 'portable' | 'custom'
export interface ManagerSettings {
  source: ToolSource
  me3Path: string | null
  steamPath: string | null
  startSteam: boolean
  startSteamOnOpen: boolean
  checkApp: boolean
  checkMe3: boolean
  checkMods: boolean
  zoom: number
  format: 'v1' | 'v2'
}
export interface LaunchSettings {
  config: string | null
  showLogos: boolean
  diagnostics: boolean
  noBootBoost: boolean
}
export const managerDefaults: ManagerSettings = {
  source: 'auto',
  me3Path: null,
  steamPath: null,
  startSteam: false,
  startSteamOnOpen: false,
  checkApp: false,
  checkMe3: false,
  checkMods: false,
  zoom: 100,
  format: 'v1',
}
export const launchDefaults: LaunchSettings = {
  config: null,
  showLogos: false,
  diagnostics: false,
  noBootBoost: false,
}
export interface ManagerPreferences {
  manager: ManagerSettings
  launch: LaunchSettings
}
