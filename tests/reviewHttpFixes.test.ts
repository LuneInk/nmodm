import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'
import AdmZip from 'adm-zip'

const state = vi.hoisted(() => ({ root: '', responses: [] as Array<{ chunks?: Buffer[]; headers?: Record<string, string>; status?: number; broken?: boolean; hang?: boolean }>, calls: [] as Array<{ url: string; headers: Record<string, string> }>, destroyed: 0 }))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') } }))
vi.mock('https', () => {
  const { EventEmitter } = require('events')
  const { PassThrough } = require('stream')
  return { get: (url: string, options: any, callback: Function) => {
    state.calls.push({ url, headers: options.headers })
    const scenario = state.responses.shift()
    if (!scenario) throw Error('Unexpected network request')
    const response = Object.assign(new PassThrough(), { statusCode: scenario.status ?? 200, headers: scenario.headers || {} })
    const request = Object.assign(new EventEmitter(), { destroy: () => { state.destroyed++; response.destroy() } })
    options.signal?.addEventListener('abort', () => { response.destroy(); request.emit('error', Error('aborted')) }, { once: true })
    process.nextTick(() => {
      callback(response)
      for (const chunk of scenario.chunks || []) response.write(chunk)
      if (scenario.broken) process.nextTick(() => response.destroy(Error('connection interrupted')))
      else if (!scenario.hang) response.end()
    })
    return request
  } }
})
import { getHttpsJson, downloadHttpsFile, MAX_JSON_RESPONSE_BYTES } from '../src/main/utils/boundedHttps'
import { checkSeamlessUpdate, downloadSeamlessUpdate } from '../src/main/utils/seamlessModUpdater'
import { searchPlayerRecord } from '../src/main/utils/recordSearcher'
import { isAllowedNavigation, externalWebUrl } from '../src/main/utils/navigationPolicy'
import { getModsDir } from '../src/main/utils/paths'

beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-review-http-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root); vi.stubEnv('NMODM_SEAMLESS_TOKEN', '')
  state.responses = []; state.calls = []; state.destroyed = 0
})
afterEach(async () => { vi.unstubAllEnvs(); if (path.dirname(state.root) !== path.resolve(tmpdir())) throw Error('Invalid cleanup root'); await fs.remove(state.root) })
const jsonResponse = (value: unknown) => state.responses.push({ chunks: [Buffer.from(JSON.stringify(value))] })

describe('bounded HTTP bodies', () => {
  it('decodes split UTF-8 only after collecting the complete bounded JSON', async () => {
    const body = Buffer.from('{"name":"中文"}')
    state.responses.push({ chunks: [...body].map(byte => Buffer.from([byte])) })
    expect(await getHttpsJson('https://fixture.invalid', 1000)).toEqual({ name: '中文' })
  })
  it.each(['declared', 'chunked', 'understated'])('rejects %s oversized JSON and closes the request', async kind => {
    state.responses.push({ headers: kind === 'declared' ? { 'content-length': String(MAX_JSON_RESPONSE_BYTES + 1) } : kind === 'understated' ? { 'content-length': '1' } : {}, chunks: kind === 'declared' ? [] : [Buffer.alloc(MAX_JSON_RESPONSE_BYTES), Buffer.from('x')] })
    await expect(getHttpsJson('https://fixture.invalid', 1000)).rejects.toThrow(/大小上限/)
    expect(state.destroyed).toBeGreaterThan(0)
  })
  it('accepts the exact byte limit and removes incomplete files after excess, truncation and timeout', async () => {
    const file = path.join(state.root, 'download.zip')
    state.responses.push({ chunks: [Buffer.from('12345678')] })
    await downloadHttpsFile('https://fixture.invalid', file, 8, 1000)
    expect(await fs.readFile(file, 'utf8')).toBe('12345678')
    // Existing files are never removed by a failing request.
    await expect(downloadHttpsFile('https://fixture.invalid', file, 8, 1000)).rejects.toThrow()
    expect(await fs.readFile(file, 'utf8')).toBe('12345678')
    await fs.remove(file)
    for (const response of [
      { chunks: [Buffer.from('123456789')] },
      { chunks: [Buffer.from('123')], headers: { 'content-length': '8' } },
      { chunks: [Buffer.from('123')], broken: true },
      { hang: true },
    ]) {
      state.responses.push(response)
      await expect(downloadHttpsFile('https://fixture.invalid', file, 8, 30)).rejects.toThrow()
      expect(await fs.pathExists(file)).toBe(false)
    }
  })
  it('rejects a malformed Steam ID from the first service before querying the second', async () => {
    jsonResponse([{ steamID: '76561198000000000&other=1' }])
    expect(await searchPlayerRecord('username')).toMatchObject({ success: false })
    expect(state.calls).toHaveLength(1)
  })
})

describe('seamless update credential and installation boundary', () => {
  it('fails without a runtime credential before requesting or changing files', async () => {
    expect(await checkSeamlessUpdate()).toMatchObject({ success: false })
    expect(await downloadSeamlessUpdate({ version: '1.2.3' })).toMatchObject({ success: false })
    expect(state.calls).toEqual([])
    expect(await fs.pathExists(getModsDir())).toBe(false)
  })
  it('uses a test runtime credential on both requests and installs a valid bounded archive', async () => {
    vi.stubEnv('NMODM_SEAMLESS_TOKEN', 'test-only-credential')
    jsonResponse({ success: true, data: { version: '1.2.3' } })
    expect(await checkSeamlessUpdate()).toMatchObject({ success: true, latestVersion: '1.2.3' })
    const zip = new AdmZip(); zip.addFile('SeamlessCoop/nrsc.dll', Buffer.from('fixture DLL, not executable'))
    state.responses.push({ chunks: [zip.toBuffer()] })
    await fs.outputFile(path.join(getModsDir(), 'SeamlessCoop', 'old.txt'), 'previous')
    expect(await downloadSeamlessUpdate({ version: '1.2.3' })).toMatchObject({ success: true })
    expect(state.calls.map(call => call.headers.Authorization)).toEqual(Array(2).fill('Bearer test-only-credential'))
    expect(await fs.readJson(path.join(getModsDir(), 'SeamlessCoop', 'version.json'))).toEqual({ version: '1.2.3' })
    expect((await fs.readdir(getModsDir())).sort()).toEqual(['SeamlessCoop'])
  })
  it.each(['oversized', 'invalid archive'])('preserves the installation and cleans staging on %s failure', async kind => {
    vi.stubEnv('NMODM_SEAMLESS_TOKEN', 'test-only-credential')
    const existing = path.join(getModsDir(), 'SeamlessCoop', 'keep.txt'); await fs.outputFile(existing, 'original')
    state.responses.push(kind === 'oversized' ? { headers: { 'content-length': String(513 * 1024 * 1024) } } : { chunks: [Buffer.from('not a zip')] })
    expect(await downloadSeamlessUpdate({ version: '1.2.3' })).toMatchObject({ success: false })
    expect(await fs.readFile(existing, 'utf8')).toBe('original')
    expect(await fs.readdir(getModsDir())).toEqual(['SeamlessCoop'])
  })
})

describe('window URL policy', () => {
  const renderer = path.resolve('dist/index.html')
  it('accepts the exact renderer document or development origin', () => {
    expect(isAllowedNavigation(pathToFileURL(renderer).href + '#settings', false, renderer)).toBe(true)
    expect(isAllowedNavigation('http://localhost:5173/', true, renderer)).toBe(true)
    expect(isAllowedNavigation('http://localhost:5173/', false, renderer)).toBe(false)
    expect(externalWebUrl('https://example.com/help')).toBe('https://example.com/help')
  })
  it.each(['http://localhost:5173@evil.example', 'http://localhost:51730/', 'file:///C:/other.html', 'file://server/share/page.html', 'javascript:alert(1)', 'data:text/html,test'])('rejects navigation to %s', value => {
    expect(isAllowedNavigation(value, true, renderer)).toBe(false)
    expect(isAllowedNavigation(value, false, renderer)).toBe(false)
  })
  it.each(['file:///C:/other.html', 'javascript:alert(1)', 'data:text/html,test', 'custom:payload', 'https://user@example.com', 'not a URL'])('rejects external protocol or malformed URL %s', value => {
    expect(() => externalWebUrl(value)).toThrow()
  })
})
