import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'

const state = vi.hoisted(() => ({ root: '', deny: '' }))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') } }))
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('module')
  const actual = createRequire(import.meta.url)('fs-extra')
  return { ...actual, rename: async (from: string, to: string) => {
    if (state.deny && to === state.deny) throw Error('simulated write failure')
    return actual.rename(from, to)
  } }
})
import { scanPresets, savePreset } from '../src/main/utils/presetManager'
import { createProfile, activateProfile } from '../src/main/utils/profileManager'
import { selectedPresetEntries, presetEditorParams } from '../src/renderer/src/utils/legacyPresetEditor'
import { backupSaveFile } from '../src/main/utils/saveBackup'
import { loadExternalMods, saveExternalMods, saveModsWithDependencies, addExternalPackage, addExternalNative, removeExternalPackage } from '../src/main/utils/modManager'
import { getModsDir, getPresetsDir, getMe3ConfigTomlPath, getUserDataPath } from '../src/main/utils/paths'

beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-review-data-'))
  state.deny = ''
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
})
afterEach(async () => { state.deny = ''; vi.unstubAllEnvs(); if (path.dirname(state.root) !== path.resolve(tmpdir())) throw Error('Invalid cleanup root'); await fs.remove(state.root) })

describe('legacy preset editor round trip', () => {
  it('retains external paths, ordering, DLL options and launch flags across create, scan, edit and rename', async () => {
    const source = path.join(state.root, 'External pack')
    const dll = path.join(source, 'custom.dll')
    await fs.outputFile(dll, 'fixture')
    const packages = [{ id: 'different-id', source, enabled: true, isExternal: true, loadAfter: [{ id: 'other' }] }]
    const natives = [{ path: dll, enabled: true, isExternal: true, initializer: 'custom_init', loadEarly: true }]
    const payload = selectedPresetEntries(new Set([source]), new Set([dll]), packages, natives, null)
    const saved = await savePreset({ name: '测试预设', filename: 'my preset.me3', params: ['--online', '-d'], ...payload })
    expect(saved).toMatchObject({ success: true, id: 'my preset' })
    const [preset] = await scanPresets()
    expect(preset.dependencies).toEqual({ packages: [source], natives: [dll] })
    expect(preset.params).toEqual(['--online', '-d'])
    expect(preset.available).toBe(true)
    const edited = selectedPresetEntries(new Set(preset.dependencies.packages), new Set(preset.dependencies.natives), [], [], preset)
    expect(await savePreset({ ...preset, ...edited, filename: 'renamed.me3' })).toMatchObject({ success: true })
    const [after] = await scanPresets()
    expect(after.id).toBe('renamed')
    expect(after.packages[0]).toMatchObject({ id: 'different-id', source, loadAfter: [{ id: 'other' }] })
    expect(after.natives[0]).toMatchObject({ path: dll, initializer: 'custom_init', loadEarly: true })
    expect(after.params).toEqual(['--online', '-d'])
  })
  it('retains inherited launch parameters unless the user explicitly edits them', async () => {
    await savePreset({ id: 'inherited', name: 'Inherited' })
    const [original] = await scanPresets()
    await savePreset({ ...original, params: presetEditorParams(original, false, '--online -d') })
    expect((await scanPresets())[0].params).toBeUndefined()
    await savePreset({ ...original, params: presetEditorParams(original, true, '') })
    expect((await scanPresets())[0].params).toEqual([])
  })
  it('carries the current TOML dependencies when converting an old JSON preset', async () => {
    const legacyFile = path.join(getUserDataPath(), 'presets', 'legacy.json')
    await fs.outputJson(legacyFile, { name: 'Legacy', params: ['--online'] })
    await fs.outputFile(getMe3ConfigTomlPath(), 'packages = [{id="active", source="Mods/Active"}]\nnatives = [{path="Active/plugin.dll", initializer="start"}]')
    const [legacy] = await scanPresets()
    expect(legacy.dependencies).toEqual({ packages: ['Active'], natives: ['Active/plugin.dll'] })
    const selected = selectedPresetEntries(new Set(legacy.dependencies.packages), new Set(legacy.dependencies.natives), [], [], legacy)
    expect(await savePreset({ ...legacy, ...selected })).toMatchObject({ success: true })
    const [converted] = await scanPresets()
    expect(converted.packages[0]).toMatchObject({ id: 'active', source: 'Active' })
    expect(converted.natives[0]).toMatchObject({ path: 'Active/plugin.dll', initializer: 'start' })
    expect(converted.params).toEqual(['--online'])
    expect(await fs.pathExists(legacyFile)).toBe(false)
  })
  it('rejects the obsolete UI payload without clearing an existing preset', async () => {
    await savePreset({ id: 'existing', name: 'Existing', packages: [{ id: 'p', source: 'p', enabled: true, isExternal: false }] })
    const file = path.join(getPresetsDir(), 'existing.me3')
    const before = await fs.readFile(file)
    expect(await savePreset({ id: 'existing', name: 'Existing', mods: ['p'], natives: ['p.dll'] } as any)).toMatchObject({ success: false })
    expect(await fs.readFile(file)).toEqual(before)
  })
  it('uses the default profile for old JSON presets even when a named profile is active', async () => {
    const defaultFile = getMe3ConfigTomlPath()
    await fs.outputFile(defaultFile, 'packages = [{id="default", source="Mods/Default"}]\nnatives = []')
    await fs.ensureDir(path.join(getModsDir(), 'Default'))
    const named = await createProfile('Other')
    await fs.writeFile(named.path, 'profileVersion="v1"\nsupports=[{game="nightreign"}]\npackages=[{id="missing",path="../Missing"}]')
    await activateProfile(named.id)
    const namedBytes = await fs.readFile(named.path)
    await fs.outputJson(path.join(getUserDataPath(), 'presets', 'legacy.json'), { name: 'Legacy', params: [] })
    const [legacy] = await scanPresets()
    expect(legacy).toMatchObject({ available: true, dependencies: { packages: ['Default'], natives: [] } })
    const selected = selectedPresetEntries(new Set(legacy.dependencies.packages), new Set(), [], [], legacy)
    expect(await savePreset({ ...legacy, ...selected })).toMatchObject({ success: true })
    expect((await scanPresets())[0].packages[0]).toMatchObject({ id: 'default', source: 'Default' })
    expect(await fs.readFile(named.path)).toEqual(namedBytes)
    expect(getMe3ConfigTomlPath()).toBe(named.path)
  })
  it('does not overwrite another preset when renaming or discard a preset on write failure', async () => {
    await savePreset({ name: 'One', filename: 'one.me3' })
    await savePreset({ name: 'Two', filename: 'two.me3' })
    expect(await savePreset({ id: 'one', name: 'One', filename: 'two.me3' })).toMatchObject({ success: false })
    state.deny = path.join(getPresetsDir(), 'renamed.me3')
    expect(await savePreset({ id: 'one', name: 'One', filename: 'renamed.me3' })).toMatchObject({ success: false })
    expect((await scanPresets()).map(p => p.id).sort()).toEqual(['one', 'two'])
  })
})

describe('backup write boundary', () => {
  it.each(['../outside.zip', '..\\outside.zip', 'C:\\outside.zip', 'C:outside.zip', '\\\\server\\share\\file.zip', 'name.zip:stream', 'CON.zip', 'aux.zip', 'name.zip ', 'name.zip.', 'dir/name.zip'])('rejects %s without changing an outside sentinel', async backupName => {
    const sentinel = path.join(state.root, 'outside.zip')
    await fs.outputFile(sentinel, 'keep')
    const source = path.join(state.root, 'save.sl2'); await fs.writeFile(source, 'save')
    expect(await backupSaveFile({ sourcePath: source, backupDir: path.join(state.root, 'Backup'), backupName })).toMatchObject({ success: false })
    expect(await fs.readFile(sentinel, 'utf8')).toBe('keep')
    expect(await fs.readdir(path.join(state.root, 'Backup'))).toEqual([])
  })
  it('validates steamId-derived names and preserves Unicode custom and default names', async () => {
    const source = path.join(state.root, 'save.sl2'); await fs.outputFile(source, 'save')
    const opts = { sourcePath: source, backupDir: path.join(state.root, 'Backup') }
    expect(await backupSaveFile({ ...opts, steamId: '../../outside' })).toMatchObject({ success: false })
    expect(await backupSaveFile({ ...opts, backupName: '我的 存档.zip' })).toMatchObject({ success: true })
    expect(await backupSaveFile({ ...opts, steamId: '76561198000000000' })).toMatchObject({ success: true })
    expect(await backupSaveFile(opts)).toMatchObject({ success: true })
  })
})

describe('external registration integrity', () => {
  it.each(['{invalid', '[]', '{"packages":[]}', '{"natives":{"bad":false}}'])('preserves invalid existing registry %s on all write routes', async content => {
    const file = path.join(getModsDir(), 'external_mods.json'); await fs.outputFile(file, content)
    await expect(loadExternalMods()).rejects.toThrow(/原文件已保留/)
    expect(await saveExternalMods({ packages: {}, natives: {}, modComments: {}, nativeComments: {} })).toBe(false)
    expect(await saveModsWithDependencies([], [])).toBe(false)
    const folder = path.join(state.root, 'External'); await fs.ensureDir(folder)
    expect(await addExternalPackage(folder)).toMatchObject({ success: false })
    expect(await removeExternalPackage('anything')).toMatchObject({ success: false })
    expect(await fs.readFile(file, 'utf8')).toBe(content)
  })
  it('serializes concurrent registrations and reports disk failure while retaining existing bytes', async () => {
    const folders = [path.join(state.root, 'A'), path.join(state.root, 'B')]
    await Promise.all(folders.map(folder => fs.ensureDir(folder)))
    expect((await Promise.all(folders.map(folder => addExternalPackage(folder)))).every(result => result.success)).toBe(true)
    expect(Object.keys((await loadExternalMods()).packages).sort()).toEqual(['A', 'B'])
    const file = path.join(getModsDir(), 'external_mods.json'); const before = await fs.readFile(file)
    state.deny = file
    expect(await removeExternalPackage('A')).toMatchObject({ success: false })
    expect(await fs.readFile(file)).toEqual(before)
  })
  it('rejects non-DLL files while retaining ordinary external DLL registration', async () => {
    const file = path.join(state.root, 'plugin.txt'); await fs.outputFile(file, 'fixture')
    expect(await addExternalNative(file)).toMatchObject({ success: false })
    const dll = path.join(state.root, 'plugin.DLL'); await fs.outputFile(dll, 'fixture')
    expect(await addExternalNative(dll)).toMatchObject({ success: true })
  })
})
