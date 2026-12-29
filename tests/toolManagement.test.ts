import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import { EventEmitter } from 'events'
import AdmZip from 'adm-zip'

const state = vi.hoisted(() => ({ root: '', exitCode: 1 }))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => state.root, getPath: () => state.root + '/Nmodm.exe' } }))
vi.mock('child_process', async () => {
  const { promisify } = await import('util')
  return { exec: Object.assign(() => {}, { [promisify.custom]: async () => { throw Error('No external tools in fixture') } }),
    spawn: () => { const child = new EventEmitter(); setTimeout(() => child.emit('close', state.exitCode), 5); return Object.assign(child, { unref() {} }) } }
})
vi.mock('https', async () => {
  const { PassThrough } = await import('stream')
  return { get: (_url: string, _opts: unknown, cb: Function) => {
    const req = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} })
    queueMicrotask(() => { const res = Object.assign(new PassThrough(), { statusCode: 200, headers: {} }); cb(res); res.end(JSON.stringify({ tag_name: 'v1.2.3', assets: [{ name: 'me3-windows-amd64.zip', browser_download_url: 'https://fixture.invalid/tool.zip' }] })) })
    return req
  } }
})
import { Me3Manager } from '../src/main/utils/me3Manager'
import { installToolArchive } from '../src/main/utils/toolArchive'
const windowStub = {} as any
const put = async (name: string, text = 'fixture') => fs.outputFile(path.join(state.root, name), text)
beforeEach(async () => { state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-tools-')); vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root); vi.stubEnv('LOCALAPPDATA', state.root); state.exitCode = 1 })
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); if (path.dirname(state.root) !== path.resolve(tmpdir())) throw Error('Invalid cleanup root'); await fs.remove(state.root) })

describe('tool installation boundaries', () => {
  it('rolls back earlier files if promotion encounters a conflicting directory', async () => {
    await put('target/a.exe', 'old')
    await fs.ensureDir(path.join(state.root, 'target/z.exe'))
    const zip = new AdmZip(); zip.addFile('a.exe', Buffer.from('new')); zip.addFile('z.exe', Buffer.from('new'))
    zip.writeZip(path.join(state.root, 'test.zip'))
    expect((await installToolArchive(path.join(state.root, 'test.zip'), path.join(state.root, 'target'), ['a.exe', 'z.exe'])).success).toBe(false)
    expect(await fs.readFile(path.join(state.root, 'target/a.exe'), 'utf8')).toBe('old')
  })
  it('accepts an EasyTier wrapper directory without dropping nested resources', async () => {
    const zip = new AdmZip()
    for (const name of ['easytier-core.exe', 'easytier-cli.exe', 'resources/data.txt']) zip.addFile('easytier-windows/' + name, Buffer.from('new'))
    zip.writeZip(path.join(state.root, 'test.zip'))
    expect((await installToolArchive(path.join(state.root, 'test.zip'), path.join(state.root, 'ESR'), ['easytier-core.exe', 'easytier-cli.exe'], 'easytier-')).success).toBe(true)
    expect(await fs.readFile(path.join(state.root, 'ESR/resources/data.txt'), 'utf8')).toBe('new')
  })
  it('does not overwrite the portable game path with an OnlineFix archive default', async () => {
    await put('OnlineFix/gconfig.ini', 'user-game-path')
    const zip = new AdmZip(); zip.addFile('OnlineFix.ini', Buffer.from('new')); zip.addFile('gconfig.ini', Buffer.from('bundle-default'))
    zip.writeZip(path.join(state.root, 'test.zip'))
    expect((await installToolArchive(path.join(state.root, 'test.zip'), path.join(state.root, 'OnlineFix'), ['OnlineFix.ini'])).success).toBe(true)
    expect(await fs.readFile(path.join(state.root, 'OnlineFix/gconfig.ini'), 'utf8')).toBe('user-game-path')
  })
  it('ME3 rejects directories masquerading as executables and stale version metadata', async () => {
    await fs.ensureDir(path.join(state.root, 'me3p/bin/me3.exe'))
    await fs.ensureDir(path.join(state.root, 'me3p/bin/me3-launcher.exe'))
    await put('me3p/version.json', '{"version":"v9.9.9"}')
    const manager = new Me3Manager()
    expect(manager.isMe3PortableInstalled()).toBe(false)
    expect(await manager.getMe3PortableVersion()).toBeNull()
  })
  it('EasyTier needs both executables and ignores stale metadata', async () => {
    await put('ESR/easytier-core.exe')
    await put('ESR/version.json', '{"version":"9.9.9"}')
    expect(await new Me3Manager().getEasyTierStatus()).toMatchObject({ installed: false, version: null })
  })
  it('OnlineFix directories do not count as bundle files', async () => {
    for (const name of ['steam_api64.dll', 'OnlineFix.ini', 'OnlineFix64.dll', 'winmm.dll', 'dlllist.txt', 'esl2.zip', 'tool.zip']) await fs.ensureDir(path.join(state.root, 'OnlineFix', name))
    expect((await new Me3Manager().getOnlineFixStatus()).available).toBe(false)
  })
  it('invalid ME3 update does not overwrite a working install or its version', async () => {
    await put('me3p/bin/me3.exe', 'old-core'); await put('me3p/bin/me3-launcher.exe', 'old-launcher'); await put('me3p/version.json', '{"version":"v0.1.0"}')
    const manager = new Me3Manager()
    vi.spyOn(manager as any, 'downloadFromPublisher').mockImplementation(async () => {
      const zip = new AdmZip(); zip.addFile('bin/me3.exe', Buffer.from('partial-new'))
      zip.writeZip(path.join(state.root, 'me3p/me3-windows-amd64.zip')); return { success: true }
    })
    expect((await manager.downloadMe3Portable(windowStub)).success).toBe(false)
    expect(await fs.readFile(path.join(state.root, 'me3p/bin/me3.exe'), 'utf8')).toBe('old-core')
    expect(await fs.readJson(path.join(state.root, 'me3p/version.json'))).toEqual({ version: 'v0.1.0' })
  })
  it('complete ME3 archive is recognized by a new manager instance', async () => {
    await fs.ensureDir(path.join(state.root, 'me3p'))
    const manager = new Me3Manager()
    vi.spyOn(manager as any, 'downloadFromPublisher').mockImplementation(async () => {
      const zip = new AdmZip(); for (const name of ['me3.exe', 'me3-launcher.exe']) zip.addFile('bin/' + name, Buffer.from('new'))
      zip.writeZip(path.join(state.root, 'me3p/me3-windows-amd64.zip')); return { success: true }
    })
    expect((await manager.downloadMe3Portable(windowStub)).success).toBe(true)
    expect(new Me3Manager().isMe3PortableInstalled()).toBe(true)
    expect(await new Me3Manager().getMe3PortableVersion()).toBe('v1.2.3')
  })
  it('installer failure is not reported as installed', async () => {
    await put('setup.exe')
    expect((await new Me3Manager().installMe3Installer(path.join(state.root, 'setup.exe'))).success).toBe(false)
  })
  it('installer exit zero still requires installed files', async () => {
    state.exitCode = 0; await put('setup.exe')
    expect((await new Me3Manager().installMe3Installer(path.join(state.root, 'setup.exe'))).success).toBe(false)
  })
})
