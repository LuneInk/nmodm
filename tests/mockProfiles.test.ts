import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installMockElectronAPI } from '../src/renderer/src/mockElectronAPI'

const originalWindow = globalThis.window
const previewWindow = { location: { protocol: 'http:' } } as unknown as Window & typeof globalThis
Object.defineProperty(globalThis, 'window', { configurable: true, value: previewWindow })
installMockElectronAPI()

const api = previewWindow.electronAPI
const gameId = 'nightreign' as const
const mod = (id: string, enabled: boolean) => ({ id, name: id, source: id, enabled, isExternal: false })
const native = (path: string, enabled: boolean, config: Record<string, unknown> = {}) => ({
  path,
  enabled,
  isExternal: false,
  ...config,
})
const invoke = async (channel: string, args: unknown[] = []) => {
  const result = await api.invokeGame(gameId, channel, args)
  expect(result.success, result.error).toBe(true)
  return result
}

describe('browser preview Profiles', () => {
  beforeAll(async () => {
    expect((await api.getGames()).data?.activeGameId).toBe('elden-ring')
    await api.selectGame(gameId)
  })
  afterAll(() => Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow }))

  it('limits browser previews to known game covers and disables desktop cover mutations', async () => {
    expect((await invoke('game:cover', ['read'])).data).toBeNull()
    expect((await invoke('game:cover', ['thumbnail', 'elden-ring'])).data).toBeNull()
    expect((await invoke('game:cover', ['retry'])).data).toBeNull()
    expect((await api.invokeGame(gameId, 'game:cover', ['thumbnail', '../secret'])).success).toBe(false)
    expect((await api.invokeGame(gameId, 'game:cover', ['choose'])).success).toBe(false)
    expect((await api.invokeGame(gameId, 'game:cover', ['reset'])).success).toBe(false)
  })

  it('isolates saved Mod state per Profile and keeps inactive inventory disabled', async () => {
    const profileA = (await invoke('game:profiles-create', ['Only A'])).data
    await invoke('game:profiles-activate', [profileA.id])
    await invoke('mods:save-config', [
      {
        mods: [mod('Only A', true)],
        natives: [
          native('bar.dll', true),
          native('foo.dll', true, { initializer: 'InitOnlyA', loadAfter: [{ id: 'bar.dll' }] }),
        ],
      },
    ])

    const profileB = (await invoke('game:profiles-create', ['Only B'])).data
    await invoke('game:profiles-activate', [profileB.id])
    expect((await invoke('mods:scan')).mods).toEqual([mod('Only A', false)])
    expect((await invoke('mods:scan-natives')).natives).toEqual([
      native('bar.dll', false),
      native('foo.dll', false),
    ])

    await invoke('mods:save-config', [{ mods: [mod('Only A', false), mod('Only B', true)], natives: [] }])
    const profileBDetail = (await invoke('game:profiles-read', [profileB.id])).data
    const profileBPreview = await api.invokeGame(gameId, 'mods:preview-config', [])
    expect(profileBPreview.content).toBe(profileBDetail.content)
    expect(profileBDetail.content).toContain('Only B')
    expect(profileBDetail.content).not.toContain('path = "Only A"')

    await invoke('game:profiles-activate', [profileA.id])
    expect((await invoke('mods:scan')).mods).toEqual([mod('Only A', true), mod('Only B', false)])
    expect((await invoke('mods:scan-natives')).natives).toEqual([
      native('bar.dll', true),
      native('foo.dll', true, { initializer: 'InitOnlyA', loadAfter: [{ id: 'bar.dll' }] }),
    ])
  })

  it('copies the source Profile Mod state', async () => {
    const catalog = (await invoke('game:profiles-list')).data
    const source = catalog.profiles.find((profile: { name: string }) => profile.name === 'Only A')
    const copy = (await invoke('game:profiles-copy', [source.id, 'Only A copy'])).data
    await invoke('game:profiles-activate', [copy.id])
    expect((await invoke('mods:scan')).mods).toEqual([mod('Only A', true), mod('Only B', false)])
    expect((await invoke('mods:scan-natives')).natives).toEqual([
      native('bar.dll', true),
      native('foo.dll', true, { initializer: 'InitOnlyA', loadAfter: [{ id: 'bar.dll' }] }),
    ])
  })
  it('rejects a stale auto-save, preserves ordering, and only changes the chosen profile', async () => {
    const inventory = async () => (await invoke('game:manager', ['inventory'])).data
    const before = await inventory()
    const profile = (await invoke('game:profiles-create', ['Preview edits'])).data
    await invoke('game:profiles-activate', [profile.id])
    expect(
      (await api.invokeGame(gameId, 'game:manager', ['inventory-save', before.revision, before])).success
    ).toBe(false)
    const draft = await inventory()
    const packages = draft.packages.reverse().map((p: { id: string }) => ({ ...p, enabled: true }))
    await invoke('game:manager', ['inventory-save', draft.revision, { packages, natives: [] }])
    expect((await inventory()).packages).toEqual(packages)
    const editor = (await invoke('game:manager', ['profile', profile.id])).data
    const options = { savefile: 'fresh.sl2' }
    const preview = (await invoke('game:manager', ['profile-preview', profile.id, editor.version, options])).data
    expect(preview.content).toContain('fresh.sl2')
    expect((await invoke('game:manager', ['profile', profile.id])).data.content).toEqual(editor.content)
    await invoke('game:manager', ['profile-save', profile.id, editor.version, options])
    expect((await invoke('game:manager', ['profile', profile.id])).data.content).toEqual(preview.content)
    await invoke('game:profiles-activate', [before.catalog.activeId])
    expect((await inventory()).revision).toEqual(before.revision)
  })
  it('keeps launch settings per game and manager settings shared without enabling desktop actions', async () => {
    await invoke('game:manager', ['preferences', 'launch', { diagnostics: true }])
    await invoke('game:manager', ['preferences', 'manager', { format: 'v2' }])
    const games = (await invoke('game:catalog', ['add', { name: 'Testing', baseGame: 'sekiro' }])).data
    const id = games.customGames[0].id
    await api.selectGame(id)
    const settings = await api.invokeGame(id, 'game:manager', ['settings'])
    expect(settings.data).toMatchObject({ manager: { format: 'v2' }, launch: { diagnostics: false } })
    expect((await api.invokeGame(id, 'game:launch', [])).success).toBe(false)
    await api.selectGame(gameId)
    await invoke('game:catalog', ['remove', id])
    expect((await invoke('game:manager', ['settings'])).data.launch.diagnostics).toBe(true)
  })
})
