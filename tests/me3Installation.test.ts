import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import { EventEmitter } from 'events'
vi.unmock('../src/main/utils/windowsMe3Registry')

const state = vi.hoisted(() => ({ root: '', directories: [] as unknown[], badRegistry: false, executed: [] as string[], spawned: [] as Array<{ file: string; args: string[]; options: any }>, onSpawn: async () => {} }))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') } }))
vi.mock('child_process', async () => {
  const { promisify } = await import('util')
  return {
    exec: Object.assign(() => {}, { [promisify.custom]: async () => { throw Error('Shell execution prohibited') } }),
    execFile: Object.assign(() => {}, { [promisify.custom]: async (file: string, args: string[]) => {
      if (args[0] === '-V') { state.executed.push(file); return { stdout: 'me3 0.13.0' } }
      if (path.basename(file).toLowerCase() === 'powershell.exe' && args.at(-1)?.includes('Uninstall\\me3')) {
        if (state.badRegistry) throw Error('Registry read failed')
        return { stdout: JSON.stringify(state.directories) }
      }
      throw Error('Unexpected executable')
    } }),
    spawn: (file: string, args: string[], options: any) => {
      state.spawned.push({ file, args, options })
      const child = new EventEmitter()
      queueMicrotask(() => { void state.onSpawn().then(() => child.emit('close', 0), error => child.emit('error', error)) })
      return child
    },
  }
})
import { fullMe3Directory, fullMe3Executable } from '../src/main/utils/me3Executable'
import { Me3Manager } from '../src/main/utils/me3Manager'
import { getMe3ExecutablePath } from '../src/main/utils/modManager'

const installFixture = async (directory: string) => {
  for (const file of ['bin/me3.exe', 'bin/me3-launcher.exe', 'uninstall.exe']) await fs.outputFile(path.join(directory, file), 'fixture')
  return directory
}
beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-me3-installation-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root); vi.stubEnv('LOCALAPPDATA', state.root)
  state.directories = []; state.executed = []; state.spawned = []; state.badRegistry = false; state.onSpawn = async () => {}
})
afterEach(async () => {
  vi.unstubAllEnvs()
  if (path.dirname(state.root) !== path.resolve(tmpdir()) || !path.basename(state.root).startsWith('nmodm-me3-installation-')) throw Error('Invalid cleanup root')
  await fs.remove(state.root)
})

describe('registered ME3 installations', () => {
  it('uses a custom registered directory for both tool status and game launch selection', async () => {
    const directory = await installFixture(path.join(state.root, '游戏工具 custom', 'me3'))
    state.directories = [directory]
    expect(await new Me3Manager().getMe3Status()).toMatchObject({ fullInstalled: true, fullVersion: 'v0.13.0' })
    expect(await getMe3ExecutablePath()).toBe(path.join(directory, 'bin/me3.exe'))
    expect(state.executed.every(file => file === path.join(directory, 'bin/me3.exe'))).toBe(true)
  })
  it('keeps the managed default as a fallback for stale registration', async () => {
    state.directories = [path.join(state.root, 'missing')]
    await installFixture(fullMe3Directory()!)
    expect(await fullMe3Executable()).toBe(path.join(fullMe3Directory()!, 'bin/me3.exe'))
  })
  it('requires both nonempty executable files at the registered location', async () => {
    const directory = path.join(state.root, 'incomplete')
    state.directories = [directory]
    await fs.outputFile(path.join(directory, 'bin/me3.exe'), 'fixture')
    expect(await fullMe3Executable()).toBeNull()
    await fs.ensureDir(path.join(directory, 'bin/me3-launcher.exe'))
    expect(await fullMe3Executable()).toBeNull()
  })
  it('ignores malformed or remote locations and never searches PATH', async () => {
    const directory = await installFixture(path.join(state.root, 'path-only'))
    vi.stubEnv('PATH', path.join(directory, 'bin'))
    state.directories = ['relative', 'C:relative', '\\\\server\\share\\me3', 'Z:\\me3', 'C:\\bad\npath', 123, null]
    expect(await new Me3Manager().getMe3Status()).toMatchObject({ fullInstalled: false })
    expect(state.executed).toEqual([])
  })
  it('can still detect the default install when the registry query fails', async () => {
    state.badRegistry = true
    await installFixture(fullMe3Directory()!)
    expect(await fullMe3Executable()).toBe(path.join(fullMe3Directory()!, 'bin/me3.exe'))
  })
  it('refreshes registration after a previous miss', async () => {
    expect(await fullMe3Executable()).toBeNull()
    const directory = await installFixture(path.join(state.root, 'installed-later'))
    state.directories = [directory]
    expect(await fullMe3Executable()).toBe(path.join(directory, 'bin/me3.exe'))
  })
  it('updates the detected custom install instead of creating another default install', async () => {
    const directory = await installFixture(path.join(state.root, '游戏工具 custom'))
    state.directories = [directory]
    const installer = path.join(state.root, '安装 setup.exe'); await fs.outputFile(installer, 'fixture')
    expect(await new Me3Manager().installMe3Installer(installer)).toMatchObject({ success: true, installDir: directory })
    expect(state.spawned).toMatchObject([{ file: installer, args: ['/S', `/D=${directory}`], options: { windowsVerbatimArguments: true, argv0: `"${installer}"`, windowsHide: true } }])
    expect(await fs.pathExists(fullMe3Directory()!)).toBe(false)
  })
  it('uninstalls only the detected directory and verifies that target independently', async () => {
    const directory = await installFixture(path.join(state.root, 'custom'))
    await installFixture(fullMe3Directory()!)
    state.directories = [directory]
    state.onSpawn = async () => { await fs.remove(path.join(directory, 'bin')) }
    expect(await new Me3Manager().uninstallMe3Full()).toMatchObject({ success: true })
    expect(state.spawned).toMatchObject([{ file: path.join(directory, 'uninstall.exe'), args: ['/S'] }])
    expect(await fs.pathExists(path.join(fullMe3Directory()!, 'bin/me3.exe'))).toBe(true)
  })
})
