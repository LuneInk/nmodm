import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import AdmZip from 'adm-zip'
import { createHash } from 'node:crypto'

const state = vi.hoisted(() => ({
  root: '',
  packaged: false,
  manifest: { version: 'fixture', bytes: 0, sha256: '' },
}))
vi.mock('../resources/bundled-onlinefix/manifest.json', () => ({ default: state.manifest }))
vi.mock('electron', () => ({ app: { get isPackaged() { return state.packaged }, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') } }))
vi.mock('child_process', () => ({ spawn: () => { throw Error('Native execution forbidden') } }))
vi.mock('https', () => ({ get: () => { throw Error('Network forbidden') } }))
import { applyCrack, removeCrack } from '../src/main/utils/crackManager'
import { ensureOnlineFixResources, onlineFixResourceStatus } from '../src/main/utils/onlineFixResources'
import { deployEsl, prepareEslLaunch } from '../src/main/utils/eslDeployment'

const resourceDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
const core = ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll']
const at = (...p: string[]) => path.join(state.root, ...p)
// Exercise the legacy file transactions without distributing or running
// third-party binaries. Even the files named .exe or .dll contain only text.
function bundleFixture() {
  const inner = new AdmZip()
  const files = [
    'steamclient_loader.exe',
    'steamclient.dll',
    'steamclient64.dll',
    'steam_api64.dll',
    'unsteam64.dll',
    'ColdClientLoader.ini',
    'unsteam.ini',
    'steam_settings/configs.user.ini',
  ]
  for (const file of files) inner.addFile('ESL/' + file, Buffer.from('MZ inert fixture ' + file))
  inner.addFile('ESL/steam_settings/custom_broadcasts.txt', Buffer.from('192.168.0.1\n'))
  const outer = new AdmZip()
  for (const name of [...core, 'steam_api64.dll']) outer.addFile(name, Buffer.from('inert fixture ' + name))
  outer.addFile('esl2.zip', inner.toBuffer())
  const bytes = outer.toBuffer()
  state.manifest.bytes = bytes.length
  state.manifest.sha256 = createHash('sha256').update(bytes).digest('hex')
  return bytes
}

beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-bundled-'))
  state.packaged = false
  await fs.outputFile(at('resources/bundled-onlinefix/OnlineFix.zip'), bundleFixture())
  await fs.outputFile(at('Game/nightreign.exe'), 'MZ inert fixture')
  await fs.outputFile(at('OnlineFix/gconfig.ini'), at('Game/nightreign.exe'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  if (resourceDescriptor) Object.defineProperty(process, 'resourcesPath', resourceDescriptor)
  else Reflect.deleteProperty(process, 'resourcesPath')
  if (path.dirname(state.root) !== path.resolve(tmpdir())) throw Error('Invalid fixture root')
  await fs.remove(state.root)
})

describe('bundled OnlineFix', () => {
  it('reports bundled availability without extracting or changing game files', async () => {
    expect(await onlineFixResourceStatus()).toMatchObject({ available: true, source: 'bundled', eslAvailable: true })
    expect(await fs.pathExists(at('OnlineFix/OnlineFix64.dll'))).toBe(false)
    expect(await fs.readdir(at('Game'))).toEqual(['nightreign.exe'])
  })
  it('applies offline beside the game executable and restores the first originals after repeated apply', async () => {
    await fs.outputFile(at('Game/winmm.dll'), 'original dll')
    expect((await applyCrack()).success).toBe(true)
    for (const file of core) expect(await fs.readFile(at('Game', file))).toEqual(await fs.readFile(at('OnlineFix', file)))
    expect((await applyCrack()).success).toBe(true)
    expect((await removeCrack()).success).toBe(true)
    expect(await fs.readFile(at('Game/winmm.dll'), 'utf8')).toBe('original dll')
    expect(await fs.pathExists(at('Game/OnlineFix64.dll'))).toBe(false)
    expect(await fs.readFile(at('OnlineFix/gconfig.ini'), 'utf8')).toBe(at('Game/nightreign.exe'))
  }, 20000)
  it('rejects a damaged built-in archive without changing the game', async () => {
    const file = at('resources/bundled-onlinefix/OnlineFix.zip')
    const bytes = await fs.readFile(file); bytes[100] ^= 1
    await fs.writeFile(file, bytes)
    expect((await applyCrack()).success).toBe(false)
    expect(await fs.readdir(at('Game'))).toEqual(['nightreign.exe'])
  })
  it('reads packaged resources from the extracted app while deploying into the portable data directory', async () => {
    state.packaged = true
    const resources = at('temporary-app/resources')
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources })
    await fs.copy(at('resources/bundled-onlinefix'), path.join(resources, 'bundled-onlinefix'))
    expect((await applyCrack()).success).toBe(true)
    expect(await fs.pathExists(at('Game/OnlineFix64.dll'))).toBe(true)
    expect(await fs.pathExists(at('OnlineFix/OnlineFix64.dll'))).toBe(true)
    expect(await fs.pathExists(path.join(resources, 'OnlineFix'))).toBe(false)
  }, 20000)
  it('prefers a local update archive over the bundled baseline and does not downgrade it', async () => {
    const zip = new AdmZip()
    for (const file of core) zip.addFile(file, Buffer.from('local-update-' + file))
    zip.writeZip(at('OnlineFix/OnlineFix.zip'))
    expect((await ensureOnlineFixResources()).success).toBe(true)
    expect(await fs.readFile(at('OnlineFix/OnlineFix64.dll'), 'utf8')).toBe('local-update-OnlineFix64.dll')
    expect((await ensureOnlineFixResources()).success).toBe(true)
    expect(await fs.readFile(at('OnlineFix/OnlineFix64.dll'), 'utf8')).toBe('local-update-OnlineFix64.dll')
  })
  it('fills missing ESL from the baseline without downgrading an extracted local core', async () => {
    for (const name of core) await fs.outputFile(at('OnlineFix', name), 'newer-local-' + name)
    expect((await ensureOnlineFixResources(['esl2.zip'])).success).toBe(true)
    expect(await fs.pathExists(at('OnlineFix/esl2.zip'))).toBe(true)
    for (const name of core) expect(await fs.readFile(at('OnlineFix', name), 'utf8')).toBe('newer-local-' + name)
  }, 20000)
  it('normalizes ESL wrapper and retains existing player and network settings on redeploy', async () => {
    const user = '[user::general]\naccount_name=Keep Me\naccount_steamid=76561198000000001\nlanguage=english\n'
    await fs.outputFile(at('ESL/steam_settings/configs.user.ini'), user)
    await fs.outputFile(at('ESL/steam_settings/custom_broadcasts.txt'), '10.0.0.5\n')
    expect((await deployEsl()).success).toBe(true)
    expect(await fs.pathExists(at('ESL/steamclient_loader.exe'))).toBe(true)
    expect(await fs.pathExists(at('ESL/ESL'))).toBe(false)
    expect((await deployEsl()).success).toBe(true)
    expect(await fs.readFile(at('ESL/steam_settings/configs.user.ini'), 'utf8')).toBe(user)
    expect(await fs.readFile(at('ESL/steam_settings/custom_broadcasts.txt'), 'utf8')).toBe('10.0.0.5\n')
  }, 30000)
  it('builds a background environment for the configured game, independent of the manager filename', async () => {
    expect((await deployEsl()).success).toBe(true)
    const game = at('游戏 with spaces/nightreign.exe')
    await fs.outputFile(game, 'MZ inert fixture')
    const launch = await prepareEslLaunch(game)
    expect(launch.executable).toBe(at('ESL/steam.exe'))
    expect(launch.args).toEqual([])
    expect(await fs.readFile(at('ESL/steam.exe'))).toEqual(await fs.readFile(at('ESL/steamclient_loader.exe')))
    const ini = await fs.readFile(at('ESL/ColdClientLoader.ini'), 'utf8')
    expect(ini).toContain('Exe=' + game)
    expect(ini).toContain('Mode=2')
    expect(ini).not.toContain('Nmodm.exe')
    expect(await fs.readFile(at('ESL/steam_settings/custom_broadcasts.txt'), 'utf8')).not.toContain('192.168.')
  }, 20000)
})
