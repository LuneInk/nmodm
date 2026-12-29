import { expect, it } from 'vitest'
import { presetMatchesActiveProfile, type PresetDraft } from '../src/shared/gamePresets'

const saved: PresetDraft['state'] = {
  packages: [{ id: 'Assets', source: 'Assets', enabled: true, isExternal: false }],
  natives: [
    { path: 'base.dll', enabled: true, isExternal: false },
    { path: 'add.dll', enabled: true, isExternal: false, loadAfter: [{ id: 'base.dll' }], initializer: 'Initialize' },
  ],
}

it.each([
  ['DLL disabled', { enabled: false }],
  ['optional DLL', { optional: true }],
  ['early DLL loading', { loadEarly: true }],
  ['DLL initializer', { initializer: 'OtherInitializer' }],
  ['DLL finalizer', { finalizer: 'Cleanup' }],
  ['loading dependency removed', { loadAfter: [] }],
  ['different DLL source', { path: 'other.dll' }],
] as const)('does not report an applied preset after changing %s', (_, change) => {
  const active = structuredClone(saved)
  Object.assign(active.natives[1], change)
  expect(presetMatchesActiveProfile(saved, active)).toBe(false)
})

it('ignores discovery metadata and disabled inventory while comparing effective loading settings', () => {
  const active = structuredClone(saved)
  active.packages.push({ id: 'Unused', source: 'Unused', enabled: false, isExternal: false })
  active.packages[0].comment = 'Local note'
  active.natives[0].optional = false
  active.natives[0].loadAfter = []
  active.natives[1].missing = true
  // Matching settings do not certify file availability; the editor reports missing files separately.
  expect(presetMatchesActiveProfile(saved, active)).toBe(true)
})

it('distinguishes equal Mod names that refer to different source folders', () => {
  const active = structuredClone(saved)
  active.packages[0].source = 'OtherAssets'
  expect(presetMatchesActiveProfile(saved, active)).toBe(false)
})
