import type { PresetDraft, PresetSummary } from '../../../shared/gamePresets'
import type { LegacyPreset } from '../../../shared/legacyPresets'

export type Draft = PresetDraft & { icon?: string; filename?: string; arguments?: string }
export type RecordInfo = PresetSummary & { icon?: string; available?: boolean }
export type Kind = keyof PresetDraft['state']
export type State = PresetDraft['state']
export const splitFlags = (text: string) => text.trim().split(/\s+/).filter(Boolean)
export function legacySummary(saved: LegacyPreset): RecordInfo {
  return {
    id: saved.id,
    name: saved.name,
    description: saved.description,
    icon: saved.icon,
    createdAt: '',
    available: saved.available,
    packages: saved.packages.filter((row) => row.enabled).length,
    natives: saved.natives.filter((row) => row.enabled).length,
  }
}
export function legacyEditor(saved: LegacyPreset | undefined, inventory: State): Draft {
  // The file is authoritative for custom IDs, order, dependencies and DLL options.
  const savedPackages = saved?.packages || [],
    savedNatives = saved?.natives || []
  const normal = (s: string) => s.replace(/\\/g, '/').toLowerCase()
  const pkgs = new Set(savedPackages.map((p) => normal(p.source)))
  const dlls = new Set(savedNatives.map((n) => normal(n.path)))
  return {
    id: saved?.id || null,
    ...(saved?.revision ? { revision: saved.revision } : {}),
    name: saved?.name || '',
    description: saved?.description || '',
    filename: saved?.filename || '',
    icon: saved?.icon || '🎮',
    arguments: saved?.params?.join(' '),
    state: {
      packages: [
        ...savedPackages,
        ...inventory.packages
          .filter((row) => !pkgs.has(normal(row.source)))
          .map((row) => ({ ...row, enabled: false })),
      ],
      natives: [
        ...savedNatives,
        ...inventory.natives
          .filter((row) => !dlls.has(normal(row.path)))
          .map((row) => ({ ...row, enabled: false })),
      ],
    },
  }
}
export function reorder(state: State, kind: Kind, index: number, delta: number): State {
  const target = index + delta
  if (index < 0 || index >= state[kind].length || target < 0 || target >= state[kind].length) return state
  const rows = [...state[kind]]
  ;[rows[index], rows[target]] = [rows[target], rows[index]]
  return { ...state, [kind]: rows }
}
