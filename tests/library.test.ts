import { it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as path from 'node:path'
import * as fs from 'fs-extra'
import { tmpdir } from 'node:os'
import AdmZip from 'adm-zip'
import { execFileSync } from 'node:child_process'
import { GAME_DEFINITIONS } from '../src/shared/games'
import { GameRegistry } from '../src/main/utils/gameRegistry'
import { runForGame } from '../src/main/utils/gameContext'
import { getModsDir, getMe3ConfigTomlPath } from '../src/main/utils/paths'
import { ensureGameProfile, saveGameMods } from '../src/main/utils/gameProfile'
import { saveGamePreset, listGamePresets, applyGamePreset } from '../src/main/utils/gamePresets'
import { createProfile, activateProfile } from '../src/main/utils/profileManager'
import { parseProfile, exportInterchange } from '../src/main/utils/profileCodec'
import { buildGameLaunch } from '../src/main/utils/gameLaunch'
import { discoverSteam, appendShortcut } from '../src/main/utils/steamLibrary'
import { installMod, installedMods, removeInstalled, restoreInstalled, safeModName, setDownloads, downloads } from '../src/main/utils/modLibrary'
import { nexusId } from '../src/main/utils/nexusMods'
import { modMatches, conflictMatches } from '../src/renderer/src/components/ModFilters'

const state = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => state.root, getPath: () => state.root } }))
const at = (...parts: string[]) => path.join(state.root, ...parts)
const yes = async () => true

beforeEach(async () => { state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-library-')) })
afterEach(async () => {
  if (path.dirname(state.root) !== path.resolve(tmpdir())) throw Error('Unsafe cleanup')
  await fs.remove(state.root)
})

it('upgrades an existing two-game registry on write and preserves custom paths, order and visibility', async () => {
  const registry = new GameRegistry(state.root, at('legacy.ini'))
  const old = { version: 1, activeGameId: 'elden-ring', installations: {
    'elden-ring': { executablePath: 'old.exe' }, nightreign: { executablePath: null },
  } }
  await fs.writeJson(registry.file, old)
  expect((await registry.read()).installations.ds3.executablePath).toBeNull()
  expect(await fs.readJson(registry.file)).toEqual(old)
  await registry.arrange(['ds3','elden-ring'])
  await expect(registry.select('nightreign')).rejects.toThrow()
  await registry.select('ds3')
  await expect(registry.arrange(['ds3','ds3'])).rejects.toThrow()
  await expect(registry.arrange(['elden-ring'])).rejects.toThrow()
  const data = await registry.read()
  expect(data.visibleGames).toEqual(['ds3','elden-ring'])
  expect(data.installations['elden-ring'].executablePath).toBe('old.exe')
  expect(Object.keys(data.installations)).toHaveLength(5)
})

it.each(GAME_DEFINITIONS.slice(2))('scopes presets, profiles and launch to $id', async game => runForGame(game.id, async () => {
  await ensureGameProfile()
  const file = getMe3ConfigTomlPath()
  expect(parseProfile(await fs.readFile(file,'utf8'),game.id).supports[0].game).toBe(game.profileGame)
  expect(getModsDir()).toBe(at('Games',game.id,'Mods'))
  const preset = await saveGamePreset('Test')
  await applyGamePreset(preset.id)
  expect((await listGamePresets())[0].id).toBe(preset.id)
  expect(await runForGame('elden-ring',listGamePresets)).toEqual([])
  const profile = await createProfile('Extra')
  await activateProfile(profile.id)
  expect(getMe3ConfigTomlPath()).toBe(profile.path)
  await activateProfile('default')
  expect(buildGameLaunch(game.id,file,null,'steam')).toEqual(['launch','--game',game.cliId,'-p',file])
  expect(() => parseProfile('[[supports]]\ngame = "eldenring"', game.id)).toThrow()
}))

it('round-trips v2 native aliases, dependency order, initializer delay and packages', () => {
  const source = parseProfile('[[supports]]\ngame="sekiro"\n[[natives]]\nid="clock"\npath="test/a.dll"\ninitializer={delay={ms=5}}\n[[natives]]\npath="b.dll"\nload_after=[{id="a.dll"}]\n[[packages]]\nid="中文"\npath="folder"', 'sekiro')
  const output = exportInterchange(source, 'sekiro')
  expect(output).toContain('profileVersion = "v2"')
  const restored = parseProfile(output,'sekiro')
  expect(restored.natives[1].load_after).toEqual([{ id: 'a.dll', optional: false }])
  expect(restored.natives[0].initializer.delay.ms).toBe(5)
  expect(restored.packages).toEqual(source.packages)
  expect(() => exportInterchange({ ...source, packages: [{id:'clock', path:'folder'}] },'sekiro')).toThrow()
})

it('installs a nested Unicode ZIP, cancels, updates, restores, and backs up an uninstall', async () => runForGame('sekiro', async () => {
  await ensureGameProfile()
  const archive = at('天空.zip')
  const pack = (value: string) => {
    const zip = new AdmZip()
    zip.addFile('Wrapper/资源/parts/test.dcx', Buffer.from(value))
    zip.addFile('Wrapper/资源/Example.dll', Buffer.from('inert'))
    zip.writeZip(archive)
  }
  const file = path.join(getModsDir(),'天空/parts/test.dcx')
  pack('v1')
  expect(await installMod(archive,undefined,yes)).toMatchObject({ kind:'mixed', replaces:false })
  expect(await fs.readFile(file,'utf8')).toBe('v1')
  pack('v2')
  expect(await installMod(archive,undefined,async () => false)).toBeNull()
  expect(await fs.readFile(file,'utf8')).toBe('v1')
  expect(await installMod(archive,'天空',yes)).toMatchObject({replaces:true})
  expect(await fs.readFile(file,'utf8')).toBe('v2')
  const backup = (await installedMods()).backups[0]
  await restoreInstalled(backup.id,backup.name)
  expect(await fs.readFile(file,'utf8')).toBe('v1')
  await saveGameMods([{id:'天空', source:'天空', enabled:true, isExternal:false}],[])
  await expect(removeInstalled('天空')).rejects.toThrow('Disable')
  await saveGameMods([],[])
  await removeInstalled('天空')
  expect(await fs.pathExists(file)).toBe(false)
  expect((await installedMods()).backups).toHaveLength(2)
  expect(await fs.pathExists(archive)).toBe(true)
}))

it('installs loose DLLs and a folder and refuses ambiguous folders and unrelated files', async () => {
  await fs.outputFile(at('sample.dll'), 'not executed')
  expect((await installMod(at('sample.dll'),undefined,yes))?.dlls).toEqual(['sample/sample.dll'])
  await fs.outputFile(at('Hello','chr','a.dcx'), 'fixture')
  await installMod(at('Hello'),undefined,yes)
  expect((await installedMods()).installed).toHaveLength(2)
  await fs.outputFile(at('Empty','readme.md'),'test')
  await expect(installMod(at('Empty'),undefined,yes)).rejects.toThrow()
  await expect(installMod(state.root,undefined,yes)).rejects.toThrow()
  await expect(removeInstalled('list')).rejects.toThrow()
})
it.each(['..','../A','con','a:b','a.','x\\y','list','__proto__',' .','/root','NUL.txt'])('rejects %s as destination', name => {
  expect(() => safeModName(name)).toThrow()
})
it.skipIf(process.platform !== 'win32')('extracts a real 7z archive with a worker', async () => {
  await fs.outputFile(at('parts','模型.dcx'), 'model')
  execFileSync(path.resolve('node_modules/7zip-bin/win/x64/7za.exe'), ['a','-t7z','Example.7z','parts'], {cwd:state.root, windowsHide:true})
  await installMod(at('Example.7z'),undefined,yes)
  expect(await fs.readFile(path.join(getModsDir(),'Example/parts/模型.dcx'),'utf8')).toBe('model')
})
it('only lists settled Mod archives in the selected game inbox', async () => {
  const zip = new AdmZip()
  zip.addFile('parts/file.dcx',Buffer.from('asset'))
  await fs.outputFile(at('Downloads','a.zip'),zip.toBuffer())
  await fs.outputFile(at('Downloads','not.exe'),'inert')
  await fs.outputFile(at('Downloads','downloading.zip'),'a')
  await fs.utimes(at('Downloads','a.zip'),new Date(0),new Date(0))
  await setDownloads(at('Downloads'))
  expect((await downloads()).files.map(f => f.name)).toEqual(['a.zip'])
  expect((await runForGame('ds3',downloads)).folder).toBeNull()
  await setDownloads(null)
  expect((await downloads()).files).toEqual([])
})

it('discovers secondary Steam libraries and ignores unrelated files', async () => {
  await fs.outputFile(at('steamapps','libraryfolders.vdf'), '"path" "' + at('Other').replace(/\\/g,'\\\\') + '"')
  const game = at('Other','steamapps','common','Sekiro','sekiro.exe')
  await fs.outputFile(game, 'fixture')
  expect(await discoverSteam(state.root)).toEqual({ sekiro: game })
})
it('preserves VDF entries, rejects damaged data and skips duplicates', () => {
  const options = { name: '中文', executable:'D:\\Game Tools\\me3.exe', args:['launch','-p','D:\\Full Path\\测试.me3'],cwd:'D:\\Full Path' }
  const first = appendShortcut(null,options)!
  expect(first.toString()).toContain('launch -p "D:\\Full Path\\测试.me3"')
  expect(appendShortcut(first,options)).toBeNull()
  const second = appendShortcut(first,{ ...options, args:['other'] })!
  expect(second.subarray(0,first.length-2)).toEqual(first.subarray(0,-2))
  expect(() => appendShortcut(first.subarray(0,-1),options)).toThrow()
})
it('limits Nexus links to the active game', () => {
  expect(nexusId('https://www.nexusmods.com/sekiro/mods/123?tab=files','sekiro')).toBe('123')
  expect(() => nexusId('https://www.nexusmods.com/sekiro/mods/123','eldenring')).toThrow()
  expect(() => nexusId('https://example.org/sekiro/mods/123','sekiro')).toThrow()
})
it('filters inventory and conflicts by provider, path and category', () => {
  expect(modMatches({ path:'ABC/Camera.dll', isExternal:false, enabled:false },'cam','disabled')).toBe(true)
  const row = {relativePath:'parts/a', category:'parts', winningModName:'Test', overwrittenMods:[{modName:'Sky'}]} as any
  expect(conflictMatches(row,'sky','parts')).toBe(true)
  expect(conflictMatches(row,'sky','chr')).toBe(false)
})

it('keeps native plugins beside the unwrapped asset root and preserves the source', async () => {
  const original = at('Hybrid','mod','parts','body.dcx')
  await fs.outputFile(original,'model')
  await fs.outputFile(at('Hybrid','Plugin.dll'),'inert')
  expect(await installMod(at('Hybrid'),undefined,yes)).toMatchObject({ kind:'mixed',dlls:['Hybrid/Plugin.dll'] })
  expect(await fs.readFile(path.join(getModsDir(),'Hybrid/parts/body.dcx'),'utf8')).toBe('model')
  expect(await fs.readFile(original,'utf8')).toBe('model')
  await fs.outputFile(at('Hybrid','parts','body.dcx'),'collision')
  await expect(installMod(at('Hybrid'),undefined,yes)).rejects.toThrow('Conflicting')
  expect(await fs.readFile(path.join(getModsDir(),'Hybrid/parts/body.dcx'),'utf8')).toBe('model')
})
it('keeps a selected asset directory in the game-relative path', async () => {
  await fs.outputFile(at('parts','example.dcx'),'fixture')
  await installMod(at('parts'),undefined,yes)
  expect(await fs.readFile(path.join(getModsDir(),'parts','parts','example.dcx'),'utf8')).toBe('fixture')
})

it('limits dashboard links to the active item type', () => {
  const files = [
    { id: 'pack', source: 'pack', enabled: true },
    { id: 'unused', source: 'unused', enabled: false },
    { path: 'test.dll', enabled: true, isExternal: false },
    { path: 'unselected.dll', enabled: false, isExternal: false },
  ]
  expect(files.filter(row => modMatches(row,'','activePackages'))).toEqual([files[0]])
  expect(files.filter(row => modMatches(row,'','activeNatives'))).toEqual([files[2]])
  expect(files.filter(row => modMatches(row,'unused','activePackages'))).toEqual([])
})
