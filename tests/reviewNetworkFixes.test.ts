import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'

const state = vi.hoisted(() => ({ root: '', calls: [] as Array<{ file: string; args: string[] }>, values: new Map<string, string>(), tcp: { autoTuning: 'restricted', congestionProvider: 'cubic', ecn: 'disabled', rss: 'disabled' }, denyNetsh: false, denySnapshot: false, adapters: ['{11111111-1111-1111-1111-111111111111}'] }))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') } }))
const interfaces = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces'
const registry = vi.hoisted(() => ({ missing: '', denied: '' }))
vi.mock('child_process', async () => {
  const { promisify } = await import('util')
  return {
    exec: Object.assign(vi.fn(), { [promisify.custom]: async (command: string) => {
      if (command === 'whoami /groups') return { stdout: 'S-1-16-12288' }
      throw Error('Shell command blocked')
    } }),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: async (file: string, args: string[]) => {
      state.calls.push({ file, args })
      if (file.endsWith('powershell.exe')) return { stdout: JSON.stringify(state.tcp) }
      if (file.endsWith('netsh.exe')) {
        if (state.denyNetsh) throw Error('simulated TCP command failure')
        const setting = args.at(-1)!.split('=')
        const key = ({ autotuninglevel: 'autoTuning', congestionprovider: 'congestionProvider', ecncapability: 'ecn', rss: 'rss' } as const)[setting[0]]
        state.tcp[key] = setting[1]
        return { stdout: '' }
      }
      if (!file.endsWith('reg.exe')) throw Error('Native executable blocked')
      if (args[0] === 'query' && (args[1] === registry.missing || args[1] === registry.denied)) throw Error('Registry query failed')
      if (args[0] === 'query' && args.length === 2) return { stdout: state.adapters.map(adapter => interfaces.replace('HKLM', 'HKEY_LOCAL_MACHINE') + '\\' + adapter).join('\n') }
      const key = `${args[1]}|${args[args.indexOf('/v') + 1]}`
      if (args[0] === 'query') return { stdout: `${args.at(-1)} REG_DWORD ${state.values.get(key) || '0x2'}` }
      if (args[0] === 'delete') state.values.delete(key)
      else state.values.set(key, args[args.indexOf('/d') + 1])
      return { stdout: '' }
    } }),
  }
})
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('module')
  const actual = createRequire(import.meta.url)('fs-extra')
  return { ...actual, rename: async (from: string, to: string) => {
    if (state.denySnapshot && to.endsWith('network-optimization-state.json')) throw Error('snapshot disk full')
    return actual.rename(from, to)
  } }
})
import { applyNetworkOptimizations, restoreNetworkDefaults } from '../src/main/utils/networkOptimizer'

beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-review-network-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
  state.calls = []; state.values = new Map(); state.adapters = ['{11111111-1111-1111-1111-111111111111}']; state.denyNetsh = false; state.denySnapshot = false
  state.tcp = { autoTuning: 'restricted', congestionProvider: 'cubic', ecn: 'disabled', rss: 'disabled' }
  registry.missing = ''; registry.denied = ''
})
afterEach(async () => { vi.unstubAllEnvs(); if (path.dirname(state.root) !== path.resolve(tmpdir())) throw Error('Invalid cleanup root'); await fs.remove(state.root) })
const snapshot = () => path.join(state.root, 'network-optimization-state.json')
const mutations = () => state.calls.filter(call => call.file.endsWith('netsh.exe') || call.args[0] === 'add' || call.args[0] === 'delete')

describe('complete network optimization restoration', () => {
  it('backs up every changed value, retains first originals on repeated apply and restores all parameters', async () => {
    const originalTcp = { ...state.tcp }
    expect(await applyNetworkOptimizations()).toMatchObject({ success: true })
    const first = await fs.readFile(snapshot())
    expect(JSON.parse(first.toString())).toMatchObject({ gpuPriority: '0x2', gamePriority: '0x2', tcp: originalTcp })
    expect(await applyNetworkOptimizations()).toMatchObject({ success: true })
    expect(await fs.readFile(snapshot())).toEqual(first)
    expect(await restoreNetworkDefaults()).toMatchObject({ success: true })
    expect(state.tcp).toEqual(originalTcp)
    expect([...state.values.values()]).toEqual(Array(6).fill('2'))
    expect(await fs.pathExists(snapshot())).toBe(false)
    expect(mutations().every(call => path.isAbsolute(call.file))).toBe(true)
    expect(state.calls.some(call => call.args.includes('supplemental') && call.args.includes('template=internet'))).toBe(true)
  })
  it('does not change network adapters added after the snapshot', async () => {
    expect(await applyNetworkOptimizations()).toMatchObject({ success: true })
    state.adapters.push('{22222222-2222-2222-2222-222222222222}')
    const key = `${interfaces}\\{22222222-2222-2222-2222-222222222222}|TcpAckFrequency`
    state.values.set(key, '9')
    expect(await restoreNetworkDefaults()).toMatchObject({ success: true })
    expect(state.values.get(key)).toBe('9')
    expect(state.calls.filter(call => call.args[0] === 'add' || call.args[0] === 'delete').some(call => call.args[1].endsWith('{22222222-2222-2222-2222-222222222222}'))).toBe(false)
  })
  it('restores a disconnected saved interface and the legacy root fallback without losing originals', async () => {
    expect(await applyNetworkOptimizations()).toMatchObject({ success: true })
    const saved = await fs.readJson(snapshot())
    saved.perInterface[interfaces] = { tcpAckFrequency: '3', tcpNoDelay: '4' }
    await fs.writeJson(snapshot(), saved)
    state.adapters = []
    expect(await restoreNetworkDefaults()).toMatchObject({ success: true })
    expect(state.values.get(`${interfaces}|TcpAckFrequency`)).toBe('3')
    expect([...state.values.values()].filter(value => value === '2')).toHaveLength(6)
  })
  it('rejects a persisted registry path outside the known interface scope', async () => {
    expect(await applyNetworkOptimizations()).toMatchObject({ success: true })
    const saved = await fs.readJson(snapshot())
    saved.perInterface['HKLM\\SOFTWARE\\Other'] = { tcpAckFrequency: '1', tcpNoDelay: '1' }
    await fs.writeJson(snapshot(), saved); state.calls = []
    expect(await restoreNetworkDefaults()).toMatchObject({ success: false })
    expect(state.calls).toEqual([])
    expect(await fs.pathExists(snapshot())).toBe(true)
  })
  it('skips a removed registry key and restores the remaining adapter, global and TCP values', async () => {
    const originalTcp = { ...state.tcp }
    state.adapters.push('{22222222-2222-2222-2222-222222222222}')
    expect(await applyNetworkOptimizations()).toMatchObject({ success: true })
    const saved = await fs.readJson(snapshot())
    registry.missing = `${interfaces}\\${state.adapters.shift()}`
    saved.perInterface[registry.missing] = { tcpAckFrequency: '未设置', tcpNoDelay: '未设置' }
    await fs.writeJson(snapshot(), saved); state.calls = []
    expect(await restoreNetworkDefaults()).toMatchObject({ success: true })
    expect(mutations().some(call => call.args[1] === registry.missing)).toBe(false)
    expect(state.tcp).toEqual(originalTcp)
    expect(state.values.get(`${interfaces}\\${state.adapters[0]}|TcpAckFrequency`)).toBe('2')
    expect(await fs.pathExists(snapshot())).toBe(false)
  })
  it('does not mistake a denied registry key for a removed adapter or discard its backup', async () => {
    expect(await applyNetworkOptimizations()).toMatchObject({ success: true })
    registry.denied = `${interfaces}\\${state.adapters[0]}`
    const saved = await fs.readFile(snapshot()); state.calls = []
    expect(await restoreNetworkDefaults()).toMatchObject({ success: false })
    expect(mutations()).toEqual([])
    expect(await fs.readFile(snapshot())).toEqual(saved)
  })
  it('refuses changes if the originals cannot be saved', async () => {
    state.denySnapshot = true
    expect(await applyNetworkOptimizations()).toMatchObject({ success: false })
    expect(mutations()).toEqual([])
  })
  it('reports partial failure and retains originals until a successful restore', async () => {
    state.denyNetsh = true
    const applied = await applyNetworkOptimizations()
    expect(applied.success).toBe(false)
    expect(applied.log.join(' ')).not.toContain('全部应用完成')
    expect(await fs.pathExists(snapshot())).toBe(true)
    expect(await restoreNetworkDefaults()).toMatchObject({ success: false })
    expect(await fs.pathExists(snapshot())).toBe(true)
    state.denyNetsh = false
    expect(await restoreNetworkDefaults()).toMatchObject({ success: true })
  })
  it('rejects malicious TCP restore strings before running any process', async () => {
    expect(await applyNetworkOptimizations()).toMatchObject({ success: true })
    const value = await fs.readJson(snapshot()); value.tcp.ecn = 'enabled & echo injected'
    await fs.writeJson(snapshot(), value)
    state.calls = []
    expect(await restoreNetworkDefaults()).toMatchObject({ success: false })
    expect(state.calls).toEqual([])
  })
})
