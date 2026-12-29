import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { EventEmitter } from 'node:events'
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'

const state = vi.hoisted(() => ({ root: '', spawnError: false, killError: false, queryError: false, brokerError: false, commands: [] as string[], spawned: [] as string[], protocol: [] as string[] }))
vi.mock('child_process', async () => {
  const { promisify } = await import('node:util')
  const { PassThrough, Writable } = await import('node:stream')
  const run = async (command: string) => {
    state.commands.push(command)
    if (command.startsWith('reg query')) return { stdout: `SteamPath    REG_SZ    ${path.join(state.root, 'Steam installation')}`, stderr: '' }
    if (command.startsWith('tasklist')) {
      if (state.queryError) throw Error('Process query denied')
      return { stdout: '"steam.exe","12345","Console","1","123 K"', stderr: '' }
    }
    if (command.startsWith('taskkill')) {
      if (state.killError) throw Error('Termination denied')
      return { stdout: '', stderr: '' }
    }
    throw Error(`Unexpected external command: ${command}`)
  }
  return {
    exec: Object.assign(vi.fn(), { [promisify.custom]: run }),
    spawn: (file: string, args: string[], options: any) => {
      state.spawned.push(file)
      if (file.endsWith('powershell.exe')) {
        expect(path.isAbsolute(file)).toBe(true)
        expect(options).toMatchObject({ shell: false, windowsHide: true })
        expect(args.slice(0, 4)).toEqual(['-NoProfile', '-NonInteractive', '-STA', '-Command'])
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() }) as any
        child.stdin = new Writable({ write(chunk, _encoding, callback) {
          const message = chunk.toString().trim(); state.protocol.push(message)
          queueMicrotask(() => {
            if (state.spawnError) return child.emit('error', Error('Spawn denied'))
            if (state.brokerError) { child.stdout.write('{"status":"error","message":"Desktop elevated"}\n'); child.emit('close', 1); return }
            child.stdout.write(JSON.stringify({ status: message === 'prepare' ? 'ready' : 'submitted' }) + '\n')
            if (message === 'launch') child.emit('close', 0)
          })
          callback()
        } })
        return child
      }
      const child = new EventEmitter() as EventEmitter & { unref: () => void }
      child.unref = vi.fn()
      // A listener avoids an unhandled test exception in the old implementation.
      child.on('error', () => {})
      queueMicrotask(() => child.emit(state.spawnError ? 'error' : 'spawn', new Error('Spawn denied')))
      return child
    },
  }
})

import { restartSteamProcesses, forceUnloadSteamclient, safeLaunchGame } from '../src/main/utils/dllManager'

beforeEach(async () => {
  state.root = await mkdtemp(path.join(tmpdir(), 'nmodm-process-'))
  state.commands = []; state.spawned = []; state.protocol = []; state.brokerError = false
  state.spawnError = state.killError = state.queryError = false
  await mkdir(path.join(state.root, 'Steam installation'))
  await writeFile(path.join(state.root, 'Steam installation/steam.exe'), 'fixture')
  const timer = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms: number, ...args: any[]) => timer(fn, ms === 2000 ? 0 : ms, ...args)) as typeof setTimeout)
})
afterEach(async () => {
  vi.restoreAllMocks()
  if (path.dirname(state.root) !== path.resolve(tmpdir()) || !path.basename(state.root).startsWith('nmodm-process-')) throw Error('Invalid cleanup root')
  await rm(state.root, { recursive: true, force: true })
})

describe('RUN-05 Steam 进程边界', () => {
  it('经固定系统 PowerShell 与桌面 broker 启动，不直接执行注册表路径', async () => {
    expect(await restartSteamProcesses()).toMatchObject({ success: true })
    expect(state.spawned).toEqual([path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')])
    expect(state.protocol).toEqual(['prepare', 'launch'])
    expect(state.commands.some(c => c.startsWith('reg query'))).toBe(false)
  })
  it('桌面不存在、已提权或身份检查失败时不终止 Steam', async () => {
    state.brokerError = true
    expect(await restartSteamProcesses()).toMatchObject({ success: false })
    expect(state.commands).toEqual([])
    expect(state.protocol).toEqual(['prepare'])
  })
  it('Steam 异步启动错误返回失败', async () => {
    state.spawnError = true
    expect(await restartSteamProcesses()).toMatchObject({ success: false })
  })
  it('Steam 终止失败不继续启动或报告成功', async () => {
    state.killError = true
    expect(await restartSteamProcesses()).toMatchObject({ success: false })
    expect(state.protocol).toEqual(['prepare'])
    expect(state.spawned.every(file => file.endsWith('powershell.exe'))).toBe(true)
  })
  it('清理 loader 终止失败不能被吞掉', async () => {
    state.killError = true
    expect(await forceUnloadSteamclient()).toMatchObject({ success: false })
  })
  it('进程查询失败不等价于没有进程', async () => {
    state.queryError = true
    expect(await forceUnloadSteamclient()).toMatchObject({ success: false })
  })
  it('普通启动的异步 spawn 错误返回失败', async () => {
    const bat = path.join(state.root, 'current.bat')
    await writeFile(bat, 'fixture')
    state.spawnError = true
    expect(await safeLaunchGame(bat, state.root)).toMatchObject({ success: false })
  })
})
