import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
const state = vi.hoisted(() => ({
  root: '',
  failTarget: '',
  differentDrive: false,
  choice: [] as string[],
  exportPath: '',
  spawnOutcome: 'blocked',
  launches: [] as any[],
  handlers: new Map<string, (...args: any[]) => any>(),
}))
vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') },
  ipcMain: { handle: (name: string, fn: any) => state.handlers.set(name, fn), on: () => {} },
  dialog: {
    showOpenDialog: async () => ({ canceled: !state.choice.length, filePaths: state.choice }),
    showSaveDialog: async () => ({ canceled: !state.exportPath, filePath: state.exportPath }),
  },
  shell: {},
}))
vi.mock('child_process', async () => {
  const { promisify } = await import('node:util')
  const blocked = () => {
    throw new Error('Fixture execution prohibited')
  }
  const { EventEmitter } = await import('node:events')
  const spawn = (command: string, args: string[], options: unknown) => {
    if (state.spawnOutcome === 'blocked') return blocked()
    const child = Object.assign(new EventEmitter(), { unref: () => {} })
    state.launches.push({ command, args, options, child })
    queueMicrotask(() =>
      state.spawnOutcome === 'error' ? child.emit('error', new Error('spawn denied')) : child.emit('spawn')
    )
    return child
  }
  return { exec: Object.assign(blocked, { [promisify.custom]: async () => blocked() }), spawn, execSync: blocked }
})
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('node:module')
  const actual = createRequire(import.meta.url)('fs-extra')
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (
        state.differentDrive &&
        path.basename(from) === 'mods' &&
        path.basename(path.dirname(to)) === 'profile-mods'
      ) {
        throw Object.assign(new Error('Different drives'), { code: 'EXDEV' })
      }
      if (to === state.failTarget) throw new Error('replacement denied')
      return actual.rename(from, to)
    },
  }
})
import { runForGame } from '../src/main/utils/gameContext'
import { ensureGameProfile, saveGameMods, readGameModsState } from '../src/main/utils/gameProfile'
import { getModsDir, getMe3ConfigTomlPath } from '../src/main/utils/paths'
import { scanModsDirectory } from '../src/main/utils/modManager'
import { buildGameLaunch } from '../src/main/utils/gameLaunch'
import { parseProfile } from '../src/main/utils/profileCodec'
import { registerIpcHandlers } from '../src/main/ipcHandlers'
const invoke = (channel: string, ...args: unknown[]) => state.handlers.get(channel)!({}, ...args)
beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-chain-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
  state.choice = []
  state.exportPath = ''
  state.failTarget = ''
  state.differentDrive = false
  state.spawnOutcome = 'blocked'
  state.launches = []
  state.handlers.clear()
  registerIpcHandlers(null)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await fs.remove(state.root)
})

import { exportInterchange } from '../src/main/utils/profileCodec'
import {
  installMod,
  installedMods,
  restoreInstalled,
  removeInstalled,
  setDownloads,
  downloads,
} from '../src/main/utils/modLibrary'
import { appendShortcut } from '../src/main/utils/steamLibrary'
import { GAME_DEFINITIONS } from '../src/shared/games'
const game = 'sekiro' as const
const inGame = <T>(work: () => T) => runForGame(game, work)
const call = async (channel: string, ...args: unknown[]) => {
  const r = await invoke('games:invoke', game, channel, args)
  expect(r.success, r.error).toBe(true)
  return r
}
const ready = async () => {
  expect((await invoke('games:select', game)).success).toBe(true)
  await inGame(ensureGameProfile)
}
const nativeEntry = (p: string, enabled = true) => ({ path: p, enabled, isExternal: false })
const pkgEntry = (id: string, enabled = true) => ({ id, source: id, enabled, isExternal: false })
const confirmed = async () => true
const modFile = (p: string) => path.join(getModsDir(), p)
const incoming = async (dir: string, parts: string[]) => {
  const source = path.join(state.root, 'inbox', dir)
  for (const p of parts) await fs.outputFile(path.join(source, p), 'test-data')
  return source
}

it.each(GAME_DEFINITIONS)(
  'scans $id without activating new files, modifying the profile or claiming to save',
  async (g) => {
    await invoke('games:select', g.id)
    await runForGame(g.id, async () => {
      const ipc = (method: string) => invoke('games:invoke', g.id, method, [])
      await ipc('game:workspace')
      await installMod(await incoming('Sample', ['parts/test.dcx', 'plugin.dll']), undefined, confirmed)
      const before = await fs.readFile(getMe3ConfigTomlPath(), 'utf8').catch(() => null)
      expect((await ipc('mods:scan')).mods[0].enabled).toBe(false)
      expect((await ipc('mods:scan-natives')).natives[0].enabled).toBe(false)
      expect(await fs.readFile(getMe3ConfigTomlPath(), 'utf8').catch(() => null)).toEqual(before)
    })
  }
)
it('retains the enabled state and initializer of an exact DLL path even with a duplicate basename', async () => {
  await ready()
  await inGame(async () => {
    for (const dir of ['A', 'B']) await installMod(await incoming(dir, ['plugin.dll']), undefined, confirmed)
    const natives = [
      { ...nativeEntry('A/plugin.dll', false), initializerDelayMs: 25 },
      { ...nativeEntry('B/plugin.dll'), initializerDelayMs: 300 },
    ]
    await call('mods:save-config', { mods: [], natives })
    expect((await call('mods:scan-natives')).natives).toMatchObject(natives)
    expect((await readGameModsState()).natives).toEqual(natives)
  })
})
it('does not lose external registrations when installing local files with the same name', async () => {
  await ready()
  await inGame(async () => {
    const external = path.join(state.root, 'other', 'Shared')
    const dll = path.join(external, 'base.dll')
    await fs.outputFile(dll, 'test')
    await fs.outputFile(path.join(external, 'regulation.bin'), 'test')
    state.choice = [external]
    await call('mods:add-external')
    state.choice = [dll]
    await call('mods:add-native')
    await installMod(await incoming('Shared', ['regulation.bin', 'base.dll']), undefined, confirmed)
    const { packages, natives } = await scanModsDirectory()
    expect(packages).toHaveLength(2)
    expect(new Set(packages.map((item) => item.id)).size).toBe(2)
    expect(natives).toHaveLength(2)
    expect(natives.find((n) => !n.isExternal)?.enabled).toBe(false)
    await call('mods:save-config', { mods: packages, natives })
    const registry = await fs.readJson(modFile('external_mods.json'))
    expect(registry.packages.Shared).toBe(external)
    expect(registry.natives['base.dll']).toBe(dll)
  })
})
it('keeps preset order and computes file conflicts from the active order and load rules', async () => {
  await ready()
  await inGame(async () => {
    for (const id of ['A', 'B']) await fs.outputFile(modFile(id + '/parts/test.dcx'), 'fixture')
    const order = [pkgEntry('B'), { ...pkgEntry('A'), loadAfter: [{ id: 'B' }] }]
    const id = (
      await call('game:presets-write', {
        id: null,
        name: 'Order',
        description: '',
        state: { packages: order, natives: [] },
      })
    ).data.id
    await call('game:presets-apply', id)
    // A loads after B and therefore supplies the final file in ME3 0.14.
    expect((await call('mods:scan-conflicts')).result.conflicts[0].winningModName).toBe('A')
    expect((await call('mods:scan')).mods.map((p: any) => p.id)).toEqual(['B', 'A'])
    expect((await call('game:presets-editor', id)).data.matchesActiveProfile).toBe(true)
    await saveGameMods([...order].reverse(), [])
    expect((await call('mods:scan-conflicts')).result.conflicts[0].winningModName).toBe('A')
  })
})
it('exports v2 without dotted table identifiers and keeps the identities of package and DLL dependencies', () => {
  const doc = parseProfile(
    '[[packages]]\nid="Armor.2"\npath="folder"\n[[packages]]\nid="B"\npath="B"\nload_after=[{id="Armor.2"}]\n[[natives]]\npath="fx/plugin.dll"\n[[natives]]\npath="fx/extra.dll"\nload_after=[{id="plugin.dll"}]',
    game
  )
  const output = exportInterchange(doc, game)
  expect(output).not.toMatch(/mods\."[^"]*\.[^"]*"/)
  const restored = parseProfile(output, game)
  expect(restored.packages).toEqual(doc.packages)
  expect(restored.natives[1].load_after[0].id).toBe('plugin.dll')
})
it.each(GAME_DEFINITIONS)('imports me3-manager filename dependencies in v2 for $id', (g) => {
  const doc = parseProfile(
    'profileVersion="v2"\n[game]\nlaunch="' +
      g.profileGame +
      '"\n[mods]\none={path="fx/one.dll",initializer.delay.ms=150}\ntwo={path="fx/two.dll",enabled=false,load_after=[{id="one.dll",optional=false}]}',
    g.id
  )
  expect(doc.natives[0].initializer.delay.ms).toBe(150)
  expect(doc.natives[1].load_after[0].id).toBe('one.dll')
})
it('resolves installed Nightreign files correctly in default, duplicates and exports', async () => {
  expect((await invoke('games:select', 'nightreign')).success).toBe(true)
  const ipc = async (method: string, ...args: unknown[]) => {
    const r = await invoke('games:invoke', 'nightreign', method, args)
    expect(r.success, r.error).toBe(true)
    return r.data
  }
  await installMod(await incoming('Mix', ['parts/data.dcx', 'plugin.dll']), undefined, confirmed)
  await ipc('mods:save-config', { mods: [pkgEntry('Mix')], natives: [nativeEntry('Mix/plugin.dll')] })
  for (const format of ['v1', 'v2', 'copy', 'default']) {
    let file = getMe3ConfigTomlPath()
    if (format === 'copy') file = (await ipc('game:profiles-copy', 'default', 'Copy')).path
    else if (format !== 'default') {
      state.exportPath = path.join(state.root, 'export', format + '.me3')
      file = (await ipc('game:profiles-export', 'default', format)).path
    }
    const doc = parseProfile(await fs.readFile(file, 'utf8'), 'nightreign')
    expect(path.resolve(path.dirname(file), doc.packages[0].path)).toBe(modFile('Mix'))
    expect(path.resolve(path.dirname(file), doc.natives[0].path)).toBe(modFile('Mix/plugin.dll'))
  }
})
it('updates and restores renamed DLL references in active, inactive profiles and presets', async () => {
  await ready()
  await inGame(async () => {
    await installMod(await incoming('Tool', ['old.dll']), undefined, confirmed)
    await saveGameMods([], [{ ...nativeEntry('Tool/old.dll'), initializerDelayMs: 350 }])
    const preset = (await call('game:presets-save', 'Plugin')).data.id
    const other = (await call('game:profiles-copy', 'default', 'Alternate')).data.id
    await call('game:profiles-activate', other)
    const check = async (name: string) => {
      expect((await readGameModsState()).natives[0]).toMatchObject({
        path: 'Tool/' + name,
        enabled: true,
        initializerDelayMs: 350,
      })
      expect((await call('game:presets-editor', preset)).data.matchesActiveProfile).toBe(true)
    }
    await installMod(await incoming('Next', ['new.dll']), 'Tool', confirmed)
    await check('new.dll')
    await call('game:profiles-activate', 'default')
    await check('new.dll')
    const [b] = (await installedMods()).backups
    await restoreInstalled(b.id, b.name)
    await check('old.dll')
    await call('game:profiles-activate', other)
    await check('old.dll')
    await expect(removeInstalled('Tool')).rejects.toThrow('Disable')
  })
})
it('rejects config-only folders and ambiguous DLL alternatives', async () => {
  await expect(installMod(await incoming('Only', ['config.ini']), undefined, confirmed)).rejects.toThrow()
  await expect(
    installMod(
      await incoming('Var', ['a/A.dll', 'a/parts/a.dcx', 'b/B.dll', 'b/parts/a.dcx']),
      undefined,
      confirmed
    )
  ).rejects.toThrow()
})
it('does not mark an incomplete, paused archive ready for installation', async () => {
  const folder = await incoming('Downloads', ['paused.zip'])
  const file = path.join(folder, 'paused.zip')
  await fs.utimes(file, new Date(0), new Date(0))
  await setDownloads(folder)
  expect((await downloads()).files).toHaveLength(0)
})
it('avoids Steam appid collisions for same-name profiles', () => {
  const options = (profile: string) => ({
    name: 'Nmodm · SEKIRO · Test',
    executable: 'D:\\Games\\me3.exe',
    args: buildGameLaunch(game, profile, null, 'steam'),
    cwd: path.dirname(profile),
  })
  const vdf = appendShortcut(appendShortcut(null, options('D:\\A.me3')), options('D:\\B.me3'))!
  const tag = Buffer.from('\x02appid\x00')
  const ids = []
  let i = 0
  while ((i = vdf.indexOf(tag, i)) >= 0) {
    i += tag.length
    ids.push(vdf.readUInt32LE(i))
  }
  expect(new Set(ids).size).toBe(2)
})

const manage = async (...args: unknown[]) => (await call('game:manager', ...args)).data
const rejected = async (...args: unknown[]) =>
  expect(await invoke('games:invoke', game, 'game:manager', args)).toMatchObject({ success: false })
it('creates a separate custom workspace and removes the entry without deleting files', async () => {
  await ready()
  const options = {
    name: 'My Sekiro',
    baseGame: game,
    modsDir: 'CustomMods',
    profileFile: 'sandbox.me3',
    executable: 'My Game.exe',
  }
  const games = (await call('game:catalog', 'add', options)).data
  const added = games.customGames[0]
  expect(added).toMatchObject({ profileGame: 'sekiro', capabilities: { legacyOperations: false } })
  expect(await invoke('games:select', added.id)).toMatchObject({ success: true })
  const workspace = (await invoke('games:invoke', added.id, 'game:workspace', [])).data
  expect(path.basename(workspace.modsPath)).toBe('CustomMods')
  expect(path.basename(workspace.profilePath)).toBe('sandbox.me3')
  await runForGame(added.id, () => saveGameMods([pkgEntry('Map')], []))
  expect(await fs.readFile(workspace.profilePath, 'utf8')).toContain('CustomMods/Map')
  expect(await invoke('games:invoke', added.id, 'game:catalog', ['remove', added.id])).toMatchObject({
    success: false,
  })
  await ready()
  expect((await call('game:catalog', 'remove', added.id)).data.customGames).toEqual([])
  expect(await fs.pathExists(workspace.profilePath)).toBe(true)
  expect(await invoke('games:select', added.id)).toMatchObject({ success: false })
})
it.each([
  { profileFile: '../a.me3' },
  { modsDir: 'PROFILES' },
  { executable: '../bad.exe' },
  { cliId: '--fake' },
  { nexus: 'foo/other' },
])('rejects unsafe custom game fields %o', async (fields) => {
  await ready()
  const result = await invoke('games:invoke', game, 'game:catalog', [
    'add',
    { name: 'New', baseGame: game, ...fields },
  ])
  expect(result.success).toBe(false)
})
it('resets the game path independently of hidden games and restores built-ins', async () => {
  await ready()
  const exe = path.join(state.root, 'sekiro.exe')
  await fs.writeFile(exe, 'test')
  await invoke('games:save-path', game, exe)
  expect((await invoke('games:save-path', game, null)).data.installations.sekiro.executablePath).toBeNull()
  expect((await call('game:catalog', 'remove', 'ds3')).data.visibleGames).not.toContain('ds3')
  expect((await call('game:catalog', 'restore')).data.visibleGames).toContain('ds3')
})
it('uses isolated roots, backups, duplicated profiles and presets without crossing directories', async () => {
  await ready()
  const original = (await manage('inventory')).modsPath
  const profile = (await call('game:profiles-create', 'Isolated')).data
  const root = path.join(state.root, 'Separate mods')
  await fs.ensureDir(root)
  state.choice = [root]
  await manage('profile-folder', profile.id)
  await call('game:profiles-activate', profile.id)
  expect((await manage('inventory')).modsPath).toBe(root)
  await inGame(async () => {
    const source = await incoming('Custom', ['parts/test.dcx'])
    await installMod(source, undefined, confirmed)
    await installMod(source, undefined, confirmed)
    expect((await installedMods()).backups.length).toBe(1)
    await saveGameMods([pkgEntry('Custom')], [])
  })
  const preset = (await call('game:presets-save', 'Isolated preset')).data
  const copy = (await call('game:profiles-copy', profile.id, 'Copy')).data
  expect(copy.modsPath).toBe(root)
  await call('game:profiles-activate', 'default')
  expect((await inGame(installedMods)).backups.length).toBe(0)
  expect((await invoke('games:invoke', game, 'game:presets-apply', [preset.id])).success).toBe(false)
  await call('game:profiles-activate', profile.id)
  await manage('profile-reset', profile.id)
  const current = await manage('inventory')
  expect(current.modsPath).toBe(original)
  expect(current.packages[0]).toMatchObject({ isExternal: true, source: path.join(root, 'Custom') })
  expect(await fs.pathExists(path.join(root, 'Custom', 'parts/test.dcx'))).toBe(true)
})
it('previews advanced edits, detects stale versions, keeps a backup and compares options', async () => {
  await ready()
  const profile = (await call('game:profiles-create', 'Changes')).data
  const a = await manage('profile', profile.id)
  const options = {
    savefile: 'test.sl2',
    mem_patch: true,
    mem_patch_heap_size: 8192,
    debug_properties: { foo: false },
  }
  const preview = await manage('profile-preview', profile.id, a.version, options)
  expect(preview.options).toMatchObject(options)
  expect(await fs.readFile(profile.path, 'utf8')).toBe(a.content)
  await rejected('profile-save', profile.id, a.version, '[invalid')
  await rejected('profile-save', profile.id, a.version, 'supports=[{game="eldenring"}]')
  await rejected('profile-save', profile.id, a.version, { savefile: '../wrong' })
  await rejected(
    'profile-save',
    profile.id,
    a.version,
    'packages=[{id="a",path="x",load_after=[{id="b"}]},{id="b",path="y",load_after=[{id="a"}]}]'
  )
  const b = await manage('profile-save', profile.id, a.version, options)
  expect(await fs.readFile(profile.path + '.bak', 'utf8')).toBe(a.content)
  await rejected('profile-save', profile.id, a.version, { mem_patch: false })
  expect(await fs.readFile(profile.path, 'utf8')).toBe(b.content)
  expect((await manage('profile-compare', 'default', profile.id)).map((d: any) => d.key)).toContain('savefile')
  await rejected('profile-save', 'default', a.version, options)
})
it('rejects buffered edits after a profile switch or an external TOML change', async () => {
  await ready()
  const first = await manage('inventory')
  const second = (await call('game:profiles-create', 'Second')).data
  await call('game:profiles-activate', second.id)
  await rejected('inventory-save', first.revision, { packages: [pkgEntry('no')], natives: [] })
  const current = await manage('inventory')
  await fs.appendFile(second.path, '\n# manual\n')
  expect(await manage('inventory-stamp')).not.toBe(current.stamp)
  await rejected('inventory-save', current.revision, { packages: [], natives: [] })
  expect(await fs.readFile(second.path, 'utf8')).toContain('# manual')
})

import { getModConfig, saveModConfig, mergeConfiguration } from '../src/main/utils/modFiles'
import { renameInstalled } from '../src/main/utils/modLibrary'
import { runJob, controlJob, askJob } from '../src/main/utils/managerJobs'
it('selects one variant, detects deep subpackages and excludes settings-only wrappers', async () => {
  await ready()
  await inGame(async () => {
    const source = await incoming('Color', ['blue/parts/a.dcx', 'red/parts/a.dcx', 'mod/config.ini'])
    let choices: string[] = []
    const plan = await installMod(source, undefined, confirmed, undefined, {
      choose: async (names) => {
        choices = names
        return names.indexOf('red')
      },
    })
    expect(choices.sort()).toEqual(['blue', 'red'])
    expect(plan?.kind).toBe('folder')
    expect(await fs.pathExists(modFile('Color/parts/a.dcx'))).toBe(true)
    await fs.outputFile(modFile('Nested/1/2/3/Plugin.dll'), 'test')
    await fs.outputFile(modFile('Nested/1/2/3/parts/a.dcx'), 'test')
    const scan = await scanModsDirectory()
    expect(scan.packages.some((e) => e.source === 'Nested/1/2/3')).toBe(true)
    expect(scan.natives.some((e) => e.path === 'Nested/1/2/3/Plugin.dll')).toBe(true)
  })
})
it('renames folders and updates dependent profiles, native references, IDs and JSON presets atomically', async () => {
  await ready()
  await inGame(async () => {
    await installMod(await incoming('Before', ['parts/x.dcx', 'a.dll']), undefined, confirmed)
    await saveGameMods([pkgEntry('Before')], [nativeEntry('Before/a.dll')])
    const preset = (await call('game:presets-save', 'A')).data
    const copy = (await call('game:profiles-copy', 'default', 'Copy')).data
    state.failTarget = copy.path
    await expect(renameInstalled('Before', 'After')).rejects.toThrow()
    state.failTarget = ''
    expect(await fs.pathExists(modFile('Before/a.dll'))).toBe(true)
    expect((await readGameModsState()).packages[0].source).toBe('Before')
    await renameInstalled('Before', 'After')
    expect((await readGameModsState()).packages[0]).toMatchObject({ id: 'After', source: 'After' })
    expect((await call('game:presets-editor', preset.id)).data.state.natives[0].path).toBe('After/a.dll')
    await call('game:profiles-activate', copy.id)
    expect((await readGameModsState()).natives[0].path).toBe('After/a.dll')
  })
})
it('merges user settings into new defaults, saves UTF8 with backup and rejects stale or escaped edits', async () => {
  await ready()
  await inGame(async () => {
    const source = await incoming('Tweak', ['plugin.dll'])
    const file = path.join(source, 'config.ini')
    await fs.writeFile(file, '[Test]\r\nVal=10\r\n')
    await installMod(source, undefined, confirmed)
    await fs.writeFile(file, '[Test]\r\nVal = 1 ; new\r\nOther=20\r\n')
    const plan = await installMod(source, undefined, confirmed, undefined, { merge: async () => true })
    expect(plan?.merged).toBe(1)
    const data = await getModConfig('Tweak/config.ini')
    expect(data.content).toBe('[Test]\r\nVal = 10 ; new\r\nOther=20\r\n')
    await saveModConfig('Tweak/config.ini', data.version, 'a=4\n')
    expect(await fs.readFile(modFile('Tweak/config.ini.nmodm.bak'), 'utf8')).toBe(data.content)
    await expect(saveModConfig('Tweak/config.ini', data.version, 'b')).rejects.toThrow()
    for (const bad of ['Tweak/../config.ini', 'Tweak/plugin.dll', 'Tweak/config.ini:evil', 'external_mods.json'])
      await expect(getModConfig(bad)).rejects.toThrow()
  })
  expect(JSON.parse(mergeConfiguration('a.json', '{"cfg":{"value":1}}', '{"cfg":{"value":2,"new":0}}'))).toEqual({
    cfg: { value: 1, new: 0 },
  })
  expect(mergeConfiguration('a.toml', 'a=6', 'a=8\nb=2')).toContain('a = 6')
})
it('bundles loose assets and supports task cancellation without publishing staged files', async () => {
  await ready()
  await inGame(async () => {
    const source = await incoming('Assets', ['regulation.bin', 'plugin.dll'])
    const group = ['regulation.bin', 'plugin.dll'].map((name) => path.join(source, name))
    await installMod(group[0], undefined, confirmed, undefined, { group, suggestedName: 'Bundle' })
    expect((await installedMods()).installed).toEqual([{ name: 'Bundle', kind: 'mixed' }])
    const owner = {},
      token = 'test-fixture'
    const running = runJob(token, owner, () =>
      installMod(source, undefined, async () => (await askJob('install', '', ['yes'])) === 0)
    )
    await vi.waitFor(() => expect(controlJob(game, token, owner, 'poll')?.question?.title).toBe('install'))
    expect(controlJob(game, token, {}, 'cancel')).toBeNull()
    controlJob(game, token, owner, 'cancel')
    expect(await running).toBeNull()
    expect(await fs.pathExists(modFile('Assets'))).toBe(false)
  })
})

import { exportBundle, importBundle, importDocument } from '../src/main/utils/profileBundles'
import { profileRequirements, parseImportedProfile } from '../src/main/utils/profileDependencies'
import { createHash } from 'node:crypto'
import * as http from '../src/main/utils/boundedHttps'
import { communityEntries, communityCatalog, importCommunity } from '../src/main/utils/community'
it.each([false, true])(
  'packs and reopens isolated ZIP profiles and excludes external paths and backups, v2=%s',
  async (v2) => {
    await ready()
    await inGame(async () => {
      await fs.outputFile(modFile('Armor/parts/1.dcx'), 'real bytes')
      await fs.outputFile(modFile('Armor/user.ini.nmodm.bak'), 'private')
      await fs.outputFile(modFile('test/a.dll'), 'dll')
      await fs.outputFile(modFile('test/a.ini'), 'config')
      const outside = await incoming('Outside', ['parts/test.dcx'])
      await saveGameMods(
        [pkgEntry('Armor'), { ...pkgEntry('Outside'), isExternal: true, source: outside }],
        [nativeEntry('test/a.dll')]
      )
      const dest = path.join(state.root, 'Pack.zip')
      const plan = await exportBundle('default', dest, v2, confirmed)
      expect(plan).toMatchObject({ files: 3, skipped: ['Outside'] })
      const imported = await importBundle(dest, async () => 'new')
      expect(imported?.active).toBe(false)
      expect(await fs.readFile(path.join(imported!.modsPath!, 'Armor/parts/1.dcx'), 'utf8')).toEqual('real bytes')
      expect(await fs.readFile(path.join(imported!.modsPath!, 'test/a.ini'), 'utf8')).toEqual('config')
      expect(await fs.readFile(imported!.path, 'utf8')).not.toContain('Outside')
      await call('game:profiles-activate', imported!.id)
      expect((await scanModsDirectory()).natives[0]).toMatchObject({
        isExternal: false,
        enabled: true,
        path: 'test/a.dll',
      })
    })
  }
)
it.each([false, true])(
  'detects profile ZIPs dropped into Mods before treating mods/ as an asset wrapper, cross volume=%s',
  async (crossVolume) => {
    await ready()
    await inGame(async () => {
      await fs.outputFile(modFile('TypeA/parts/hat.dcx'), 'Blue')
      await saveGameMods([pkgEntry('TypeA')], [])
      const dest = path.join(state.root, 'Starter.zip')
      await exportBundle('default', dest, false, confirmed)
      const saved = await fs.readFile(getMe3ConfigTomlPath())
      state.differentDrive = crossVolume
      const confirmMod = vi.fn(confirmed)
      const read = (file: string) => importDocument(file, 'Starter', async () => 'new', true)
      await expect(installMod(dest, 'TypeA', confirmMod, undefined, { importProfile: read })).rejects.toThrow(
        /profile/i
      )
      expect(
        await installMod(dest, undefined, confirmMod, undefined, { importProfile: async () => null })
      ).toBeNull()
      const imported = await installMod(dest, undefined, confirmMod, undefined, { importProfile: read })
      expect(imported?.profile).toMatchObject({ name: 'Starter', active: false })
      expect(await fs.readFile(path.join(imported!.profile!.modsPath!, 'TypeA/parts/hat.dcx'), 'utf8')).toBe('Blue')
      expect(await fs.readFile(getMe3ConfigTomlPath())).toEqual(saved)
      expect(await fs.pathExists(modFile('Starter'))).toBe(false)
      expect(confirmMod).not.toHaveBeenCalled()
      expect(await fs.pathExists(dest)).toBe(true)
    })
  }
)
it('keeps multiple Nexus dependencies distinct and disables unmatched entries', async () => {
  await ready()
  await inGame(async () => {
    const link = 'https://www.nexusmods.com/sekiro/mods/104'
    const content =
      '[[packages]]\nnexus_link="' +
      link +
      '"\ninstall_name="Main"\n[[packages]]\nnexus_link="' +
      link +
      '"\ninstall_name="Models"'
    const parsed = parseImportedProfile(content)
    expect(new Set(parsed.packages.map((p: any) => p.path)).size).toBe(2)
    expect(parsed.packages.every((p: any) => p.enabled === false)).toBe(true)
    expect(profileRequirements(parsed).map((p) => p.name)).toEqual(['Main', 'Models'])
    expect(() => parseImportedProfile(content.replace('sekiro', 'other'))).toThrow()
  })
})
it('loads the exact catalog blob without a second network host or trusting mismatched data', async () => {
  await ready()
  await inGame(async () => {
    const bytes = Buffer.from(
      'profileVersion="v1"\nstart_online=true\n[[packages]]\nnexus_link="https://www.nexusmods.com/sekiro/mods/52"\n'
    )
    const sha = createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex')
    const entry = { type: 'blob', path: 'contents/sekiro/One + Two.me3', sha, size: bytes.length }
    const tree = vi.spyOn(http, 'getHttpsJson').mockResolvedValue({
      sha: 'a'.repeat(40),
      tree: [null, entry, { ...entry, sha: '../malformed' }, { ...entry, mode: '120000' }],
    })
    const fetch = vi
      .spyOn(http, 'downloadHttpsFile')
      .mockImplementation(async (_url, file) => fs.writeFile(file, bytes))
    try {
      const data = await communityCatalog(true)
      expect(data.entries.map((e) => e.name)).toEqual(['One + Two'])
      const choose = vi.fn(async () => 'new' as const)
      await expect(importCommunity(entry.path, 'b'.repeat(40), choose)).rejects.toThrow(/refresh/i)
      expect(fetch).not.toHaveBeenCalled()
      fetch.mockImplementationOnce(async (_url, file) => fs.writeFile(file, Buffer.alloc(bytes.length, 65)))
      await expect(importCommunity(entry.path, data.revision, choose)).rejects.toThrow(/catalog/i)
      expect(choose).not.toHaveBeenCalled()
      const result = await importCommunity(entry.path, data.revision, choose)
      expect(fetch).toHaveBeenLastCalledWith(
        'https://api.github.com/repos/me3-manager/me3-profiles/git/blobs/' + sha,
        expect.any(String),
        bytes.length,
        15000,
        expect.objectContaining({ Accept: 'application/vnd.github.raw+json' })
      )
      expect(choose).toHaveBeenCalledWith(expect.objectContaining({ unresolved: 1, online: true }))
      expect(result?.active).toBe(false)
      const doc = parseProfile(await fs.readFile(result!.path, 'utf8'), game)
      expect(doc.start_online).toBe(false)
      expect(doc.packages[0]).toMatchObject({ enabled: false, nmodm_pending: true })
      const entries = await fs.readdir(path.join(state.root, 'Games', game))
      expect(entries.filter((x) => x.startsWith('.community-'))).toEqual([])
    } finally {
      fetch.mockRestore()
      tree.mockRestore()
    }
  })
})
it('filters untrusted paths, wrong games and empty placeholders in the community tree', () => {
  const entries = communityEntries(
    {
      sha: 'a'.repeat(40),
      tree: [
        'sekiro/Pack.mE3',
        'ds3/Not.me3',
        'sekiro/../wrong.me3',
        'sekiro/Folder/Group.me3',
        'sekiro/Folder/Hook.py',
        'sekiro/Placeholder.me3',
      ].map((file, index) => ({
        type: 'blob',
        sha: 'b'.repeat(40),
        path: 'contents/' + file,
        size: index === 5 ? 0 : 50,
      })),
    },
    'sekiro'
  ).entries
  expect(entries.map((e) => e.name)).toEqual(['Pack', 'Group'])
  expect(entries[1].script).toBe(true)
})

it('binds pending Nexus DLLs and commits prompt values only to the selected configuration', async () => {
  await ready()
  const source = path.join(state.root, 'Community.me3')
  await fs.writeFile(
    source,
    '[[natives]]\nnexus_link="https://www.nexusmods.com/sekiro/mods/12"\nconfig="settings.ini"\n[natives.config_overrides]\nplay.speed = 3\n[[natives.user_prompts]]\nkey="play.name"\nrequired=true'
  )
  state.choice = [source]
  const item = (await call('game:profiles-import')).data
  await call('game:profiles-activate', item.id)
  await inGame(async () => {
    await fs.outputFile(modFile('Pack/mod.dll'), 'fixture')
    const settings = modFile('Pack/settings.ini')
    await fs.outputFile(settings, '[play]\r\nspeed = 1 ; comment\r\n')
    const data = await manage('requirements', item.id)
    expect(data.rows).toMatchObject([{ pending: true, id: '12' }])
    const config = (await call('game:library', 'config', 'Pack/settings.ini')).data
    const payload = {
      section: 'natives',
      index: 0,
      version: data.version,
      location: 'Pack/mod.dll',
      config: 'Pack/settings.ini',
      configVersion: config.version,
      answers: { 'play.name': 'fixture player' },
    }
    await rejected('bind', item.id, { ...payload, config: 'Other/settings.ini' })
    await rejected('bind', item.id, { ...payload, answers: {} })
    state.failTarget = item.path
    await rejected('bind', item.id, payload)
    state.failTarget = ''
    expect(await fs.readFile(settings, 'utf8')).toBe(config.content)
    expect(await manage('bind', item.id, payload)).toBe(true)
    const content = await fs.readFile(settings, 'utf8')
    expect(content).toContain('speed = 3 ; comment')
    expect(content).toContain('name=fixture player')
    expect(await fs.readFile(item.path, 'utf8')).not.toContain('fixture player')
    expect((await scanModsDirectory()).natives[0]).toMatchObject({ enabled: true, path: 'Pack/mod.dll' })
  })
})

import { launchArguments, setPreferences } from '../src/main/utils/managerSettings'
it('validates selected tool paths, scopes game options, and writes Steam changes to a runtime copy only', async () => {
  await ready()
  const options = path.join(state.root, 'base options.toml')
  await fs.outputFile(options, '[example]\na = 123')
  await rejected('preferences', 'manager', { zoom: 600 })
  await rejected('preferences', 'launch', { config: options })
  await rejected('preferences', 'manager', { source: 'custom' })
  state.choice = [options]
  await manage('settings-browse', 'config')
  const dir = path.join(state.root, 'Steam')
  await fs.outputFile(path.join(dir, 'steam.exe'), 'fixture')
  state.choice = [dir]
  await manage('settings-browse', 'steamPath')
  await manage('preferences', 'launch', { showLogos: true, diagnostics: true, noBootBoost: true })
  const args = await inGame(() => launchArguments(['launch', '--game', 'sekiro', '-d']))
  expect(args[0]).toBe('--config-file')
  expect(args.slice(2)).toEqual(['launch', '--game', 'sekiro', '-d', '--no-boot-boost', '--show-logos'])
  const saved = await fs.readFile(args[1], 'utf8')
  expect(saved).toContain('steam_dir')
  expect(saved).toContain('a = 123')
  expect(await fs.readFile(options, 'utf8')).toBe('[example]\na = 123')
  await runForGame('ds3', async () => {
    await setPreferences('manager', { steamPath: null })
    expect(await launchArguments(['launch', '--game', 'ds3'])).toEqual(['launch', '--game', 'ds3'])
  })
})

it('uses the same nested package rules when listing, renaming, removing and restoring', async () => {
  await ready()
  await inGame(async () => {
    const root = getModsDir()
    await fs.outputFile(path.join(root, 'Pack', 'Nested', 'chr', 'a.bnd'), 'asset')
    expect((await installedMods()).installed).toContainEqual({ name: 'Pack', kind: 'folder' })
    await renameInstalled('Pack', 'Moved')
    await removeInstalled('Moved')
    const record = (await installedMods()).backups.find((row) => row.name === 'Moved')!
    expect(record).toBeTruthy()
    await restoreInstalled(record.id, record.name)
    expect(await fs.readFile(path.join(root, 'Moved', 'Nested', 'chr', 'a.bnd'), 'utf8')).toBe('asset')
    await fs.outputFile(path.join(root, 'Unknown', 'Notes', 'a.txt'), 'unrelated')
    await expect(removeInstalled('Unknown')).rejects.toThrow()
    expect(await fs.pathExists(path.join(root, 'Unknown', 'Notes', 'a.txt'))).toBe(true)
  })
})

it('binds scaling edits to the active Nightreign folder and refuses versions copied from another root', async () => {
  expect((await invoke('games:select', 'nightreign')).success).toBe(true)
  const mods = path.join(state.root, 'CustomNR')
  const file = 'SeamlessCoop/nrsc_settings.ini'
  const content = '[UI]\nhealth_scaling=4\n[SCALING]\nhealth_scaling=40\n[OTHER]\ndamage_scaling=0\n'
  const normal = path.join(state.root, 'Mods', file)
  const custom = path.join(mods, file)
  await fs.outputFile(normal, content)
  await fs.outputFile(custom, content)
  const old = await invoke('mods:load-nrsc-settings')
  expect(old.settings).toMatchObject({ healthScaling: 40, damageScaling: 100 })
  const scoped = async (channel: string, ...args: unknown[]) => {
    const result = await invoke('games:invoke', 'nightreign', channel, args)
    expect(result.success, result.error).toBe(true)
    return result.data
  }
  const profile = await scoped('game:profiles-create', 'New root')
  state.choice = [mods]
  await scoped('game:manager', 'profile-folder', profile.id)
  await scoped('game:profiles-activate', profile.id)
  const data = { ...old.settings, healthScaling: 77 }
  expect((await invoke('mods:save-nrsc-settings', { ...data, version: old.version })).success).toBe(false)
  const current = await invoke('mods:load-nrsc-settings')
  expect((await invoke('mods:save-nrsc-settings', { ...data, version: current.version })).success).toBe(true)
  const changed = await fs.readFile(custom, 'utf8')
  expect(changed).toContain('[UI]\nhealth_scaling=4\n')
  expect(changed).toContain('health_scaling=77\n[OTHER]\ndamage_scaling=0')
  expect(await fs.readFile(normal, 'utf8')).toBe(content)
})

import {
  nightreignLaunchFile,
  getProfile,
  createProfile,
  duplicateProfile,
  activateProfile,
} from '../src/main/utils/profileManager'
const nr = <T>(work: () => T) => runForGame('nightreign', work)
it('recovers only enabled Nightreign entries from surviving state for preview, copies, activation and launch', async () => {
  expect((await invoke('games:select', 'nightreign')).success).toBe(true)
  const stateFile = path.join(state.root, 'me3p', 'mods-state.json')
  const saved = {
    packages: [pkgEntry('A'), pkgEntry('B', false), { ...pkgEntry('C'), loadAfter: [{ id: 'A' }, { id: 'B' }] }],
    natives: [{ ...nativeEntry('plug.dll'), initializerDelayMs: 100 }],
  }
  await fs.outputJson(stateFile, saved)
  await fs.ensureDir(path.join(state.root, 'Mods', 'A'))
  await fs.ensureDir(path.join(state.root, 'Mods', 'C'))
  await fs.outputFile(path.join(state.root, 'Mods', 'plug.dll'), 'fixture')
  await nr(async () => {
    const profile = await getProfile('default')
    const preview = await invoke('games:invoke', 'nightreign', 'mods:preview-config', [])
    expect(preview.content).toEqual(profile.content)
    expect(await fs.pathExists(profile.path)).toBe(false)
    const parsed = parseProfile(profile.content, 'nightreign')
    expect(parsed.packages.map((p: any) => p.id)).toEqual(['A', 'C'])
    expect(parsed.packages[1].load_after).toEqual([{ id: 'A', optional: false }])
    expect(parsed.natives[0]).toMatchObject({ path: '../Mods/plug.dll', initializer: { delay: { ms: 100 } } })
    const other = await createProfile('Other')
    await activateProfile(other.id)
    const copy = await duplicateProfile('default', 'Imported')
    expect(parseProfile((await getProfile(copy.id)).content, 'nightreign').packages).toHaveLength(2)
    expect(await fs.pathExists(profile.path)).toBe(false)
    await activateProfile('default')
    expect(await fs.readFile(profile.path, 'utf8')).toBe(profile.content)
    await fs.remove(profile.path)
    expect(await nightreignLaunchFile()).toBe(profile.path)
    expect(await fs.readJson(stateFile)).toEqual(saved)
  })
})
it('rebases current.me3 from the old Mods folder and keeps explicit options, including optional missing DLLs', async () => {
  const original =
    'profileVersion = "v1"\nsavefile = "me3.sl2"\npackages = [{id="Data",source="./Data"}]\nnatives = [{path="optional.dll",optional=true}]\n'
  const old = path.join(state.root, 'Mods', 'current.me3')
  await fs.outputFile(old, original)
  await fs.ensureDir(path.join(state.root, 'Mods', 'Data'))
  await nr(async () => {
    const file = await nightreignLaunchFile()
    const doc = parseProfile(await fs.readFile(file, 'utf8'), 'nightreign')
    expect(doc.savefile).toBe('me3.sl2')
    expect(path.resolve(path.dirname(file), doc.packages[0].path)).toBe(path.join(state.root, 'Mods', 'Data'))
    expect(path.resolve(path.dirname(file), doc.natives[0].path)).toBe(
      path.join(state.root, 'Mods', 'optional.dll')
    )
    expect(await fs.readFile(old, 'utf8')).toBe(original)
  })
})
it.each([
  '{}',
  'broken',
  '{"packages":[{"id":"Bad","source":"../escape","isExternal":false,"enabled":true}],"natives":[]}',
])('rejects corrupt fallback without writing an empty profile or touching existing TOML (%s)', async (broken) => {
  const file = path.join(state.root, 'me3p', 'mods-state.json')
  const config = path.join(state.root, 'me3p', 'config.toml')
  await fs.outputFile(file, broken)
  await nr(async () => {
    await expect(nightreignLaunchFile()).rejects.toThrow()
    expect(await fs.pathExists(config)).toBe(false)
    await fs.outputFile(config, '# manual\nprofileVersion="v1"')
    expect(await nightreignLaunchFile()).toBe(config)
    expect(await fs.readFile(config, 'utf8')).toBe('# manual\nprofileVersion="v1"')
    expect(await fs.readFile(file, 'utf8')).toBe(broken)
  })
})
it('checks required files and dependency loops before materializing a recovered default', async () => {
  const file = path.join(state.root, 'me3p', 'mods-state.json')
  await fs.outputJson(file, { packages: [], natives: [nativeEntry('required.dll')] })
  await expect(nr(nightreignLaunchFile)).rejects.toThrow('required.dll')
  await fs.outputJson(file, { packages: [{ ...pkgEntry('Loop'), loadAfter: [{ id: 'Loop' }] }], natives: [] })
  await expect(nr(nightreignLaunchFile)).rejects.toThrow('Circular')
  expect(await fs.pathExists(path.join(state.root, 'me3p', 'config.toml'))).toBe(false)
})

import { saveModsWithDependencies, removeExternalNative } from '../src/main/utils/modManager'
it('shows an externally located DLL from an unregistered legacy state and unlinks it in every launch file', async () => {
  const plug = path.join(state.root, 'External', 'helper.dll')
  await fs.outputFile(plug, 'fixture')
  const current = path.join(state.root, 'Mods', 'current.me3')
  const defaultFile = path.join(state.root, 'me3p', 'config.toml')
  const old =
    '# original settings\nsavefile="nr2.sl2"\nmem_patch=true\n[[natives]]\npath=' +
    JSON.stringify(plug) +
    '\n[debug_properties]\ntracing=true\n'
  await fs.outputFile(current, old)
  await nr(async () => {
    const scan = await scanModsDirectory()
    expect(scan.natives).toMatchObject([{ path: plug, isExternal: true, enabled: true }])
    expect(await removeExternalNative('helper.dll')).toMatchObject({ success: true })
    expect((await scanModsDirectory()).natives).toHaveLength(0)
    expect(await fs.readFile(plug, 'utf8')).toBe('fixture')
    expect(await fs.readFile(current + '.nmodm-original.bak', 'utf8')).toBe(old)
    for (const file of [defaultFile, current]) {
      const doc = parseProfile(await fs.readFile(file, 'utf8'), 'nightreign')
      expect(doc).toMatchObject({
        natives: [],
        savefile: 'nr2.sl2',
        mem_patch: true,
        debug_properties: { tracing: true },
      })
    }
    expect(await saveModsWithDependencies([pkgEntry('A')], [])).toBe(true)
    expect(await fs.readFile(current + '.nmodm-original.bak', 'utf8')).toBe(old)
    const saved = parseProfile(await fs.readFile(defaultFile, 'utf8'), 'nightreign')
    expect(saved.packages[0].id).toBe('A')
    expect(saved.savefile).toBe('nr2.sl2')
  })
})
it('keeps handwritten defaults, fails closed for corrupt counterparts and never writes a state rejected on reload', async () => {
  const cfg = path.join(state.root, 'me3p', 'config.toml')
  const current = path.join(state.root, 'Mods', 'current.me3')
  const old = '# manual\nsavefile="save.sl2"\n[extra]\nuserValue=11\n'
  await fs.outputFile(cfg, old)
  await fs.outputFile(current, '[broken')
  await nr(async () => {
    expect(await saveModsWithDependencies([], [])).toBe(false)
    expect(await fs.readFile(cfg, 'utf8')).toBe(old)
    expect(await fs.readFile(current, 'utf8')).toBe('[broken')
    await fs.remove(current)
    expect(await saveModsWithDependencies([{ ...pkgEntry('A'), comment: '中'.repeat(700000) }], [])).toBe(false)
    expect(await fs.readFile(cfg, 'utf8')).toBe(old)
    expect(await saveModsWithDependencies([pkgEntry('A')], [])).toBe(true)
    expect(await fs.readFile(cfg + '.nmodm-original.bak', 'utf8')).toBe(old)
    expect(parseProfile(await fs.readFile(cfg, 'utf8'), 'nightreign')).toMatchObject({
      savefile: 'save.sl2',
      extra: { userValue: 11 },
    })
  })
})
