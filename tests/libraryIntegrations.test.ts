import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { nexusMods, nexusFiles, fetchNexus, nexusDownloadURL } from '../src/main/utils/nexusMods'
import { appendShortcut, saveShortcut, saveShortcuts, steamAccounts } from '../src/main/utils/steamLibrary'

const state = vi.hoisted(() => ({ root: '', json: vi.fn(), download: vi.fn(), processes: vi.fn(), open: vi.fn() }))
vi.mock('electron', () => ({
  shell: { openExternal: state.open },
  app: { isPackaged: false, getVersion: () => 'test', getAppPath: () => state.root, getPath: () => state.root },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text).reverse(),
    decryptString: (data: Buffer) => Buffer.from(data).reverse().toString('utf8'),
  },
}))
vi.mock('../src/main/utils/boundedHttps', () => ({ getHttpsJson: state.json, downloadHttpsFile: state.download }))
vi.mock('../src/main/utils/windowsProcesses', () => ({ queryWindowsProcesses: state.processes }))
beforeEach(async () => {
  state.open.mockReset()
  state.json.mockReset()
  state.download.mockReset()
  state.processes.mockReset()
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-integrations-'))
})
afterEach(async () => {
  if (path.dirname(state.root) !== path.resolve(tmpdir())) throw Error('Unsafe cleanup')
  await fs.remove(state.root)
})
const key = 'test-credential-for-local-mock'
it('keeps Nexus authentication on the API and searches with variables', async () => {
  state.json.mockResolvedValueOnce({ data: { mods: { nodes: [{ modId: 12, name: 'Camera' }] } } })
  const term = 'Camera "desk"'
  expect(await nexusMods('sekiro', term, key)).toMatchObject([{ id: '12', name: 'Camera' }])
  const [url, , headers, body] = state.json.mock.calls[0]
  expect(url).toBe('https://api.nexusmods.com/v2/graphql')
  expect(headers.apikey).toBe(key)
  expect(JSON.parse(body).variables).toEqual({ text: term, domain: 'sekiro' })
  expect(body).not.toContain(key)
  state.json.mockResolvedValueOnce({ mod_id: 23, name: 'Mod B' })
  expect(await nexusMods('sekiro', '23', key)).toMatchObject([{ id: '23' }])
  expect(state.json.mock.calls[1][0]).toBe('https://api.nexusmods.com/v1/games/sekiro/mods/23.json')
  await expect(nexusMods('sekiro', '23', 'bad')).rejects.toThrow()
})
it('excludes oversized, archived and unsupported downloads and cleans staging after failure', async () => {
  state.json.mockResolvedValueOnce({
    files: [
      { file_id: 1, file_name: 'Test.7z' },
      { file_id: 2, file_name: 'Test.rar', category_name: 'ARCHIVED' },
      { file_id: 3, file_name: 'other.exe' },
      { file_id: 4, file_name: '..\\test.zip' },
      { file_id: 5, file_name: 'large.zip', size_in_bytes: 1e9 },
    ],
  })
  const files = await nexusFiles('sekiro', '77', key)
  expect(files).toEqual([{ id: 1, name: 'Test.7z' }])
  state.json.mockResolvedValueOnce([{ URI: 'https://example.nexus-cdn.com/download' }])
  state.download.mockImplementation(async (_, file) => fs.writeFile(file, 'fixture'))
  await expect(
    fetchNexus('sekiro', '77', key, files[0], async (file) => {
      expect(await fs.readFile(file, 'utf8')).toEqual('fixture')
      throw Error('Canceled')
    })
  ).rejects.toThrow('Canceled')
  expect(JSON.stringify(state.download.mock.calls[0])).not.toContain(key)
  expect(await fs.pathExists(state.download.mock.calls[0][1])).toBe(false)
})
it.each([
  'http://files.nexusmods.com/file',
  'https://files.nexusmods.com.example.org/file',
  'https://localhost/file',
  'https://user@files.nexusmods.com/file',
])('refuses non-CDN destinations %s', (url) => {
  expect(() => nexusDownloadURL(url)).toThrow()
})
it('leaves live Steam alone, targets only a selected account, backs up once per write', async () => {
  const account = path.join(state.root, 'userdata', '1234')
  const config = path.join(account, 'config')
  const file = path.join(config, 'shortcuts.vdf')
  const options = { name: 'Example', executable: 'me3.exe', args: ['launch', '-p', 'game.me3'], cwd: state.root }
  const original = appendShortcut(null, { ...options, args: ['other'] })!
  await fs.outputFile(file, original)
  state.processes.mockResolvedValueOnce([{ name: 'steam.exe' }]).mockResolvedValue([])
  await expect(saveShortcut(account, options)).rejects.toThrow('Exit Steam')
  expect(await fs.readFile(file)).toEqual(original)
  await expect(saveShortcut(state.root, options)).rejects.toThrow()
  expect(await saveShortcut(account, options)).toBe(true)
  expect(await saveShortcut(account, options)).toBe(false)
  const files = await fs.readdir(config)
  expect(files).toHaveLength(2)
  expect(
    await fs.readFile(
      path.join(
        config,
        files.find((f) => f.endsWith('.bak'))!
      )
    )
  ).toEqual(original)
})

import { nexusAuth, nexusConnect, nexusSession, nexusLogout, nexusSignIn } from '../src/main/utils/nexusAccount'
import {
  checkUpdates,
  checkStartupUpdates,
  inferSource,
  linkSource,
  matchingDownload,
  manualDownloads,
  nexusRecord,
  trackManual,
} from '../src/main/utils/nexusTracking'
import { getModsDir } from '../src/main/utils/paths'
import { runForGame, serializeGameOperation } from '../src/main/utils/gameContext'

it('keeps the session in main, makes persistence opt-in and preserves login on invalid credentials', async () => {
  const account = path.join(state.root, 'nexus.account')
  state.json.mockResolvedValue({ name: 'Fixture', is_premium: true, key })
  expect(await nexusConnect(key, false)).toEqual({ name: 'Fixture', premium: true, remembered: false })
  expect(await fs.pathExists(account)).toBe(false)
  expect(await nexusAuth()).toBe(key)
  await nexusConnect(key, true)
  expect(await fs.readFile(account, 'utf8')).not.toContain(key)
  state.json.mockRejectedValueOnce(Error('HTTP 401'))
  await expect(nexusConnect('other-invalid-key', false)).rejects.toThrow('401')
  expect(await nexusSession()).toMatchObject({ name: 'Fixture', remembered: true })
  expect(JSON.stringify(await nexusSession())).not.toContain(key)
  await nexusLogout()
  expect(await fs.pathExists(account)).toBe(false)
  await expect(nexusAuth()).rejects.toThrow()
  vi.stubEnv('NMODM_NEXUS_APPLICATION', '')
  try {
    await expect(nexusSignIn(false)).rejects.toThrow('SSO')
  } finally {
    vi.unstubAllEnvs()
  }
})
it('isolates manual download associations by game, date and exact filename', async () => {
  const item = { id: 200, name: 'Nexus-Test.zip', version: '1.0' }
  await trackManual('42', item)
  const rows = await manualDownloads()
  expect(matchingDownload(rows, 'Nexus-Test.zip', Date.now() - 60000)).toBeUndefined()
  expect(matchingDownload(rows, 'Nexus-Test (1).zip', Date.now())).toMatchObject({ fileId: 200, id: '42' })
  expect(matchingDownload(rows, 'Nexus-Test-2.zip', Date.now())).toBeUndefined()
  expect(await runForGame('sekiro', manualDownloads)).toEqual([])
})
it('checks linked versions and retains local metadata while offline', async () => {
  const dir = path.join(getModsDir(), 'Example')
  await fs.ensureDir(dir)
  expect(inferSource('Camera-123-1-2-3-1765489912.zip')).toMatchObject({
    id: '123',
    version: '1.2.3',
    inferred: true,
  })
  const nexus = (await linkSource('Example', '123', '1.0'))!
  state.json.mockRejectedValueOnce(Error('offline'))
  const installed = [{ name: 'Example', nexus }]
  expect(await checkUpdates(installed, key)).toMatchObject({ failed: ['Example'], changed: [] })
  expect(await nexusRecord(dir)).toEqual(nexus)
  state.json.mockResolvedValueOnce({ mod_id: 123, version: '2.0' })
  expect(await checkUpdates(installed, key)).toMatchObject({ failed: [], changed: ['Example'] })
  const checked = (await nexusRecord(dir))!
  expect(checked.latest).toBe('2.0')
  expect(await checkUpdates([{ name: 'Example', nexus: checked }], key, true)).toMatchObject({ checked: 0 })
  await linkSource('Example', null, null)
  expect(await nexusRecord(dir)).toBeNull()
})
it('validates all selected Steam accounts first and never partially updates a batch', async () => {
  const one = path.join(state.root, 'userdata', '100')
  const two = path.join(state.root, 'userdata', '200')
  const shortcut = { name: 'Test', executable: 'example.exe', args: ['--test'], cwd: state.root }
  const file = (folder: string) => path.join(folder, 'config', 'shortcuts.vdf')
  await fs.ensureDir(path.dirname(file(one)))
  await fs.outputFile(file(two), 'damaged')
  expect(await steamAccounts(state.root)).toEqual(['100', '200'])
  state.processes.mockResolvedValue([])
  await expect(saveShortcuts([one, two], shortcut)).rejects.toThrow()
  expect(await fs.pathExists(file(one))).toBe(false)
  await fs.unlink(file(two))
  expect(await saveShortcuts([one, two], shortcut)).toBe(2)
  expect(await fs.readFile(file(one))).toEqual(await fs.readFile(file(two)))
})

import { setPreferences, startSteamIfRequested } from '../src/main/utils/managerSettings'
it('keeps opening Steam with the manager separate from opening Steam before a game', async () => {
  await startSteamIfRequested('app')
  await startSteamIfRequested()
  expect(state.open).not.toHaveBeenCalled()
  await setPreferences('manager', { startSteamOnOpen: true })
  await startSteamIfRequested('app')
  await startSteamIfRequested()
  expect(state.open.mock.calls).toEqual([['steam://open/main']])
  await setPreferences('manager', { startSteam: true, startSteamOnOpen: false })
  await startSteamIfRequested('app')
  await startSteamIfRequested()
  expect(state.open.mock.calls).toHaveLength(2)
})
async function setupLinkedGames() {
  state.json.mockResolvedValueOnce({ name: 'Fixture', is_premium: false })
  await nexusConnect(key, false)
  for (const game of ['nightreign', 'sekiro', 'ds3'] as const) {
    await runForGame(game, async () => {
      await fs.ensureDir(path.join(getModsDir(), 'Test'))
      await linkSource('Test', '123', '1.0')
    })
  }
  state.json.mockReset()
}
it('limits startup requests to confirmed links in visible games with distinct caches and no duplicate requests', async () => {
  await setupLinkedGames()
  const visible = ['nightreign', 'sekiro', 'sekiro'] as const
  expect(await checkStartupUpdates(visible)).toEqual({ changed: [] })
  expect(state.json).not.toHaveBeenCalled()
  await setPreferences('manager', { checkMods: true })
  await fs.outputJson(path.join(getModsDir(), 'Guessed', '.nmodm-nexus.json'), {
    ...inferSource('Guess-922-1-2-1765489912.zip'),
    inferred: true,
  })
  state.json.mockResolvedValue({ mod_id: 123, version: '2.0' })
  expect((await checkStartupUpdates(visible)).changed).toEqual(['nightreign/Test', 'sekiro/Test'])
  expect((await checkStartupUpdates(visible)).changed).toEqual([])
  expect(state.json).toHaveBeenCalledTimes(2)
  const urls = state.json.mock.calls.map(([url]) => url)
  expect(urls[0]).toContain('/eldenringnightreign/')
  expect(urls[1]).toContain('/sekiro/')
  const hidden = await runForGame('ds3', () => nexusRecord(path.join(getModsDir(), 'Test')))
  expect(hidden?.latest).toBeUndefined()
  await nexusLogout()
})
it('does not hold the per-game queue over HTTPS or update a Mod that was relinked during the request', async () => {
  await setupLinkedGames()
  await setPreferences('manager', { checkMods: true })
  state.json.mockImplementationOnce(async () => {
    await serializeGameOperation('nightreign', () => linkSource('Test', '52', '1.6'))
    return { mod_id: 123, version: '2.1' }
  })
  expect(await checkStartupUpdates(['nightreign'])).toEqual({ changed: [] })
  expect(await nexusRecord(path.join(getModsDir(), 'Test'))).toMatchObject({ id: '52', version: '1.6' })
  await nexusLogout()
})
it('stops background requests after signing out and drops the in-flight response', async () => {
  await setupLinkedGames()
  await setPreferences('manager', { checkMods: true })
  state.json.mockImplementationOnce(async () => {
    await nexusLogout()
    return { mod_id: 123, version: '2.1' }
  })
  expect(await checkStartupUpdates(['nightreign', 'sekiro'])).toEqual({ changed: [] })
  expect(state.json).toHaveBeenCalledTimes(1)
  expect((await nexusRecord(path.join(getModsDir(), 'Test')))?.latest).toBeUndefined()
})
