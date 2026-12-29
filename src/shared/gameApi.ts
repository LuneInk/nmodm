import { PROFILE_CHANNELS } from './profiles'

export const GAME_METHOD_CHANNELS = {
  scanMods: 'mods:scan', scanNatives: 'mods:scan-natives', saveModsConfig: 'mods:save-config',
  scanModConflicts: 'mods:scan-conflicts', addExternalMod: 'mods:add-external', addExternalNative: 'mods:add-native',
  removeExternalMod: 'mods:remove-external-mod', removeExternalNative: 'mods:remove-external-native',
  clearModsConfig: 'mods:clear-config', getModsConfigPreview: 'mods:preview-config',
} as const
export const GAME_CHANNELS = [...Object.values(GAME_METHOD_CHANNELS), ...PROFILE_CHANNELS, 'game:job', 'game:catalog', 'game:cover', 'game:manager', 'game:arrange', 'game:library', 'game:workspace', 'game:launch', 'game:open-mods', 'game:set-mode', 'game:presets-editor', 'game:presets-write', 'game:presets-list', 'game:presets-save', 'game:presets-apply', 'game:presets-delete', 'game:presets-launch'] as const
export type GameCover = {
  source: 'custom' | 'library'
  image: string
}
export interface GameWorkspace {
  profileId?: string
  executableReady?: boolean
  modsPath: string
  profilePath: string
  launchMode: 'steam' | 'custom'
  profileName?: string
  managedProfile?: boolean
}
