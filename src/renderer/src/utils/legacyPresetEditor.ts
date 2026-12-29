import type { LegacyPreset, PresetPackage, PresetNative } from '../../../shared/legacyPresets'

// Preserve source paths and ME3 options when a preset is opened and saved again.
export function selectedPresetEntries(
  packageSources: Set<string>, nativePaths: Set<string>,
  packages: PresetPackage[], natives: PresetNative[], original: LegacyPreset | null,
): { packages: PresetPackage[]; natives: PresetNative[] } {
  const packageInventory = [...(original?.packages || []), ...packages]
  const nativeInventory = [...(original?.natives || []), ...natives]
  return {
    packages: [...packageSources].map(source => {
      const item = packageInventory.find(entry => entry.source === source)
      if (!item) throw new Error(`Mod 不在当前列表中: ${source}`)
      return { ...item, enabled: true }
    }),
    natives: [...nativePaths].map(nativePath => {
      const item = nativeInventory.find(entry => entry.path === nativePath)
      if (!item) throw new Error(`DLL 不在当前列表中: ${nativePath}`)
      return { ...item, enabled: true }
    }),
  }
}

export function presetEditorParams(original: LegacyPreset | null, edited: boolean, value: string): string[] | undefined {
  if (original && original.params === undefined && !edited) return undefined
  return value.trim().split(/\s+/).filter(Boolean)
}
