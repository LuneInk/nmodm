import type { ModPackage, ModNative } from './modSelection'

export interface PresetDraft {
  revision?: string
  id: string | null
  name: string
  description: string
  /** Compares saved Mod selections and loading settings, not the entire Profile. */
  matchesActiveProfile?: boolean
  state: { packages: ModPackage[]; natives: ModNative[] }
}
export interface PresetSummary { unreadable?:boolean; differentRoot?:boolean;modsRoot?:string; id: string; name: string; description?: string; createdAt: string; packages: number; natives: number }

export function presetMatchesActiveProfile(preset: PresetDraft['state'], active: PresetDraft['state']): boolean {
  const normalize = (state: PresetDraft['state']) => {
    const packages = state.packages.filter(item => item.enabled)
    const natives = state.natives.filter(item => item.enabled)
    const packageIds = new Set(packages.map(item => item.id))
    const nativeIds = new Set(natives.map(item => item.path.split(/[\\/]/).pop()!))
    const deps = (values: Array<{ id: string; optional?:boolean }> | undefined, ids: Set<string>) => [...new Set((values || []).filter(item => ids.has(item.id)).map(item => JSON.stringify([item.id,!!item.optional])))].sort()
    return {
      packages: packages.map(item => [item.id, item.source.replace(/\\/g, '/'), item.isExternal, deps(item.loadAfter, packageIds), deps(item.loadBefore, packageIds)]),
      natives: natives.map(item => [item.path.replace(/\\/g, '/'), item.isExternal, !!item.optional, !!item.loadEarly, item.initializer || '', item.initializerDelayMs ?? null, item.finalizer || '', deps(item.loadAfter, nativeIds), deps(item.loadBefore, nativeIds)]),
    }
  }
  return JSON.stringify(normalize(preset)) === JSON.stringify(normalize(active))
}
