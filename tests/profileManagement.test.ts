import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
const fixture = vi.hoisted(() => ({ root: '', failTarget: '' }))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => fixture.root, getPath: () => path.join(fixture.root, 'Nmodm.exe') } }))
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('node:module')
  const actual = createRequire(import.meta.url)('fs-extra')
  return { ...actual, rename: async (from: string, to: string) => {
    if (to === fixture.failTarget) throw new Error('replacement denied')
    return actual.rename(from, to)
  } }
})
import { runForGame } from '../src/main/utils/gameContext'
import { getMe3ConfigTomlPath, getModsDir } from '../src/main/utils/paths'
import { ensureGameProfile, readGameModsState, saveGameMods } from '../src/main/utils/gameProfile'
import { createProfile, duplicateProfile, renameProfile, deleteProfile, activateProfile, importProfile, exportProfile, listProfiles, getProfile } from '../src/main/utils/profileManager'
import { parseProfile } from '../src/main/utils/profileCodec'
import { saveGamePreset, applyGamePreset, getPresetEditor } from '../src/main/utils/gamePresets'
import { generateTomlConfig } from '../src/main/utils/modManager'
const er = <T>(work: () => T) => runForGame('elden-ring', work)
beforeEach(async () => {
  fixture.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-profiles-'))
  fixture.failTarget = ''
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', fixture.root)
})
afterEach(async () => { vi.unstubAllEnvs(); await fs.remove(fixture.root) })

it('creates and selects independent named files without modifying the default or other game', async () => er(async () => {
  await ensureGameProfile()
  const defaultPath = getMe3ConfigTomlPath(), original = await fs.readFile(defaultPath, 'utf8')
  const created = await createProfile('探索')
  expect((await listProfiles()).activeId).toBe('default')
  await activateProfile(created.id)
  expect(getMe3ConfigTomlPath()).toBe(created.path)
  expect(runForGame('nightreign', getMe3ConfigTomlPath)).toBe(path.join(fixture.root, 'me3p', 'config.toml'))
  await fs.outputFile(path.join(getModsDir(), 'Map', 'regulation.bin'), 'fixture')
  await saveGameMods([{ id: 'Map', source: 'Map', enabled: true, isExternal: false }], [])
  const doc = parseProfile(await fs.readFile(created.path, 'utf8'), 'elden-ring')
  expect(path.resolve(path.dirname(created.path), doc.packages[0].path)).toBe(path.join(getModsDir(), 'Map'))
  expect(await fs.readFile(defaultPath, 'utf8')).toBe(original)
  await activateProfile('default')
  expect(getMe3ConfigTomlPath()).toBe(defaultPath)
  expect((await readGameModsState()).packages).toEqual([])
}))

it('round trips imported fields and resource locations through editing, copy and export', async () => er(async () => {
  const source = path.join(fixture.root, '输入', 'rich.me3')
  await fs.outputFile(source, `profileVersion = "v1"
start_online = false
savefile = "other.sl2"
custom_option = { keep = "yes" }
supports = [{ game = "eldenring", since = "1.17" }, { game = "nightreign" }]
[[packages]]
id = "Textures"
path = "./资源"
enabled = false
load_after = [{ id = "OptionalPack", optional = true }]
custom = "package metadata"
[[natives]]
path = "./工具/plugin.dll"
optional = true
load_early = true
initializer = { delay = { ms = 750 } }
finalizer = "cleanup"
load_before = [{ id = "other.dll", optional = true }]
`)
  const imported = await importProfile(source)
  await activateProfile(imported.id)
  const state = await readGameModsState()
  expect(state.packages[0].enabled).toBe(false)
  state.packages[0].enabled = true
  await saveGameMods(state.packages, state.natives)
  const copied = await duplicateProfile(imported.id, '复制')
  const target = path.join(fixture.root, '导出', 'shared.me3')
  await exportProfile(copied.id, target)
  const doc = parseProfile(await fs.readFile(target, 'utf8'), 'elden-ring')
  expect(doc.supports).toEqual([{ game: 'eldenring', since: '1.17' }, { game: 'nightreign' }])
  expect(doc.custom_option).toEqual({ keep: 'yes' })
  expect(doc.savefile).toBe('other.sl2')
  expect(doc.packages[0]).toMatchObject({ enabled: true, custom: 'package metadata', load_after: [{ id: 'OptionalPack', optional: true }] })
  expect(doc.natives[0]).toMatchObject({ optional: true, load_early: true, initializer: { delay: { ms: 750 } }, finalizer: 'cleanup', load_before: [{ id: 'other.dll', optional: true }] })
  expect(path.resolve(path.dirname(target), doc.packages[0].path)).toBe(path.join(path.dirname(source), '资源'))
  expect(path.resolve(path.dirname(target), doc.natives[0].path)).toBe(path.join(path.dirname(source), '工具', 'plugin.dll'))
  expect(await fs.readFile(source, 'utf8')).toContain('enabled = false')
}))

it('keeps stable paths on rename and protects active/default profiles from deletion', async () => er(async () => {
  const profile = await createProfile('First')
  await renameProfile(profile.id, 'Renamed')
  expect(await getProfile(profile.id)).toMatchObject({ name: 'Renamed', path: profile.path })
  await activateProfile(profile.id)
  await expect(deleteProfile(profile.id)).rejects.toThrow()
  await expect(deleteProfile('default')).rejects.toThrow()
  await activateProfile('default')
  await deleteProfile(profile.id)
  expect(await fs.pathExists(profile.path)).toBe(false)
  expect((await listProfiles()).profiles.map(p => p.id)).toEqual(['default'])
}))

it('preserves delay initializers across presets and clears replaced DLL settings', async () => er(async () => {
  const source = await createProfile('Source')
  await activateProfile(source.id)
  await fs.outputFile(path.join(getModsDir(), 'plugin.dll'), 'fixture')
  await fs.writeFile(source.path, 'profileVersion="v1"\nsupports=[{game="eldenring"}]\nnatives=[{path="../Mods/plugin.dll",initializer={delay={ms=750}},finalizer="cleanup",optional=true,load_early=true}]')
  const preset = await saveGamePreset('Delayed')
  const target = await createProfile('Target')
  await activateProfile(target.id)
  await applyGamePreset(preset.id)
  const doc = () => fs.readFile(target.path, 'utf8').then(text => parseProfile(text, 'elden-ring'))
  expect((await doc()).natives[0].initializer).toEqual({ delay: { ms: 750 } })
  expect((await getPresetEditor(preset.id)).matchesActiveProfile).toBe(true)
  const changed = (await fs.readFile(target.path, 'utf8')).replace('750', '751')
  await fs.writeFile(target.path, changed)
  expect((await getPresetEditor(preset.id)).matchesActiveProfile).toBe(false)
  await activateProfile(source.id)
  await saveGameMods([], [{ path: 'plugin.dll', enabled: true, isExternal: false }])
  const plain = await saveGamePreset('Plain')
  await activateProfile(target.id)
  await applyGamePreset(plain.id)
  expect((await doc()).natives[0]).not.toHaveProperty('initializer')
  expect((await doc()).natives[0]).not.toHaveProperty('finalizer')
  expect((await getPresetEditor(plain.id)).matchesActiveProfile).toBe(true)
}))

it('rolls back a failed metadata commit without losing files or changing selection', async () => er(async () => {
  const original = await createProfile('Original')
  await activateProfile(original.id)
  fixture.failTarget = path.join(fixture.root, 'Games', 'elden-ring', 'profiles', 'index.json')
  await expect(duplicateProfile(original.id, 'Failed copy')).rejects.toThrow('replacement denied')
  await expect(renameProfile(original.id, 'Changed')).rejects.toThrow()
  await expect(activateProfile('default')).rejects.toThrow()
  expect((await listProfiles()).activeId).toBe(original.id)
  expect((await listProfiles()).profiles.map(p => p.name)).toEqual(['', 'Original'])
  expect((await fs.readdir(path.dirname(original.path))).sort()).toEqual([`${original.id}.me3`, 'index.json'].sort())
}))

it('rejects invalid imports and identifiers without resetting existing data', async () => er(async () => {
  const profile = await createProfile('Existing')
  const before = await fs.readFile(profile.path, 'utf8')
  const source = path.join(fixture.root, 'wrong.me3')
  await fs.outputFile(source, 'profileVersion = "v1"\nsupports = [{game="nightreign"}]')
  await expect(importProfile(source)).rejects.toThrow()
  await expect(getProfile('../outside')).rejects.toThrow()
  await expect(createProfile('  ')).rejects.toThrow()
  await expect(exportProfile(profile.id, profile.path)).rejects.toThrow()
  await fs.writeFile(profile.path, '{broken')
  await expect(activateProfile(profile.id)).rejects.toThrow()
  expect((await listProfiles()).activeId).toBe('default')
  expect(await fs.readFile(profile.path, 'utf8')).toBe('{broken')
  expect(before).toContain('profileVersion')
}))

it('allows Nightreign named profiles while retaining legacy configuration files', async () => {
  const legacy = getMe3ConfigTomlPath()
  await fs.outputFile(legacy, '# legacy remains\npackages = []\nnatives = []\n')
  const profile = await createProfile('Night')
  await activateProfile(profile.id)
  await saveGameMods([], [{ path: 'optional.dll', enabled: false, isExternal: false, optional: true }])
  expect((await readGameModsState()).natives[0]).toMatchObject({ enabled: false, optional: true })
  expect(await fs.readFile(legacy, 'utf8')).toContain('# legacy remains')
  expect((await er(listProfiles)).profiles.map(p => p.id)).toEqual(['default'])
})

it('rejects exports that overwrite another game Profile', async () => {
  const night = await createProfile('Night')
  await er(async () => {
    const ring = await createProfile('Ring')
    await expect(exportProfile(ring.id, night.path)).rejects.toThrow()
  })
  expect(parseProfile(await fs.readFile(night.path, 'utf8'), 'nightreign').supports).toEqual([{ game: 'nightreign' }])
})

it('preserves the previous active file when saving invalid options or replacing fails', async () => er(async () => {
  const saved = await createProfile('Unchanged')
  await activateProfile(saved.id)
  const original = await fs.readFile(saved.path, 'utf8')
  fixture.failTarget = saved.path
  await expect(saveGameMods([], [{ path: 'x.dll', enabled: false, isExternal: false }])).rejects.toThrow()
  expect(await fs.readFile(saved.path, 'utf8')).toBe(original)
  fixture.failTarget = ''
  await expect(saveGameMods([], [{ path: 'x.dll', enabled: false, isExternal: false, optional: 'yes' as any }])).rejects.toThrow()
  expect(await fs.readFile(saved.path, 'utf8')).toBe(original)
}))

it('rejects a corrupt Profile index instead of falling back to legacy paths', async () => er(async () => {
  await createProfile('Existing')
  const indexFile = path.join(fixture.root, 'Games', 'elden-ring', 'profiles', 'index.json')
  await fs.writeFile(indexFile, '{broken')
  await expect(listProfiles()).rejects.toThrow()
  expect(() => getMe3ConfigTomlPath()).toThrow()
  expect(await fs.readFile(indexFile, 'utf8')).toBe('{broken')
}))

it('copies the existing Nightreign writer format with initializer and legacy dependencies', async () => {
  const legacy = generateTomlConfig([
    { id: 'A', source: 'A', enabled: true, isExternal: false },
    { id: 'B', source: 'B', enabled: true, isExternal: false, loadAfter: [{ id: 'A' }] },
  ], [{ path: 'loader.dll', enabled: true, isExternal: false, initializer: 'Initialize' }])
  await fs.outputFile(getMe3ConfigTomlPath(), legacy)
  const copied = await duplicateProfile('default', 'Compatible copy')
  const doc = parseProfile(await fs.readFile(copied.path, 'utf8'), 'nightreign')
  expect(doc.packages[1].load_after).toEqual([{ id: 'A', optional: false }])
  expect(doc.natives[0].initializer).toEqual({ function: 'Initialize' })
  expect(await fs.readFile(getMe3ConfigTomlPath(), 'utf8')).toBe(legacy)
})
