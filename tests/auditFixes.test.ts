import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import { Worker } from 'worker_threads'
import { buildSync } from 'esbuild'

const state = vi.hoisted(() => ({ root: '', shell: [] as string[], tools: [] as Array<{ file: string; args: string[]; options: any }>, spawned: [] as string[], networkProbes: [] as string[], failRegistry: false }))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') } }))
vi.mock('child_process', async () => {
  const { promisify } = await import('util')
  return {
    exec: Object.assign(vi.fn(), { [promisify.custom]: async (command: string) => {
      state.shell.push(command)
      if (command === 'whoami /groups') return { stdout: 'S-1-16-12288' }
      if (command.startsWith('reg query')) return { stdout: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\{11111111-1111-1111-1111-111111111111}' }
      if (command.startsWith('netsh ')) return { stdout: '' }
      throw Error('Unexpected shell command')
    } }),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: async (file: string, args: string[], options: any) => {
      state.tools.push({ file, args, options })
      if (args[0] === '-V') return { stdout: file.includes('Programs') ? 'me3 0.9.0' : 'me3 0.8.0' }
      if (path.basename(file).toLowerCase() !== 'reg.exe') throw Error('Unexpected executable')
      if (state.failRegistry) throw Error('Registry write denied')
      if (args[0] === 'query' && args.length === 2) return { stdout: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\{11111111-1111-1111-1111-111111111111}' }
      if (args[0] === 'query') return { stdout: `${args.at(-1)} REG_DWORD 0x1` }
      return { stdout: '' }
    } }),
    spawn: (file: string) => { state.spawned.push(file); throw Error('Native execution prohibited in this fixture') },
  }
})
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('module')
  const actual = createRequire(import.meta.url)('fs-extra')
  const guarded: any = { ...actual }
  for (const name of ['stat', 'lstat', 'pathExists', 'readdir', 'statSync', 'lstatSync', 'existsSync']) {
    guarded[name] = (file: string, ...args: any[]) => {
      if (typeof file === 'string' && (/^[\\/]{2}|^Z:/i.test(file))) {
        state.networkProbes.push(file)
        throw Error('Network filesystem access prohibited in fixture')
      }
      return actual[name](file, ...args)
    }
  }
  return guarded
})
import { parseTomlContent, loadSavedModsState, scanModsDirectory, getMe3ExecutablePath } from '../src/main/utils/modManager'
import { restoreNetworkDefaults } from '../src/main/utils/networkOptimizer'
import { Me3Manager } from '../src/main/utils/me3Manager'
import { fullMe3Directory } from '../src/main/utils/me3Executable'
import { createModPathInspector } from '../src/main/utils/modPathAccess'
import { runForGame } from '../src/main/utils/gameContext'
import { importProfile, activateProfile } from '../src/main/utils/profileManager'
import { readGameModsState, saveGameMods } from '../src/main/utils/gameProfile'
import { getModsStatePath } from '../src/main/utils/paths'
import { getCurrentMe3ConfigPath, getMe3ConfigTomlPath, getPresetsDir, getModsDir } from '../src/main/utils/paths'
import { scanPresets } from '../src/main/utils/presetManager'

const put = async (relative: string, content = 'fixture') => { const file = path.join(state.root, relative); await fs.outputFile(file, content); return file }
beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-audit-fix-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root); vi.stubEnv('LOCALAPPDATA', state.root)
  state.shell = []; state.tools = []; state.spawned = []; state.networkProbes = []; state.failRegistry = false
})
afterEach(async () => {
  vi.unstubAllEnvs()
  if (path.dirname(state.root) !== path.resolve(tmpdir())) throw Error('Invalid cleanup root')
  await fs.remove(state.root)
})

describe('network restore data is not executable text', () => {
  const valid = () => ({ perInterface: { 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\{11111111-1111-1111-1111-111111111111}': { tcpAckFrequency: '0x2', tcpNoDelay: '未设置' } }, networkThrottling: '0xffffffff', systemResponsiveness: '20', savedAt: 'fixture' })
  it.each(['tcpAckFrequency', 'tcpNoDelay', 'networkThrottling', 'systemResponsiveness'])('rejects injected %s before any process or registry change', async field => {
    const document: any = valid()
    const target = field.startsWith('tcp') ? Object.values(document.perInterface)[0] as any : document
    target[field] = '1 & echo fixture'
    const file = await put('network-optimization-state.json', JSON.stringify(document))
    const before = await fs.readFile(file)
    expect(await restoreNetworkDefaults()).toMatchObject({ success: false })
    expect(state.shell).toEqual([]); expect(state.tools).toEqual([])
    expect(await fs.readFile(file)).toEqual(before)
  })
  it.each(['4294967296', '-1', 1, null, '0x100000000'])('rejects invalid DWORD %j', async value => {
    await put('network-optimization-state.json', JSON.stringify({ ...valid(), networkThrottling: value }))
    expect(await restoreNetworkDefaults()).toMatchObject({ success: false })
    expect(state.shell).toEqual([])
  })
  it('restores decimal, hexadecimal and missing values through reg.exe argv', async () => {
    await put('network-optimization-state.json', JSON.stringify(valid()))
    expect(await restoreNetworkDefaults()).toMatchObject({ success: true })
    const writes = state.tools.filter(call => call.args[0] !== 'query')
    expect(writes.map(call => call.args[0])).toEqual(['add', 'delete', 'add', 'add'])
    expect(writes.filter(call => call.args[0] === 'add').map(call => call.args[call.args.indexOf('/d') + 1])).toEqual(['2', '4294967295', '20'])
    expect(writes.every(call => path.isAbsolute(call.file) && call.options.windowsHide)).toBe(true)
    expect(state.shell.some(command => command.includes('reg add') || command.includes('reg delete'))).toBe(false)
    expect(await fs.pathExists(path.join(state.root, 'network-optimization-state.json'))).toBe(false)
  })
  it('retains the backup if restoring a value fails', async () => {
    const file = await put('network-optimization-state.json', JSON.stringify(valid()))
    state.failRegistry = true
    expect(await restoreNetworkDefaults()).toMatchObject({ success: false })
    expect(await fs.pathExists(file)).toBe(true)
  })
})

describe('bounded legacy TOML', () => {
  it('parses adversarial escaping off the main thread within a deadline', async () => {
    const bundle = buildSync({ entryPoints: ['src/main/utils/modManager.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external', logLevel: 'silent' }).outputFiles[0].text
    const malicious = '\\'.repeat(100000) + '\n'
    const sources = [
      '[[packages]]\nid = "', '[[packages]]\nid="ok"\nsource="',
      '[[natives]]\npath="', '[[natives]]\npath="plugin.dll"\ninitializer="',
      '[[packages]]\nid="ok"\nsource="Mods/ok"\nload_after=[{id="',
      'packages=[{id="ok",source="', 'natives=[{path="',
    ].map(prefix => prefix + malicious)
    await new Promise<void>((resolve, reject) => {
      // This worker runs outside Vitest's module mocks. Loading Electron here
      // can trigger an unrelated runtime download on a clean installation.
      const worker = new Worker(
        `const { parentPort, workerData } = require('node:worker_threads')
        const m = { exports: {} }
        const load = (name) => name === 'electron' ? {} : require(name)
        new Function('require', 'module', 'exports', workerData.bundle)(load, m, m.exports)
        const parse = m.exports.parseTomlContent
        const valid = parse('packages = [{id="ok",source="Mods/ok"}]')
        if (valid.packages[0]?.id !== 'ok') throw Error('Valid TOML failed')
        parentPort.postMessage(workerData.sources.every(source => {
          try {
            parse(source)
            return false
          } catch {
            return true
          }
        }))`,
        { eval: true, workerData: { bundle, sources } },
      )
      const timer = setTimeout(() => { void worker.terminate(); reject(Error('Parser exceeded time budget')) }, 2500)
      worker.once('error', error => { clearTimeout(timer); reject(error) })
      worker.once('message', rejected => { clearTimeout(timer); void worker.terminate(); rejected ? resolve() : reject(Error('Invalid TOML accepted')) })
    })
  })
  it('keeps disabled entries and escaped options in both supported legacy layouts', () => {
    const parsed = parseTomlContent('packages = [{id="本体",source="Mods/角色",enabled=false}]\nnatives = [{path="plugin.dll",initializer="init\\\\symbol",finalizer="finish",load_after=[{id="other"}]}]')
    expect(parsed.packages[0]).toMatchObject({ id: '本体', source: '角色', enabled: false, isExternal: false })
    expect(parsed.natives[0]).toMatchObject({ initializer: 'init\\symbol', finalizer: 'finish', loadAfter: [{ id: 'other' }] })
    expect(parseTomlContent('[[packages]]\nid="p"\nsource="Mods/p"\nenabled=false').packages[0].enabled).toBe(false)
  })
  it('does not fall back and overwrite malformed or oversized active legacy configurations', async () => {
    const file = getCurrentMe3ConfigPath()
    const malformed = '[[packages]]\nid="incomplete'
    await fs.outputFile(file, malformed)
    await fs.outputFile(getMe3ConfigTomlPath(), 'packages=[]\nnatives=[]')
    await expect(loadSavedModsState()).rejects.toThrow()
    expect(await fs.readFile(file, 'utf8')).toBe(malformed)
    await fs.writeFile(file, ' '.repeat(2 * 1024 * 1024 + 1))
    await expect(loadSavedModsState()).rejects.toThrow('2 MiB')
  })
})

describe('network Mod paths are metadata until allowed', () => {
  it.each([String.raw`\\fixture.invalid\share\mod.dll`, '//fixture.invalid/share/mod.dll', String.raw`\\?\UNC\fixture.invalid\share\mod.dll`, String.raw`\\.\fixture`, String.raw`Z:\mapped\mod.dll`])('rejects %s before any filesystem probe', async file => {
    const inspect = await createModPathInspector()
    await expect(inspect(file)).rejects.toThrow('本机磁盘')
    expect(state.networkProbes).toEqual([])
  })
  it.each([false, true])('preserves imported network entries enabled=%s through scanning and saving', async enabled => runForGame('elden-ring', async () => {
    const source = await put('remote.me3', `[[packages]]\nid="remote"\npath='\\\\fixture.invalid\\share\\mod'\nenabled=${enabled}\n[[natives]]\npath='\\\\fixture.invalid\\share\\mod.dll'\nenabled=${enabled}`)
    const imported = await importProfile(source); await activateProfile(imported.id)
    const scan = await scanModsDirectory()
    expect(scan.packages[0].enabled).toBe(enabled); expect(scan.natives[0].enabled).toBe(enabled)
    await saveGameMods(scan.packages, scan.natives)
    const saved = await readGameModsState()
    expect(saved.packages[0].source).toContain('fixture.invalid'); expect(saved.natives[0].path).toContain('fixture.invalid')
    expect(state.networkProbes).toEqual([])
  }))
  it('checks legacy preset dependencies without resolving network paths', async () => {
    await fs.outputFile(path.join(getPresetsDir(), 'remote.me3'), "[[packages]]\nid='remote'\nsource='\\\\fixture.invalid\\share\\mod'")
    const presets = await scanPresets()
    expect(presets[0].available).toBe(false)
    expect(state.networkProbes).toEqual([])
  })
  it('continues to inspect local external Mod directories and refuses junctions', async () => {
    const directory = path.join(state.root, '本地 Mod'); await fs.ensureDir(directory)
    const inspect = await createModPathInspector()
    expect((await inspect(directory))?.isDirectory()).toBe(true)
    const link = path.join(state.root, 'linked'); await fs.symlink(directory, link, 'junction')
    await expect(inspect(path.join(link, 'anything'))).rejects.toThrow('目录链接')
    await fs.unlink(link)
    await fs.ensureDir(getModsDir())
  })
  it('keeps a disabled local legacy Mod available for re-enabling', async () => {
    const directory = path.join(state.root, 'Local External'); await fs.ensureDir(directory)
    await fs.outputJson(path.join(getModsDir(), 'external_mods.json'), { packages: { local: directory }, natives: {} })
    await fs.outputJson(getModsStatePath(), { packages: [{ id: 'local', source: directory, enabled: false, isExternal: true }], natives: [] })
    const scan = await scanModsDirectory()
    expect(scan.packages[0]).toMatchObject({ enabled: false, missing: false, source: directory })
  })
})

describe('ME3 selection never executes a PATH candidate', () => {
  it('ignores me3.exe and uninstall.exe in untrusted search locations', async () => {
    const poison = path.join(state.root, 'search'); await fs.ensureDir(poison)
    await fs.outputFile(path.join(poison, 'me3.exe'), 'fixture'); await fs.outputFile(path.join(poison, 'uninstall.exe'), 'fixture')
    vi.stubEnv('PATH', poison)
    expect(await getMe3ExecutablePath()).toBeNull()
    expect(await new Me3Manager().getMe3Status()).toMatchObject({ fullInstalled: false, fullVersion: null })
    expect(await new Me3Manager().uninstallMe3Full()).toMatchObject({ success: false })
    expect(state.shell).toEqual([]); expect(state.tools).toEqual([]); expect(state.spawned).toEqual([])
  })
  it('chooses the higher version using fixed absolute executable paths', async () => {
    for (const dir of [fullMe3Directory()!, path.join(state.root, 'me3p')]) {
      await fs.outputFile(path.join(dir, 'bin/me3.exe'), 'fixture')
      await fs.outputFile(path.join(dir, 'bin/me3-launcher.exe'), 'fixture')
    }
    expect(await getMe3ExecutablePath()).toBe(path.join(fullMe3Directory()!, 'bin/me3.exe'))
    expect(await new Me3Manager().getMe3FullVersion()).toBe('v0.9.0')
    expect(state.tools.every(call => path.isAbsolute(call.file) && call.options.cwd === path.dirname(call.file) && call.args.join(' ') === '-V')).toBe(true)
    expect(state.shell).toEqual([])
    await fs.remove(fullMe3Directory()!)
    expect(await getMe3ExecutablePath()).toBe(path.join(state.root, 'me3p/bin/me3.exe'))
  })
})
