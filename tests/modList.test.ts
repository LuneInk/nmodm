import { expect, it } from 'vitest'
import {
  addedRuleConflict,
  sameRuleSelection,
  canDetach,
  detachItem,
  installationRoot,
  groupInstallations,
  usesGameSaves,
  windowItems,
} from '../src/renderer/src/utils/modList'
const pkg = (source: string) => ({ id: source, source, enabled: true })
const dll = (path: string, isExternal = false) => ({ path, isExternal, enabled: true })
it('groups packages and DLLs by container without changing priority or combining external paths', () => {
  const items = [
    pkg('Armor/Red'),
    pkg('Blade'),
    pkg('Armor/Blue'),
    dll('armor\\native\\main.dll'),
    dll('blade/main.dll'),
    dll('E:/Blade/main.dll', true),
    dll('F:/Blade/main.dll', true),
  ]
  const snapshot = structuredClone(items)
  const groups = groupInstallations(items)
  expect(groups.map((group) => group.entries.length)).toEqual([3, 2, 1, 1])
  expect(windowItems(items, { folders: true, size: 2 }, 0).items).toEqual([
    items[0],
    items[2],
    items[3],
    items[1],
    items[4],
  ])
  expect(windowItems(items, { folders: false, size: 2 }, 2).items).toEqual(items.slice(4, 6))
  expect(windowItems(items, { folders: false, size: 0 }, 9).items).toEqual(snapshot)
  expect(items).toEqual(snapshot)
})
it('keeps groups together, clamps shrinking pages and handles an empty search', () => {
  expect(windowItems([], { folders: true, size: 50 }, 2)).toMatchObject({ page: 0, pages: 1, count: 0, items: [] })
  const rows = Array.from({ length: 55 }, (_, i) => pkg('package ' + i))
  expect(windowItems([...rows, dll('package 54/a.dll')], { folders: true, size: 50 }, 4)).toMatchObject({
    page: 1,
    pages: 2,
    count: 55,
  })
})
it('only suppresses the normal-save reminder for a separate save or an active known save provider', () => {
  expect(usesGameSaves('custom.sl2', [])).toBe(false)
  expect(usesGameSaves(undefined, [dll('a/NRSC.dll')])).toBe(false)
  expect(usesGameSaves(undefined, [dll('a\\EldenRing_Alt_Saves.dll')])).toBe(false)
  expect(
    usesGameSaves('', [
      { ...dll('ersc.dll'), enabled: false },
      { ...dll('NRSC.dll'), missing: true },
      dll('other_ersc.dll'),
    ]),
  ).toBe(true)
})

it('offers whole-folder actions only for managed paths and keeps standalone DLLs external to the vault', () => {
  expect(installationRoot(pkg('Pack/Assets'))).toBe('Pack')
  expect(installationRoot(dll('Pack\\lib\\file.dll'))).toBe('Pack')
  for (const path of [
    'Loose.dll',
    'D:/Pack/file.dll',
    '../Pack/file.dll',
    '.cache/file.dll',
    'list/x.dll',
    '/Pack/x.dll',
  ])
    expect(installationRoot(dll(path))).toBeUndefined()
  expect(installationRoot(dll('Pack/file.dll', true))).toBeUndefined()
})

it('refuses a stale removal after refresh, prunes just its own dependencies and hides empty actions', () => {
  const item = { ...pkg('Target'), enabled: false }
  const other = { ...pkg('Other'), loadBefore: [{ id: 'target' }], loadAfter: [{ id: 'Else', optional: true }] }
  const rows = { packages: [item, other], natives: [dll('file.dll')] }
  expect(canDetach(item, [item])).toBe(false)
  expect(canDetach(item, rows.packages)).toBe(true)
  expect(canDetach({ ...item, comment: 'note' }, [item])).toBe(true)
  expect(detachItem(structuredClone(rows), item)).toBeUndefined()
  expect(detachItem(rows, item)).toEqual({ packages: [{ ...other, loadBefore: undefined }] })
  expect(other.loadBefore).toHaveLength(1)
  expect(rows.packages).toHaveLength(2)
})

it('prevents a bulk operation enabling two direct rules under the same root even when filtered', () => {
  const easy = { ...pkg('Hero/Easy'), id: 'Other name' }
  const hard = pkg('hero\\HARD')
  const off = { ...hard, enabled: false }
  const outfit = pkg('Hero/Costumes')
  const other = pkg('Other/Balance')
  const rules = ['hero/easy', 'Hero/Hard', 'Other/Balance']
  expect(addedRuleConflict(rules, [easy, off], [easy, hard])).toBe('hero')
  expect(addedRuleConflict(rules, [off], [hard, easy])).toBe('Hero')
  expect(addedRuleConflict(rules, [easy, hard], [easy, hard, outfit, other])).toBeUndefined()
  expect(addedRuleConflict(rules, [], [easy, outfit, other])).toBeUndefined()
  expect(addedRuleConflict(rules, [], [easy, { ...hard, isExternal: true }])).toBeUndefined()
  expect(addedRuleConflict(rules, [], [easy, { ...hard, missing: true }])).toBeUndefined()
  expect(addedRuleConflict(rules, [], [off, easy])).toBeUndefined()
  expect(addedRuleConflict(undefined, [], [hard, easy])).toBeUndefined()
})

it('accepts a duplicate scan but rejects changed rule sets and projections while confirming', () => {
  const easy = pkg('Hero/Easy')
  const hard = { ...pkg('Hero/Hard'), enabled: false }
  const snapshot = { packages: [easy, hard], regulationSources: [easy.source, hard.source] }
  expect(sameRuleSelection(snapshot, structuredClone(snapshot))).toBe(true)
  expect(sameRuleSelection(snapshot, { ...snapshot, packages: [{ ...easy, comment: 'latest' }, hard] })).toBe(true)
  for (const packages of [
    [hard, easy],
    [easy],
    [easy, hard, pkg('New')],
    [easy, { ...hard, source: 'Other' }],
    [easy, { ...hard, missing: true }],
    [easy, { ...hard, isExternal: true }],
    [{ ...easy, enabled: false }, hard],
  ])
    expect(sameRuleSelection(snapshot, { ...snapshot, packages })).toBe(false)
  expect(sameRuleSelection(snapshot, { ...snapshot, regulationSources: [easy.source] })).toBe(false)
  expect(sameRuleSelection(snapshot, { ...snapshot, regulationSources: ['Other', hard.source] })).toBe(false)
})
