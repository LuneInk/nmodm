import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
const state = vi.hoisted(() => ({ root: '', failTarget: '', choice: [] as string[], exportPath: '', spawnOutcome: 'blocked', launches: [] as any[], handlers: new Map<string, (...args: any[]) => any>() }))
vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') },
  ipcMain: { handle: (name: string, fn: any) => state.handlers.set(name, fn), on: () => {} }, dialog: { showOpenDialog: async () => ({ canceled: !state.choice.length, filePaths: state.choice }), showSaveDialog: async () => ({ canceled: !state.exportPath, filePath: state.exportPath }) }, shell: {},
}))
vi.mock('child_process', async () => {
  const { promisify } = await import('node:util')
  const blocked = () => { throw new Error('Fixture execution prohibited') }
  const { EventEmitter } = await import('node:events')
  const spawn = (command: string, args: string[], options: unknown) => {
    if (state.spawnOutcome === 'blocked') return blocked()
    const child = Object.assign(new EventEmitter(), { unref: () => {} })
    state.launches.push({ command, args, options, child })
    queueMicrotask(() => state.spawnOutcome === 'error' ? child.emit('error', new Error('spawn denied')) : child.emit('spawn'))
    return child
  }
  return { exec: Object.assign(blocked, { [promisify.custom]: async () => blocked() }), spawn, execSync: blocked }
})
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('node:module')
  const actual = createRequire(import.meta.url)('fs-extra')
  return { ...actual, rename: async (from: string, to: string) => {
    if (to === state.failTarget) throw new Error('replacement denied')
    return actual.rename(from, to)
  } }
})
async function portableFixture() {
  for (const file of ['me3.exe','me3-launcher.exe']) await fs.outputFile(path.join(state.root,'me3p','bin',file),'fixture; never executed')
}
import { runForGame } from '../src/main/utils/gameContext'
import { ensureGameProfile, saveGameMods, readGameModsState } from '../src/main/utils/gameProfile'
import { getModsDir, getMe3ConfigTomlPath } from '../src/main/utils/paths'
import { scanModsDirectory } from '../src/main/utils/modManager'
import { buildGameLaunch } from '../src/main/utils/gameLaunch'
import { parseProfile } from '../src/main/utils/profileCodec'
import { registerIpcHandlers } from '../src/main/ipcHandlers'
const er = <T>(work: () => T) => runForGame('elden-ring', work)
const invoke = (channel: string, ...args: unknown[]) => state.handlers.get(channel)!({}, ...args)

// The close listener queues an append and an atomic index update. Reading
// through IPC waits for both before afterEach removes the fixture directory.
async function finishLaunch(id: 'elden-ring' | 'nightreign') {
  state.launches[state.launches.length - 1].child.emit('close', 0, null)
  expect(await invoke('launch:log', id)).toMatchObject({
    success: true, data: { gameId: id, state: 'exited', exitCode: 0 },
  })
  expect(await fs.readJson(path.join(state.root, 'Logs', 'launch', id, 'latest.json'))).toMatchObject({
    gameId: id, state: 'exited', exitCode: 0,
  })
}

it('reports preset application against the current Profile and rechecks after Mod edits or Profile switches', async () => {
  await invoke('games:select', 'elden-ring')
  await er(async () => {
    await ensureGameProfile()
    await fs.outputFile(path.join(getModsDir(), 'Example', 'regulation.bin'), 'fixture')
  })
  const call = (method: string, args: unknown[] = []) => invoke('games:invoke', 'elden-ring', `game:${method}`, args)
  const saved = await call('presets-write', [{ id: null, name: 'Example preset', description: '', state: { packages: [{ id: 'Example', source: 'Example', enabled: true, isExternal: false }], natives: [] } }])
  expect(saved.success).toBe(true)
  expect((await call('presets-editor', [saved.data.id])).data.matchesActiveProfile).toBe(false)
  expect((await call('presets-apply', [saved.data.id])).success).toBe(true)
  expect((await call('presets-editor', [saved.data.id])).data.matchesActiveProfile).toBe(true)
  const copied = await call('profiles-copy', ['default', 'Independent'])
  await call('profiles-activate', [copied.data.id])
  expect((await call('presets-editor', [saved.data.id])).data.matchesActiveProfile).toBe(true)
  await er(() => saveGameMods([{ id: 'Example', source: 'Example', enabled: false, isExternal: false }], []))
  expect((await call('presets-editor', [saved.data.id])).data.matchesActiveProfile).toBe(false)
  await call('profiles-activate', ['default'])
  expect((await call('presets-editor', [saved.data.id])).data.matchesActiveProfile).toBe(true)
})
beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-chain-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
  state.choice = []; state.exportPath = ''; state.failTarget = ''; state.spawnOutcome = 'blocked'; state.launches = []; state.handlers.clear(); registerIpcHandlers(null)
})
afterEach(async () => { vi.unstubAllEnvs(); await fs.remove(state.root) })
it('isolates concurrent scans and creates a default Elden Ring profile', async () => {
  await fs.outputFile(path.join(getModsDir(), 'NightOnly', 'regulation.bin'), 'fixture')
  await er(async () => {
    await ensureGameProfile()
    await fs.outputFile(path.join(getModsDir(), 'RingOnly', 'regulation.bin'), 'fixture')
  })
  const [nr, ring] = await Promise.all([scanModsDirectory(), er(() => scanModsDirectory())])
  expect(nr.packages.map(p => p.id)).toEqual(['NightOnly'])
  expect(ring.packages.map(p => p.id)).toEqual(['RingOnly'])
  expect(await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')).toContain('game = "eldenring"')
})

it.each([0, 750])('retains a %i ms DLL delay across the Nightreign default scan and IPC save', async delay => {
  await fs.outputFile(path.join(getModsDir(), 'plugin.dll'), 'fixture')
  await fs.outputFile(getMe3ConfigTomlPath(), `profileVersion="v1"\nsupports=[{game="nightreign"}]\nnatives=[{path="plugin.dll",initializer={delay={ms=${delay}}}}]`)
  const scanned = await scanModsDirectory()
  expect(scanned.natives[0]).toMatchObject({ initializerDelayMs: delay })
  expect(await invoke('mods:save-config', { mods: scanned.packages, natives: scanned.natives })).toMatchObject({ success: true })
  const profile = parseProfile(await fs.readFile(getMe3ConfigTomlPath(), 'utf8'), 'nightreign')
  expect(profile.natives[0].initializer).toEqual({ delay: { ms: delay } })
  expect((await scanModsDirectory()).natives[0].initializerDelayMs).toBe(delay)
})

it('uses the selected named Profile for scans, preview and the actual launch command', async () => {
  await invoke('games:select', 'elden-ring')
  const source = path.join(state.root, 'Imported', 'setup.me3')
  await fs.outputFile(path.join(path.dirname(source), 'assets', 'regulation.bin'), 'fixture')
  await fs.outputFile(source, 'profileVersion = "v1"\nsupports = [{game="eldenring"}]\n[[packages]]\nid = "Named asset"\npath = "assets"\ncustom = "preserved"\n')
  state.choice = [source]
  const imported = await invoke('games:invoke', 'elden-ring', 'game:profiles-import', [])
  expect(imported).toMatchObject({ success: true })
  expect(await invoke('games:invoke', 'elden-ring', 'game:profiles-activate', [imported.data.id])).toMatchObject({ success: true })
  await fs.outputFile(path.join(er(getModsDir), 'Unselected', 'regulation.bin'), 'fixture')
  const scan = await invoke('games:invoke', 'elden-ring', 'mods:scan', [])
  expect(scan.mods).toMatchObject([{ id: 'Named asset', enabled: true, missing: false }, { id: 'Unselected', enabled: false }])
  const preview = await invoke('games:invoke', 'elden-ring', 'mods:preview-config', [])
  expect(preview.content).toContain('preserved')
  expect((await invoke('games:invoke', 'elden-ring', 'game:workspace', [])).data).toMatchObject({ profileId: imported.data.id, profilePath: imported.data.path, profileName: 'setup', managedProfile: true })
  await portableFixture()
  state.spawnOutcome = 'spawn'
  expect(await invoke('games:invoke', 'elden-ring', 'game:launch', [])).toMatchObject({ success: true })
  expect(state.launches[0].args).toEqual(['launch', '--game', 'elden-ring', '-p', imported.data.path])
  await finishLaunch('elden-ring')
})

it('preserves selections on canceled dialogs and rejects stale game Profile operations', async () => {
  await invoke('games:select', 'elden-ring')
  const saved = await invoke('games:invoke', 'elden-ring', 'game:profiles-create', ['Keep'])
  expect(await invoke('games:invoke', 'elden-ring', 'game:profiles-import', [])).toEqual({ success: true, canceled: true })
  expect(await invoke('games:invoke', 'elden-ring', 'game:profiles-export', [saved.data.id])).toEqual({ success: true, canceled: true })
  state.exportPath = path.join(state.root, 'Export', 'share.me3')
  expect(await invoke('games:invoke', 'elden-ring', 'game:profiles-export', [saved.data.id])).toMatchObject({ success: true })
  expect(await fs.readFile(state.exportPath, 'utf8')).toContain('eldenring')
  await invoke('games:select', 'nightreign')
  expect(await invoke('games:invoke', 'elden-ring', 'game:profiles-delete', [saved.data.id])).toMatchObject({ success: false })
  expect(await fs.pathExists(saved.data.path)).toBe(true)
})

it('launches Nightreign named Profiles using the configured executable without overwriting legacy files', async () => {
  expect((await invoke('games:select', 'nightreign')).success).toBe(true)
  const exe = path.join(state.root, 'Game', 'nightreign.exe')
  vi.stubEnv('PATH', `${path.dirname(exe)}${path.delimiter}${path.join(state.root, 'SafeTools')}`)
  await fs.outputFile(exe, 'fixture')
  await invoke('games:save-path', 'nightreign', exe)
  const saved = await invoke('games:invoke', 'nightreign', 'game:profiles-create', ['Night profile'])
  await invoke('games:invoke', 'nightreign', 'game:profiles-activate', [saved.data.id])
  await fs.outputFile(path.join(state.root, 'me3p', 'config.toml'), '# legacy')
  await portableFixture()
  state.spawnOutcome = 'spawn'
  expect(await invoke('games:invoke', 'nightreign', 'game:launch', [])).toMatchObject({ success: true })
  expect(state.launches[0].args).toEqual(['launch', '--game', 'nightreign', '-p', saved.data.path, '--exe', exe, '--skip-steam-init'])
  expect(state.launches[0].options.env.PATH.split(path.delimiter)).not.toContain(path.dirname(exe))
  expect(await fs.readFile(path.join(state.root, 'me3p', 'config.toml'), 'utf8')).toBe('# legacy')
  await finishLaunch('nightreign')
})
it('writes package and DLL paths relative to the active profile and persists disabled state', async () => er(async () => {
  await ensureGameProfile()
  await fs.outputFile(path.join(getModsDir(), '中文 Mod', 'regulation.bin'), 'fixture')
  await fs.outputFile(path.join(getModsDir(), '中文 Mod', 'test.dll'), 'fixture')
  const mods = await scanModsDirectory()
  mods.packages[0].enabled = true
  mods.natives[0].enabled = true
  await saveGameMods(mods.packages, mods.natives)
  const profile = await fs.readFile(getMe3ConfigTomlPath(), 'utf8')
  expect(profile).toContain('path = "Mods/中文 Mod"')
  expect(profile).toContain('path = "Mods/中文 Mod/test.dll"')
  mods.packages[0].enabled = false
  await saveGameMods(mods.packages, mods.natives)
  expect((await scanModsDirectory()).packages[0].enabled).toBe(false)
  expect(await fs.pathExists(path.join(state.root, 'me3p', 'config.toml'))).toBe(false)
}))
it('preserves edited profiles and rejects path traversal', async () => er(async () => {
  await ensureGameProfile()
  await expect(saveGameMods([{ id: 'escape', source: '../outside', enabled: true, isExternal: false }], [])).rejects.toThrow()
  await fs.writeFile(getMe3ConfigTomlPath(), '{broken')
  await expect(saveGameMods([], [])).rejects.toThrow()
  expect(await fs.readFile(getMe3ConfigTomlPath(), 'utf8')).toBe('{broken')
}))
it('rolls back state after profile replacement fails', async () => er(async () => {
  await ensureGameProfile()
  const profile = getMe3ConfigTomlPath(), old = await fs.readFile(profile, 'utf8')
  state.failTarget = profile
  await expect(saveGameMods([], [{ path: 'test.dll', enabled: false, isExternal: false }])).rejects.toThrow()
  expect(await fs.readFile(profile, 'utf8')).toBe(old)
  expect((await scanModsDirectory()).natives).toEqual([])
}))
it('separates Steam and custom executable launch arguments', () => {
  const steam = buildGameLaunch('elden-ring', 'D:\\Profiles with spaces\\默认.me3', null, 'steam')
  expect(steam).toEqual(['launch', '--game', 'elden-ring', '-p', 'D:\\Profiles with spaces\\默认.me3'])
  const custom = buildGameLaunch('elden-ring', 'D:\\default.me3', 'D:\\Game & Test\\eldenring.exe', 'custom')
  expect(custom).toContain('--skip-steam-init')
  expect(custom).toContain('D:\\Game & Test\\eldenring.exe')
  expect(() => buildGameLaunch('elden-ring', 'D:\\default.me3', null, 'custom')).toThrow()
})
it('rejects stale game requests and allows only scoped operations', async () => {
  await invoke('games:select', 'elden-ring')
  expect(await invoke('games:invoke', 'nightreign', 'mods:clear-config', [])).toMatchObject({ success: false })
  expect(await invoke('games:invoke', 'elden-ring', 'config:apply-crack', [])).toMatchObject({ success: false })
  expect(await invoke('games:invoke', 'elden-ring', 'mods:scan', [])).toMatchObject({ success: true })
})

it('launches the same persisted Profile using argv without shell or Nightreign flags', async () => {
  await invoke('games:select', 'elden-ring')
  await portableFixture()
  state.spawnOutcome = 'spawn'
  expect(await invoke('games:invoke', 'elden-ring', 'game:launch', [])).toMatchObject({ success: true })
  expect(state.launches[0].args).toEqual(['launch', '--game', 'elden-ring', '-p', er(getMe3ConfigTomlPath)])
  expect(state.launches[0].options).toMatchObject({ shell: false, cwd: path.dirname(er(getMe3ConfigTomlPath)) })
  await finishLaunch('elden-ring')
  expect(await fs.pathExists(path.join(state.root, 'Backup'))).toBe(false)
})
it('persists custom mode, rejects a missing executable, and reports asynchronous spawn failure', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:set-mode', ['custom'])
  expect((await invoke('games:invoke', 'elden-ring', 'game:workspace', [])).data.launchMode).toBe('custom')
  expect(await invoke('games:invoke', 'elden-ring', 'game:launch', [])).toMatchObject({ success: false })
  const exe = path.join(state.root, '游戏 & Test', 'eldenring.exe')
  await fs.outputFile(exe, 'fixture')
  await invoke('games:save-path', 'elden-ring', exe)
  await portableFixture()
  state.spawnOutcome = 'error'
  expect(await invoke('games:invoke', 'elden-ring', 'game:launch', [])).toMatchObject({ success: false, error: 'spawn denied' })
  expect(state.launches[0].args).toContain(exe)
  expect(state.launches[0].args).toContain('--skip-steam-init')
})
it('uses the ME3 native initializer schema and retains DLL options after rescanning', async () => er(async () => {
  await ensureGameProfile()
  await fs.outputFile(path.join(getModsDir(), 'test.dll'), 'fixture')
  await saveGameMods([], [{ path: 'test.dll', enabled: true, isExternal: false, initializer: 'Initialize', finalizer: 'Cleanup', optional: true }])
  expect(await fs.readFile(getMe3ConfigTomlPath(), 'utf8')).toContain('initializer = { function = "Initialize" }')
  expect((await scanModsDirectory()).natives[0]).toMatchObject({ initializer: 'Initialize', finalizer: 'Cleanup', optional: true })
}))

it('does not add unselected files to the launch profile on scan', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  await fs.outputFile(er(() => path.join(getModsDir(), 'NewMod', 'regulation.bin')), 'fixture')
  expect(await invoke('games:invoke', 'elden-ring', 'mods:scan', [])).toMatchObject({ success: true })
  expect(await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')).not.toContain('path = "Mods/NewMod"')
})
it('clears persisted loading rules along with enabled state', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  await fs.outputFile(er(() => path.join(getModsDir(), 'first.dll')), 'fixture')
  await fs.outputFile(er(() => path.join(getModsDir(), 'second.dll')), 'fixture')
  await er(() => saveGameMods([], [
    { path: 'first.dll', enabled: true, isExternal: false, loadEarly: true, loadBefore: [{ id: 'second.dll' }] },
    { path: 'second.dll', enabled: true, isExternal: false },
  ]))
  expect(await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')).toContain('optional = false')
  await invoke('games:invoke', 'elden-ring', 'mods:clear-config', [])
  const scanned = await er(scanModsDirectory)
  expect(scanned.natives[0].loadBefore).toBeUndefined()
  expect(scanned.natives[0].loadEarly).toBeFalsy()
})

it('adds external Mods atomically to the exact Profile used by launch', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  const external = path.join(state.root, 'External Mod')
  await fs.outputFile(path.join(external, 'regulation.bin'), 'fixture')
  state.choice = [external]
  expect(await invoke('games:invoke', 'elden-ring', 'mods:add-external', [])).toMatchObject({ success: true })
  expect(await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')).toContain(external.replace(/\\/g, '/'))
  const dll = path.join(state.root, 'External DLL', 'test.dll')
  await fs.outputFile(dll, 'fixture'); state.choice = [dll]
  const original = await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')
  state.failTarget = er(getMe3ConfigTomlPath)
  expect(await invoke('games:invoke', 'elden-ring', 'mods:add-native', [])).toMatchObject({ success: false })
  expect(await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')).toBe(original)
  expect((await er(scanModsDirectory)).natives).toEqual([])
  expect(await fs.readFile(dll, 'utf8')).toBe('fixture')
})
it('rejects corrupted external registry without changing the active Profile', async () => er(async () => {
  await ensureGameProfile()
  const profile = await fs.readFile(getMe3ConfigTomlPath(), 'utf8')
  await fs.outputFile(path.join(getModsDir(), 'external_mods.json'), '{broken')
  await expect(saveGameMods([], [])).rejects.toThrow()
  expect(await fs.readFile(getMe3ConfigTomlPath(), 'utf8')).toBe(profile)
}))

it('omits dependencies on disabled Mods from the launch Profile', async () => er(async () => {
  await ensureGameProfile()
  await saveGameMods([
    { id: 'first', source: 'first', enabled: true, isExternal: false, loadAfter: [{ id: 'off' }] },
    { id: 'off', source: 'off', enabled: false, isExternal: false },
  ], [])
  expect(await fs.readFile(getMe3ConfigTomlPath(), 'utf8')).not.toContain('load_after')
}))
it('allows a missing optional DLL while rejecting a missing required DLL before spawn', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  await portableFixture()
  await er(() => saveGameMods([], [{ path: 'optional.dll', enabled: true, isExternal: false, optional: true }]))
  state.spawnOutcome = 'spawn'
  expect(await invoke('games:invoke', 'elden-ring', 'game:launch', [])).toMatchObject({ success: true })
  await finishLaunch('elden-ring')
  await er(() => saveGameMods([], [{ path: 'required.dll', enabled: true, isExternal: false }]))
  expect(await invoke('games:invoke', 'elden-ring', 'game:launch', [])).toMatchObject({ success: false })
  expect(state.launches).toHaveLength(1)
})

it('stores and applies Elden Ring Mod presets without crossing games', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  await er(() => saveGameMods([], [{ path: 'camera.dll', enabled: false, isExternal: false }]))
  const saved = await invoke('games:invoke', 'elden-ring', 'game:presets-save', ['Camera setup'])
  expect(saved.success).toBe(true)
  await er(() => saveGameMods([], []))
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-apply', [saved.data.id])).toMatchObject({ success: true })
  expect((await er(readGameModsState)).natives).toEqual([{ path: 'camera.dll', enabled: false, isExternal: false }])
  const list = await invoke('games:invoke', 'elden-ring', 'game:presets-list', [])
  expect(list.data).toHaveLength(1)
  expect(list.data[0].name).toBe('Camera setup')
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-delete', ['../default.me3'])).toMatchObject({ success: false })
  await invoke('games:select', 'nightreign')
  expect(await invoke('games:invoke', 'nightreign', 'game:presets-list', [])).toMatchObject({ success: false })
})

it('keeps the current Profile when preset application cannot commit', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  const saved = await invoke('games:invoke', 'elden-ring', 'game:presets-save', ['Empty'])
  await er(() => saveGameMods([], [{ path: 'keep.dll', enabled: false, isExternal: false }]))
  const before = await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')
  state.failTarget = er(getMe3ConfigTomlPath)
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-apply', [saved.data.id])).toMatchObject({ success: false })
  expect(await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')).toBe(before)
  expect((await er(readGameModsState)).natives[0].path).toBe('keep.dll')
})

it('launches a saved ER preset through ME3 and deletes only its snapshot', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  const dll = path.join(er(getModsDir), 'camera.dll')
  await fs.outputFile(dll, 'fixture')
  await er(() => saveGameMods([], [{ path: 'camera.dll', enabled: true, isExternal: false, optional: true, initializer: 'Start' }]))
  const saved = await invoke('games:invoke', 'elden-ring', 'game:presets-save', ['Camera'])
  await er(() => saveGameMods([], []))
  await portableFixture()
  state.spawnOutcome = 'spawn'
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-launch', [saved.data.id])).toMatchObject({ success: true })
  expect(state.launches[0].args).toContain('elden-ring')
  expect((await er(readGameModsState)).natives[0]).toMatchObject({ initializer: 'Start', optional: true })
  await finishLaunch('elden-ring')
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-delete', [saved.data.id])).toMatchObject({ success: true })
  expect(await fs.readFile(dll, 'utf8')).toBe('fixture')
  expect((await invoke('games:invoke', 'elden-ring', 'game:presets-list', [])).data).toEqual([])
})

it('keeps mods installed after a preset disabled when rescanning the applied preset', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  const saved = await invoke('games:invoke', 'elden-ring', 'game:presets-save', ['Clean'])
  await fs.outputFile(path.join(er(getModsDir), 'later', 'regulation.bin'), 'fixture')
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-apply', [saved.data.id])).toMatchObject({ success: true })
  const scanned = await invoke('games:invoke', 'elden-ring', 'mods:scan', [])
  expect(scanned.mods).toHaveLength(1)
  expect(scanned.mods[0].enabled).toBe(false)
})

it('edits and copies preset drafts without changing the current configuration', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  for (const name of ['A', 'B', 'C']) await fs.outputFile(path.join(er(getModsDir), name, 'regulation.bin'), 'fixture')
  const original = await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')
  const fresh = await invoke('games:invoke', 'elden-ring', 'game:presets-editor', [null])
  expect(fresh.success).toBe(true)
  const draft = fresh.data
  draft.name = 'A+B'; draft.description = 'Exploration'
  draft.state.packages.forEach((p: any) => p.enabled = p.id !== 'C')
  const saved = await invoke('games:invoke', 'elden-ring', 'game:presets-write', [draft])
  expect(saved.success).toBe(true)
  expect(await fs.readFile(er(getMe3ConfigTomlPath), 'utf8')).toBe(original)
  const edit = (await invoke('games:invoke', 'elden-ring', 'game:presets-editor', [saved.data.id])).data
  edit.name = 'A+C'; edit.state.packages.forEach((p: any) => p.enabled = p.id !== 'B')
  const copy = await invoke('games:invoke', 'elden-ring', 'game:presets-write', [{ ...edit, id: null }])
  expect(copy.data.id).not.toBe(saved.data.id)
  expect((await invoke('games:invoke', 'elden-ring', 'game:presets-editor', [saved.data.id])).data.name).toBe('A+B')
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-apply', [saved.data.id])).toMatchObject({ success: true })
  expect((await er(readGameModsState)).packages.filter(p => p.enabled).map(p => p.id)).toEqual(['A', 'B'])
})

it('edits old snapshots and preserves DLL options and load rules', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  await er(() => saveGameMods([], [{ path: 'old.dll', enabled: true, isExternal: false, initializer: 'Start', finalizer: 'Stop', optional: true, loadEarly: true }]))
  const old = await invoke('games:invoke', 'elden-ring', 'game:presets-save', ['Old snapshot'])
  const draft = (await invoke('games:invoke', 'elden-ring', 'game:presets-editor', [old.data.id])).data
  expect(draft.description).toBe('')
  expect(draft.state.natives[0]).toMatchObject({ missing: true, initializer: 'Start', optional: true })
  draft.name = 'Renamed'; draft.description = 'Kept options'
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-write', [draft])).toMatchObject({ success: true })
  expect((await invoke('games:invoke', 'elden-ring', 'game:presets-editor', [old.data.id])).data.state.natives[0]).toMatchObject({ initializer: 'Start', finalizer: 'Stop', loadEarly: true })
})

it('rejects missing required preset dependencies before applying or spawning', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  await er(() => saveGameMods([], [{ path: 'missing.dll', enabled: true, isExternal: false }]))
  const saved = await invoke('games:invoke', 'elden-ring', 'game:presets-save', ['Missing'])
  await er(() => saveGameMods([], []))
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-launch', [saved.data.id])).toMatchObject({ success: false })
  expect((await er(readGameModsState)).natives).toEqual([])
  expect(state.launches).toHaveLength(0)
})

it('preserves a saved preset on failed update and rejects invalid drafts', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  const saved = await invoke('games:invoke', 'elden-ring', 'game:presets-save', ['Original'])
  const draft = (await invoke('games:invoke', 'elden-ring', 'game:presets-editor', [saved.data.id])).data
  draft.name = 'Changed'
  state.failTarget = path.join(state.root, 'Games', 'elden-ring', 'presets', `${saved.data.id}.json`)
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-write', [draft])).toMatchObject({ success: false })
  expect((await invoke('games:invoke', 'elden-ring', 'game:presets-editor', [saved.data.id])).data.name).toBe('Original')
  state.failTarget = ''
  draft.state.packages = [{ id: 'escape', source: '../escape', enabled: true, isExternal: false }]
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-write', [draft])).toMatchObject({ success: false })
})

it('permits unselected DLL alternatives but rejects enabled identifier collisions', async () => {
  await invoke('games:select', 'elden-ring')
  await invoke('games:invoke', 'elden-ring', 'game:workspace', [])
  for (const folder of ['VersionA', 'VersionB']) await fs.outputFile(path.join(er(getModsDir), folder, 'plugin.dll'), 'fixture')
  const draft = (await invoke('games:invoke', 'elden-ring', 'game:presets-editor', [null])).data
  draft.name = 'Alternatives'
  expect(draft.state.natives).toHaveLength(2)
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-write', [draft])).toMatchObject({ success: true })
  draft.state.natives.forEach((n: any) => n.enabled = true)
  expect(await invoke('games:invoke', 'elden-ring', 'game:presets-write', [draft])).toMatchObject({ success: false })
})

it('reports an incomplete portable installation consistently and never launches it',async()=>{
  await invoke('games:select','elden-ring')
  await fs.outputFile(path.join(state.root,'me3p','bin','me3.exe'),'fixture')
  const status=await invoke('games:invoke','elden-ring','game:manager',['me3-status'])
  expect(status).toMatchObject({success:true,data:{portableInstalled:false,selected:null}})
  expect(await invoke('games:invoke','elden-ring','game:launch',[])).toMatchObject({success:false,error:expect.stringContaining('ME3')})
  expect(state.launches).toHaveLength(0)
})

it('previews room settings without writing draft values into live or saved files',async()=>{
  const files=['ESR/easytier.toml','ESR/easytier_config.json','easytier-config.json'].map(file=>path.join(state.root,file))
  for(const file of files)await fs.outputFile(file,'keep')
  const preview=await invoke('easytier:get-config-file',{networkName:'Preview',networkSecret:'sample',machineId:'tester',useDhcp:true,peerIp:'',encryption:true,ipv6:false,latencyFirst:false,multiThread:false,winipBroadcast:false,autoMetric:false,kcpProxy:false,quicProxy:false,smoltcp:false,compression:false,tcpListen:false,publicServers:[]})
  expect(preview).toMatchObject({success:true,content:expect.stringContaining('Preview')})
  for(const file of files)expect(await fs.readFile(file,'utf8')).toBe('keep')
})

it('watches only the active inventory and ignores stale renderer cleanup',async()=>{
  expect((await invoke('games:select', 'nightreign')).success).toBe(true)
  const {EventEmitter}=await import('node:events')
  const {randomUUID}=await import('node:crypto')
  const events:any[]=[]
  const owner=Object.assign(new EventEmitter(),{send:(...args:any[])=>events.push(args),isDestroyed:()=>false})
  const watch=(action:string,token:string)=>state.handlers.get('games:invoke')!({sender:owner},'nightreign','game:manager',[action,token])
  const token=randomUUID(),prior=randomUUID()
  const dir=path.join(state.root,'Mods')
  await fs.ensureDir(dir)
  await fs.ensureDir(path.join(state.root,'me3p'))
  try{
    expect(await watch('watch-inventory','bad')).toMatchObject({success:false})
    expect(await watch('watch-inventory',prior)).toMatchObject({success:true})
    const result=await watch('watch-inventory',token)
    expect(result.success).toBe(true)
    await watch('unwatch-inventory',prior)
    expect(owner.listenerCount('destroyed')).toBe(1)
    await fs.outputFile(path.join(dir,'sample.dll'),'placeholder')
    await vi.waitFor(()=>expect(events).toContainEqual(['inventory:change',token,true]),{timeout:2800})
    expect(events.every(e=>e[1]===token)).toBe(true)
    owner.emit('did-start-loading')
    expect(owner.listenerCount('destroyed')).toBe(0)
  }finally{await watch('unwatch-inventory',token);owner.emit('destroyed')}
})

it('lets the user switch games during a slow cover request and rejects stale or unregistered cover actions', async () => {
  expect((await invoke('games:select', 'nightreign')).success).toBe(true)
  await fs.writeJson(path.join(state.root, 'manager-preferences.json'), { steamPath: null })
  const library = await import('../src/main/utils/steamLibrary')
  let release!: (steamDir: string) => void
  const lookup = new Promise<string>(resolve => { release = resolve })
  const root = vi.spyOn(library, 'steamRoot').mockImplementation(() => lookup)
  const call = (game: string, ...args: unknown[]) => invoke('games:invoke', game, 'game:cover', args)
  const pending = call('nightreign', 'read')
  try {
    await vi.waitFor(() => expect(root).toHaveBeenCalledTimes(1))
    const selected = await invoke('games:select', 'elden-ring')
    expect(selected).toMatchObject({ success: true, data: { activeGameId: 'elden-ring' } })
    expect(await call('nightreign', 'reset')).toMatchObject({ success: false })
    expect(await call('elden-ring', 'thumbnail', 'https://example.org/other.jpg')).toMatchObject({ success: false })
    expect(await call('elden-ring', 'open', '../secret')).toMatchObject({ success: false })
    expect(root).toHaveBeenCalledTimes(1)
  } finally {
    release(path.join(state.root, 'Steam'))
    root.mockRestore()
  }
  expect(await pending).toMatchObject({ success: true, data: null })
})
