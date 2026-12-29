import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Item } from '../src/renderer/src/hooks/useInventory'
import {
  copyGroupSelections,
  displayKey,
  groupSelection,
  presentationScope,
  readAliases,
  renamePresentation,
  writeAlias,
} from '../src/renderer/src/utils/modPresentation'
import { suggestProfileName } from '../src/renderer/src/utils/profileNames'
import { manualDownload } from '../src/renderer/src/components/library/manualDownload'
import { profilePatch, type Form } from '../src/renderer/src/components/ProfileForm'

const hero = { id: 'Real ID', source: 'Hero', enabled: true } as Item
const dll = { path: 'Hero/lib/Mod.dll', enabled: false } as Item
const folder = (entries: Item[]) => ({ name: 'Hero', key: 'hero', entries })

describe('Mod display metadata', () => {
  beforeEach(() => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      get length() {
        return values.size
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('keeps aliases for this session when persistent storage is unavailable', () => {
    const root = presentationScope('elden-ring', 'D:/Private')
    vi.stubGlobal('localStorage', undefined)
    writeAlias(root, hero, 'Offline')
    expect(readAliases(root).get(displayKey(hero))).toBe('Offline')
    writeAlias(root, hero, '')
    expect(readAliases(root).size).toBe(0)
  })

  it('keeps the original path and dependencies while scoping aliases to the game and root', () => {
    const root = presentationScope('nightreign', 'D:\\Mods\\')
    const copy = { ...hero }
    writeAlias(root, hero, '  My alias  ')
    expect(readAliases(presentationScope('nightreign', 'd:/mods')).get(displayKey(hero))).toBe('My alias')
    expect(readAliases(presentationScope('elden-ring', 'd:/mods')).size).toBe(0)
    expect(readAliases(presentationScope('nightreign', 'd:/another')).size).toBe(0)
    expect(readAliases(root).has(displayKey({ ...hero, isExternal: true }))).toBe(false)
    expect(hero).toEqual(copy)
    writeAlias(root, hero, '')
    expect(readAliases(root).size).toBe(0)
  })

  it.each([true, false])('moves local aliases and each profile selection after a rename, storage=%s', (persistent) => {
    if (!persistent) vi.stubGlobal('localStorage', undefined)
    const scope = presentationScope('elden-ring', persistent ? 'D:/Mods' : 'D:/Offline')
    const other = presentationScope('nightreign', 'D:/Mods')
    const isolated = presentationScope('elden-ring', 'D:/Other')
    const movedHero = { ...hero, source: 'New', enabled: false }
    const movedDll = { ...dll, path: 'New\\lib\\Mod.dll', enabled: false }
    const neighbor = { ...hero, source: 'Hero-Extra' }
    const external = { ...dll, isExternal: true }
    const fresh = { ...dll, path: 'New/other.dll', enabled: false }
    const a = groupSelection(scope, 'A')
    const b = groupSelection(scope, 'B')
    const c = groupSelection(scope, 'C')
    const before = { key: 'dir:hero', name: 'Hero', entries: [hero, dll] }
    const after = { key: 'dir:new', name: 'New', entries: [movedDll, fresh, movedHero] }
    for (const root of [scope, other, isolated]) {
      writeAlias(root, hero, 'Costume')
      groupSelection(root, 'A').toggle(before)
    }
    writeAlias(scope, dll, 'Plugin')
    writeAlias(scope, neighbor, 'Independent')
    writeAlias(scope, external, 'Linked')
    writeAlias(scope, fresh, 'Former tenant')
    b.toggle({
      ...before,
      entries: [
        { ...hero, enabled: false },
        { ...dll, enabled: true },
      ],
    })
    c.toggle({ ...before, entries: [{ ...hero, missing: true }] })
    renamePresentation(scope, ['A', 'B', 'C'], 'HERO', 'New')
    const labels = readAliases(scope)
    expect(labels.has(displayKey(hero))).toBe(false)
    expect(labels.has(displayKey(dll))).toBe(false)
    expect(labels.get(displayKey(movedHero))).toBe('Costume')
    expect(labels.get(displayKey(movedDll))).toBe('Plugin')
    expect(labels.get(displayKey(external))).toBe('Linked')
    expect(labels.get(displayKey(neighbor))).toBe('Independent')
    expect(labels.has(displayKey(fresh))).toBe(false)
    expect(a.read(before.key)).toBeUndefined()
    expect(b.read(before.key)).toBeUndefined()
    expect([...a.toggle(after)]).toEqual([movedHero])
    expect([...b.toggle(after)]).toEqual([movedDll])
    expect(c.read(after.key)).toEqual(new Set())
    expect(c.toggle(after).size).toBe(0)
    for (const root of [other, isolated]) {
      expect(readAliases(root).get(displayKey(hero))).toBe('Costume')
      expect(groupSelection(root, 'A').read(before.key)).toEqual(new Set([displayKey(hero)]))
    }
  })

  it.each([true, false])('copies remembered group subsets without consuming the original, storage=%s', (persistent) => {
    if (!persistent) vi.stubGlobal('localStorage', undefined)
    const scope = presentationScope('elden-ring', persistent ? 'D:/Copy' : 'D:/Volatile')
    const key = 'dir:hero'
    const source = groupSelection(scope, 'A')
    const copy = groupSelection(scope, 'copy')
    const after = { ...folder([{ ...hero, enabled: false }, dll]), key }
    source.toggle({ ...folder([hero, dll]), key })
    copyGroupSelections(scope, 'A', 'copy')
    const pending = copy.plan(after)
    expect([...pending.enabled]).toEqual([after.entries[0]])
    // A blocked group action has not consumed the previous snapshot.
    expect(copy.read(key)).toEqual(source.read(key))
    pending.remember()
    expect(copy.read(key)).toBeUndefined()
    expect(source.read(key)).toEqual(new Set([displayKey(hero)]))
    source.toggle({ ...folder([{ ...hero, missing: true }]), key })
    copyGroupSelections(scope, 'A', 'empty')
    expect(groupSelection(scope, 'empty').read(key)).toEqual(new Set())
    expect(groupSelection(presentationScope('ds3', 'D:/Copy'), 'copy').read(key)).toBeUndefined()
  })

  it('retries moving a group snapshot after the old key frees storage quota', () => {
    const scope = presentationScope('elden-ring', 'D:/Quota')
    const group = groupSelection(scope, 'A')
    group.toggle({ ...folder([hero, dll]), key: 'dir:hero' })
    const write = localStorage.setItem
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (localStorage.length > 0) throw Error('storage full')
      write(key, value)
    })
    expect(renamePresentation(scope, ['A'], 'Hero', 'Another')).toBe(true)
    expect(group.read('dir:hero')).toBeUndefined()
    expect(group.read('dir:another')).toEqual(new Set([displayKey({ ...hero, source: 'Another' })]))
  })

  it('remembers partial directories by identity rather than position and skips newly discovered items', () => {
    const memory = groupSelection('game', 'A')
    expect(memory.toggle(folder([hero, dll])).size).toBe(0)
    expect(groupSelection('game', 'B').read('hero')).toBeUndefined()
    const disabled = { ...hero, enabled: false }
    const active = groupSelection('game', 'A').toggle(folder([dll, disabled]))
    expect([...active]).toEqual([disabled])
    expect(memory.read('hero')).toBeUndefined()
    memory.toggle(folder([hero, dll]))
    expect(memory.toggle(folder([{ ...disabled, missing: true }, dll])).size).toBe(0)
    expect(memory.toggle(folder([disabled, dll])).size).toBe(2)
  })

  it('keeps omission, explicit off and restoration of inherited memory patch behavior distinct', () => {
    const inherit = { mem_patch: undefined } as Form
    const off = { ...inherit, mem_patch: false }
    expect(profilePatch(inherit, inherit)).toEqual({})
    expect(profilePatch(off, inherit)).toEqual({ mem_patch: false })
    expect(profilePatch(inherit, off)).toEqual({ mem_patch: null })
    expect(profilePatch({ ...inherit, mem_patch: true }, off)).toEqual({ mem_patch: true })
  })
})

describe('Manual Nexus downloads', () => {
  const target = { profileId: 'default', modsPath: 'D:/Mods' }
  const inbox = { folder: 'D:/Downloads', files: [] }
  const setup = () => ({
    gameId: 'elden-ring' as const,
    choose: vi.fn(async (): Promise<typeof inbox | null> => inbox),
    valid: vi.fn(() => true),
    current: vi.fn(async () => target),
    update: vi.fn(),
    track: vi.fn(async () => true),
  })

  it('continues with the same file and selected folder, and reuses an existing watch', async () => {
    const ctx = setup()
    const workspace = { ...target, gamePath: 'D:/Private/game.exe' }
    ctx.current.mockResolvedValue(workspace)
    expect(await manualDownload(ctx, '742', 11)).toBe('tracked')
    expect(ctx.choose).toHaveBeenCalledWith(target)
    expect(ctx.update).toHaveBeenCalledWith(inbox)
    expect(ctx.track).toHaveBeenCalledWith('elden-ring', '742', 11, { ...target, folder: inbox.folder })
    expect(await manualDownload({ ...ctx, folder: inbox.folder }, '742', 19)).toBe('tracked')
    expect(ctx.track).toHaveBeenLastCalledWith('elden-ring', '742', 19, { ...target, folder: inbox.folder })
    expect(ctx.choose).toHaveBeenCalledTimes(1)
  })
  it('does nothing after the user cancels, the view closes or the workspace changes', async () => {
    for (const reason of ['cancel', 'closed', 'profile', 'root']) {
      const ctx = setup()
      if (reason === 'cancel') ctx.choose.mockResolvedValueOnce(null)
      if (reason === 'closed') ctx.valid.mockReturnValueOnce(true).mockReturnValue(false)
      if (reason === 'profile')
        ctx.current.mockResolvedValueOnce(target).mockResolvedValue({ ...target, profileId: 'new' })
      if (reason === 'root')
        ctx.current.mockResolvedValueOnce(target).mockResolvedValue({ ...target, modsPath: 'D:/Other' })
      expect(await manualDownload(ctx, '742', 11)).toBe(reason === 'cancel' ? 'cancelled' : 'changed')
      expect(ctx.track).not.toHaveBeenCalled()
    }
  })
})

describe('profile copy names', () => {
  it('keeps Unicode characters intact and avoids existing names at both entry points', () => {
    expect(suggestProfileName('Hero', [{ name: ' hero ' }, { name: 'HERO 2' }])).toBe('Hero 3')
    const prefix = 'x'.repeat(79)
    const name = suggestProfileName(prefix + '🧪 Copy', [])
    expect(name).toBe(prefix)
    expect(suggestProfileName(prefix + '🧪 Copy', [{ name }])).toBe('x'.repeat(78) + ' 2')
  })
})
