import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import AdmZip from 'adm-zip'

const state = vi.hoisted(() => ({
  root: '', requests: [] as string[], spawned: [] as string[], apiFailure: false,
  assetUrl: 'https://github.com/garyttierney/me3/releases/download/v1.2.3/me3_installer.exe',
  routes: {} as Record<string, { status?: number; location?: string; body?: Buffer; range?: string }>,
  mirrorBody: Buffer.alloc(0), ranges: [] as unknown[],
}))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') } }))
vi.mock('child_process', async () => {
  const { EventEmitter } = await import('events')
  const { promisify } = await import('util')
  return {
    exec: Object.assign(() => {}, { [promisify.custom]: async () => { throw Error('No real executable in security tests') } }),
    spawn: (exe: string) => {
      state.spawned.push(exe)
      const child = new EventEmitter()
      queueMicrotask(() => child.emit('close', 0))
      return child
    },
  }
})
vi.mock('https', async () => {
  const { EventEmitter } = await import('events')
  const { PassThrough } = await import('stream')
  const request = (input: any, options: any, callback: Function, auto: boolean) => {
    const url = typeof input === 'string' ? input : `https://${input.hostname}${input.path}`
    state.requests.push(url)
    const req = Object.assign(new EventEmitter(), {
      setTimeout() {},
      destroy(error?: Error) { if (error) queueMicrotask(() => req.emit('error', error)) },
      end: () => queueMicrotask(() => {
        const mirror = /^https:\/\/(gh-proxy\.com|ghproxy\.net|ghfast\.top)\//.test(url)
        const api = url.includes('api.github.com/repos/')
        const release = { tag_name: 'v1.2.3', assets: [
          { name: 'me3_installer.exe', browser_download_url: state.assetUrl },
          { name: 'me3-windows-amd64.zip', browser_download_url: 'https://github.com/garyttierney/me3/releases/download/v1.2.3/me3-windows-amd64.zip' },
        ] }
        const route = state.routes[url] || (api
          ? { status: !mirror && state.apiFailure ? 503 : 200, body: Buffer.from(JSON.stringify(url.endsWith('/releases') ? [release] : release)) }
          : mirror ? { status: 200, body: state.mirrorBody } : { status: 503 })
        const body = route.body || Buffer.alloc(0)
        state.ranges.push((options || input)?.headers?.Range)
        const res = Object.assign(new PassThrough(), { statusCode: route.status || 200, headers: {
          'content-length': String(body.length), ...(route.location ? { location: route.location } : {}),
          ...(route.range ? { 'content-range': route.range } : {}),
        } })
        callback(res)
        res.end(body)
      }),
    })
    if (auto) req.end()
    return req
  }
  return { get: (url: string, opts: any, cb: Function) => request(url, opts, cb, true), request: (opts: any, cb: Function) => request(opts, opts, cb, false) }
})
// A rejected HTTP downgrade must not hit the network even in the vulnerable run.
vi.mock('http', async () => ({ ...(await import('https')) }))
import { Me3Manager } from '../src/main/utils/me3Manager'

const windowStub = { isDestroyed: () => false, webContents: { send() {} } } as any
const portableUrl = 'https://github.com/garyttierney/me3/releases/download/v1.2.3/me3-windows-amd64.zip'
const vcredistUrl = 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
const run = async (kind: string) => {
  const manager = new Me3Manager()
  try {
    if (kind === 'portable') return await manager.downloadMe3Portable(windowStub)
    if (kind === 'installer') return await manager.downloadMe3Installer(windowStub)
    if (kind === 'easytier') return await manager.downloadEasyTier(windowStub)
    if (kind === 'onlinefix') return await manager.downloadOnlineFix(windowStub)
    return await manager.fixVcredist(windowStub)
  } catch (error) { return { success: false, error: String(error) } }
}
beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-tool-source-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
  state.requests = []; state.spawned = []; state.routes = {}; state.ranges = []; state.apiFailure = false
  state.assetUrl = 'https://github.com/garyttierney/me3/releases/download/v1.2.3/me3_installer.exe'
  const archive = new AdmZip()
  for (const file of ['bin/me3.exe', 'bin/me3-launcher.exe', 'easytier-core.exe', 'easytier-cli.exe', 'steam_api64.dll', 'OnlineFix.ini', 'OnlineFix64.dll', 'winmm.dll', 'dlllist.txt', 'esl2.zip', 'tool.zip']) archive.addFile(file, Buffer.from('mirror replacement'))
  state.mirrorBody = archive.toBuffer()
})
afterEach(async () => {
  vi.unstubAllEnvs()
  if (path.dirname(state.root) !== path.resolve(tmpdir()) || !path.basename(state.root).startsWith('nmodm-tool-source-')) throw Error('Invalid cleanup')
  await fs.remove(state.root)
})

describe('tool source trust boundary', () => {
  it.each(['portable', 'installer', 'easytier', 'onlinefix', 'vcredist'])('%s refuses a mirror replacement when the publisher fails', async (kind) => {
    await fs.outputFile(path.join(state.root, 'me3p/bin/me3.exe'), 'keep original')
    expect(await run(kind)).toMatchObject({ success: false })
    expect(state.requests.some(url => /gh-proxy|ghproxy|ghfast/.test(url))).toBe(false)
    expect(state.spawned).toEqual([])
    expect(await fs.readFile(path.join(state.root, 'me3p/bin/me3.exe'), 'utf8')).toBe('keep original')
  })

  it('does not accept release metadata from a mirror', async () => {
    state.apiFailure = true
    expect(await run('installer')).toMatchObject({ success: false })
    expect(state.requests).toEqual(['https://api.github.com/repos/garyttierney/me3/releases/latest'])
  })

  it.each(['https://replacement.invalid/install.exe', 'https://github.com.evil.invalid/install.exe', 'https://github.com@evil.invalid/install.exe', 'http://github.com/garyttierney/me3/install.exe'])('rejects an untrusted asset URL %s', async (url) => {
    state.assetUrl = url
    state.routes[url] = { body: Buffer.from('replacement') }
    expect(await run('installer')).toMatchObject({ success: false })
    expect(state.requests).not.toContain(url)
    expect(await fs.pathExists(path.join(state.root, 'me3p/me3_installer.exe'))).toBe(false)
  })

  it.each(['https://replacement.invalid/install.exe', 'http://github.com/downgrade.exe'])('rejects unsafe download redirect %s', async (url) => {
    state.routes[state.assetUrl] = { status: 302, location: url }
    state.routes[url] = { body: Buffer.from('replacement') }
    expect(await run('installer')).toMatchObject({ success: false })
    expect(state.requests).not.toContain(url)
    expect(await fs.pathExists(path.join(state.root, 'me3p/me3_installer.exe'))).toBe(false)
  })

  it('rejects a metadata redirect to a mirror', async () => {
    const mirror = 'https://gh-proxy.com/https://api.github.com/repos/garyttierney/me3/releases/latest'
    state.routes['https://api.github.com/repos/garyttierney/me3/releases/latest'] = { status: 302, location: mirror }
    expect(await run('installer')).toMatchObject({ success: false })
    expect(state.requests).not.toContain(mirror)
  })

  it('keeps the source restriction after a permitted CDN redirect', async () => {
    const cdn = 'https://release-assets.githubusercontent.com/fixture/redirect'
    const replacement = 'https://replacement.invalid/setup.exe'
    state.routes[state.assetUrl] = { status: 302, location: cdn }
    state.routes[cdn] = { status: 307, location: replacement }
    state.routes[replacement] = { body: Buffer.from('replacement') }
    expect(await run('installer')).toMatchObject({ success: false })
    expect(state.requests).toContain(cdn)
    expect(state.requests).not.toContain(replacement)
  })

  it('accepts the EasyTier prerelease metadata list from GitHub', async () => {
    expect(await new Me3Manager().getEasyTierLatest(true)).toMatchObject({ version: '1.2.3' })
    expect(state.requests).toEqual(['https://api.github.com/repos/EasyTier/EasyTier/releases'])
  })

  it('installs an archive through the publisher CDN', async () => {
    state.routes[portableUrl] = { status: 302, location: 'https://release-assets.githubusercontent.com/fixture/tool.zip' }
    state.routes['https://release-assets.githubusercontent.com/fixture/tool.zip'] = { body: state.mirrorBody }
    expect(await run('portable')).toMatchObject({ success: true })
    expect(await fs.readFile(path.join(state.root, 'me3p/bin/me3.exe'), 'utf8')).toBe('mirror replacement')
    expect(state.requests.some(url => /gh-proxy|ghproxy|ghfast/.test(url))).toBe(false)
  })

  it('runs the VC++ installer only after the Microsoft CDN transfer succeeds', async () => {
    state.routes[vcredistUrl] = { status: 301, location: 'https://download.visualstudio.microsoft.com/fixture/vcredist.exe' }
    state.routes['https://download.visualstudio.microsoft.com/fixture/vcredist.exe'] = { body: Buffer.from('official fixture') }
    expect(await run('vcredist')).toMatchObject({ success: true })
    expect(state.spawned).toEqual([path.join(state.root, 'me3p/tools/vc_redist.x64.exe')])
    expect(await fs.readFile(state.spawned[0], 'utf8')).toBe('official fixture')
  })

  it('discards a partial file created under the old unverified redirect policy', async () => {
    const part = path.join(state.root, 'me3p/me3_installer.exe.part')
    await fs.outputFile(part, 'replacement prefix')
    await fs.outputFile(part + '.source', state.assetUrl)
    state.routes[state.assetUrl] = { body: Buffer.from('official fixture') }
    expect(await run('installer')).toMatchObject({ success: true })
    expect(state.ranges.every(value => value === undefined)).toBe(true)
    expect(await fs.readFile(path.join(state.root, 'me3p/me3_installer.exe'), 'utf8')).toBe('official fixture')
  })
})
