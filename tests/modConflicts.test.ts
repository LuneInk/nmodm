import { expect, it } from 'vitest'
import type { ModFileConflict } from '../src/renderer/src/types'
import { conflictPartners, involvesMod } from '../src/renderer/src/utils/modConflicts'

function file(winner: string, ...losers: string[]): ModFileConflict {
  return {
    relativePath: 'parts/test.dcx',
    category: 'parts',
    winningModPath: winner,
    winningModName: winner.split('/').pop()!,
    winningFileSize: 21,
    winningPriorityRank: 0,
    overwrittenMods: losers.map((path) => ({ modPath: path, modName: path.split('/').pop()!, sizeBytes: 10 })),
  }
}

it('shows the same single counterpart for any number of related files', () => {
  const conflict = file('mods/red', 'mods/blue')
  const index = conflictPartners([conflict, conflict])
  expect(index.get('mods/red')?.wins?.name).toBe('blue')
  expect(index.get('mods/blue')?.losses?.name).toBe('red')
  expect(conflictPartners().size).toBe(0)
})
it('keeps direction separate and falls back to counts for several opposing paths, even with the same name', () => {
  const index = conflictPartners([
    file('A', 'B/red', 'C/red'),
    file('A', 'B/red'),
    file('C/red', 'A'),
    file('D', 'C/red'),
  ])
  expect(index.get('A')?.wins).toBeNull()
  expect(index.get('A')?.losses?.path).toBe('C/red')
  expect(index.get('C/red')?.losses).toBeNull()
  expect(index.get('C/red')?.wins?.path).toBe('A')
})
it('filters using complete path identity on either side and can return to the full list', () => {
  const row = file('new/Map', 'old/Map', 'old/Map Extra')
  expect(involvesMod(row, 'new/Map')).toBe(true)
  expect(involvesMod(row, 'old/Map')).toBe(true)
  expect(involvesMod(row, 'old/Map Extra')).toBe(true)
  expect(involvesMod(row, 'Map')).toBe(false)
  expect(involvesMod(row, 'old/Ma')).toBe(false)
  expect(involvesMod(row)).toBe(true)
})
