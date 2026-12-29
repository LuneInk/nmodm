import { mkdtemp, mkdir, writeFile, readFile, access, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { EventEmitter } from 'node:events'
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
const state = vi.hoisted(() => ({
  root: '', handlers: new Map<string, (...args: any[]) => any>(), children: [] as any[], pids: [] as number[],
  spawnError: false, killReturn: true, failKill: false, failQuery: false, autoExit: false, elevated: true, adminCreates: false, adminError: false, adminCommands: [] as string[], send: vi.fn(),
  consent: 0, dialogs: [] as any[],
}))
vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe'), relaunch: vi.fn(), exit: vi.fn() },
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => state.handlers.set(name, fn), on: () => {} },
  dialog: { showMessageBox: async (...args: any[]) => { state.dialogs.push(args.at(-1)); return { response: state.consent } } }, shell: {},
}))
vi.mock('child_process', async () => {
  const { promisify } = await import('node:util')
  return {
    exec: Object.assign(vi.fn(), { [promisify.custom]: async (cmd: string) => {
      if (cmd === 'net session') { if (!state.elevated) throw Error('Not elevated'); return { stdout: '', stderr: '' } }
      if (cmd.startsWith('powershell.exe')) {
        state.adminCommands.push(cmd)
        if (state.adminError) throw Error('UAC cancelled')
        if (state.adminCreates) state.pids.push(2000)
        return { stdout: '', stderr: '' }
      }
      if (cmd.startsWith('tasklist')) {
        if (state.failQuery) throw Error('Query denied')
        return { stdout: ['"other.exe","99","Console","1","1 K"', ...state.pids.map(pid => `"easytier-core.exe","${pid}","Console","1","1 K"`)].join('\n'), stderr: '' }
      }
      if (cmd.startsWith('taskkill')) {
        if (state.failKill) throw Error('Kill denied')
        if (state.autoExit) { for (const child of state.children) child.finish(); state.pids = [] }
        return { stdout: '', stderr: '' }
      }
      throw Error('Blocked command: ' + cmd)
    } }),
    spawn: () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1000 + state.children.length,
        killed: false, exitCode: null as number | null, signalCode: null as string | null, unref: vi.fn(),
        kill: vi.fn(() => { child.killed = state.killReturn; if (state.autoExit) queueMicrotask(() => child.finish()); return state.killReturn }),
        finish: (code = 0) => { child.exitCode = code; state.pids = state.pids.filter(pid => pid !== child.pid); child.emit('exit', code, null) },
      })
      state.children.push(child)
      queueMicrotask(() => {
        if (state.spawnError) child.emit('error', Error('Spawn denied'))
        else { state.pids.push(child.pid); child.emit('spawn') }
      })
      return child
    }, execSync: () => { throw Error('Blocked execSync') },
  }
})
import { registerIpcHandlers, blockEasyTierStarts } from '../src/main/ipcHandlers'
const invoke = (name: string, ...args: unknown[]) => state.handlers.get(name)!({}, ...args)
const start = () => invoke('easytier:start', { roomName: 'room', nodeIp: 'dhcp', networkSecret: 'secret' })
beforeEach(async () => {
  state.root = await mkdtemp(path.join(tmpdir(), 'nmodm-et-lifecycle-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
  state.children = []; state.pids = []; state.send.mockClear()
  state.spawnError = state.failKill = state.failQuery = state.autoExit = false; state.killReturn = true
  state.elevated = true; state.adminCreates = state.adminError = false
  state.adminCommands = []
  state.consent = 0; state.dialogs = []
  await mkdir(path.join(state.root, 'ESR'))
  await writeFile(path.join(state.root, 'ESR/easytier-core.exe'), 'fixture')
  await writeFile(path.join(state.root, 'ESR/wintun.dll'), 'fixture')
  registerIpcHandlers({ webContents: { send: state.send }, isDestroyed: () => false } as any)
})
afterEach(async () => {
  state.failQuery = false; state.failKill = false; state.autoExit = true
  for (const child of state.children) { child.finish(); child.emit('close', child.exitCode) }
  vi.useRealTimers(); vi.unstubAllEnvs()
  if (path.dirname(state.root) !== path.resolve(tmpdir()) || !path.basename(state.root).startsWith('nmodm-et-lifecycle-')) throw Error('Invalid cleanup root')
  await rm(state.root, { recursive: true, force: true })
})
describe('EasyTier IPC 生命周期', () => {
  it.each([{}, { e: false }])('未加密分享码 %j 在确认前不改配置、不启动进程', async encryption => {
    const configPath = path.join(state.root, 'easytier-config.json')
    await writeFile(configPath, '{"encryption":true,"networkName":"original"}')
    const room = 'ESR://' + Buffer.from(JSON.stringify({ n: 'plain-room', s: 'secret', ...encryption })).toString('base64')
    expect(await invoke('easytier:join-room', room, 'Player')).toMatchObject({ success: false, error: '已取消加入未加密房间' })
    expect(await readFile(configPath, 'utf8')).toBe('{"encryption":true,"networkName":"original"}')
    expect(state.children).toHaveLength(0)
    expect(state.dialogs[0]).toMatchObject({ defaultId: 0, cancelId: 0 })
    state.consent = 1
    expect(await invoke('easytier:join-room', room, 'Player')).toMatchObject({ success: true })
    expect(JSON.parse(await readFile(configPath, 'utf8')).encryption).toBe(false)
    expect(await readFile(path.join(state.root, 'ESR/easytier.toml'), 'utf8')).toContain('enable_encryption = false')
  })

  it('加密分享码直接保留加密设置', async () => {
    const room = 'ESR://' + Buffer.from(JSON.stringify({ n: 'secure-room', s: 'secret', e: true })).toString('base64')
    expect(await invoke('easytier:join-room', room, 'Player')).toMatchObject({ success: true })
    expect(state.dialogs).toHaveLength(0)
    expect(await readFile(path.join(state.root, 'ESR/easytier.toml'), 'utf8')).toContain('enable_encryption = true')
  })
  it('恶意分享码在任何配置写入或启动前被拒绝', async () => {
    const configPath = path.join(state.root, 'easytier-config.json')
    const outsidePath = path.join(state.root, 'ESR/outside.json')
    await writeFile(configPath, '{"keep":"config"}')
    await writeFile(outsidePath, '{"keep":"outside"}')
    const room = 'ESR://' + Buffer.from(JSON.stringify({ n: '../outside', s: 'secret' })).toString('base64')
    expect(await invoke('easytier:join-room', room, 'Player')).toMatchObject({ success: false })
    expect(await readFile(configPath, 'utf8')).toBe('{"keep":"config"}')
    expect(await readFile(outsidePath, 'utf8')).toBe('{"keep":"outside"}')
    await expect(access(path.join(state.root, 'ESR/easytier_config.json'))).rejects.toThrow()
    expect(state.children).toHaveLength(0)
  })

  it('异步启动失败返回失败且不广播运行成功', async () => {
    state.spawnError = true
    expect(await start()).toMatchObject({ success: false })
    expect(state.send).not.toHaveBeenCalledWith('easytier:status-changed', true)
  })
  it('停止等待退出事件，killed 标志不是退出证据', async () => {
    expect(await start()).toMatchObject({ success: true })
    let settled = false
    const stopping = invoke('easytier:stop').then(result => { settled = true; return result })
    await vi.waitFor(() => expect(state.children[0].kill).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    expect(await invoke('easytier:get-status')).toMatchObject({ running: true })
    state.children[0].finish()
    expect(await stopping).toMatchObject({ success: true })
  })
  it('kill=false 且强制终止失败时保留运行状态', async () => {
    await start(); state.killReturn = false; state.failKill = true; state.send.mockClear()
    expect(await invoke('easytier:stop')).toMatchObject({ success: false })
    expect(await invoke('easytier:get-status')).toMatchObject({ running: true })
    expect(state.send).not.toHaveBeenCalledWith('easytier:status-changed', false)
  })
  it('异常退出立即更新状态，并允许重新启动', async () => {
    await start(); state.children[0].finish(7)
    expect(state.send).toHaveBeenCalledWith('easytier:status-changed', false)
    expect(await start()).toMatchObject({ success: true })
    expect(state.children.length).toBe(2)
  })
  it('旧 close 事件不清空新实例或发布错误停止状态', async () => {
    await start(); const old = state.children[0]
    state.autoExit = true; await invoke('easytier:stop'); state.autoExit = false
    await start(); state.send.mockClear(); old.emit('close', 0)
    expect(state.send).not.toHaveBeenCalledWith('easytier:status-changed', false)
    expect(await start()).toMatchObject({ success: false })
    expect(state.children.length).toBe(2)
  })
  it('并发启动最多创建一个进程', async () => {
    const results = await Promise.all([start(), start()])
    expect(results.filter(result => result.success).length).toBe(1)
    expect(state.children.length).toBe(1)
  })
  it('没有跟踪句柄时，查询失败返回未知而非已停止', async () => {
    state.failQuery = true
    const result = await invoke('easytier:get-status')
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Query denied') })
    expect(result.running).toBeNull()
  })
  it('首页进程查询 IPC 保留失败', async () => {
    state.failQuery = true
    expect(await invoke('system:get-running-processes')).toMatchObject({ success: false, error: expect.stringContaining('Query denied') })
  })
  it('停止超时返回失败而非清除跟踪状态', async () => {
    await start(); vi.useFakeTimers()
    const stopping = invoke('easytier:stop')
    await vi.advanceTimersByTimeAsync(4100)
    expect(await stopping).toMatchObject({ success: false, error: expect.stringContaining('超时') })
    expect(await invoke('easytier:get-status')).toMatchObject({ running: true })
  })
  it('启动中请求停止会等待启动完成并终止同一实例', async () => {
    state.autoExit = true
    const results = await Promise.all([start(), invoke('easytier:stop')])
    expect(results.every(result => result.success)).toBe(true)
    expect(await invoke('easytier:get-status')).toMatchObject({ running: false })
  })
  it('加入房间走相同的异步启动失败路径', async () => {
    state.spawnError = true
    state.consent = 1
    const room = `ESR://${Buffer.from(JSON.stringify({ n: 'joined', s: 'secret', d: true })).toString('base64')}`
    expect(await invoke('easytier:join-room', room, 'Player')).toMatchObject({ success: false, error: 'Spawn denied' })
  })
  it('运行中拒绝切换房间且不启动第二个进程', async () => {
    await start()
    const room = `ESR://${Buffer.from(JSON.stringify({ n: 'joined', s: 'secret', d: true })).toString('base64')}`
    expect(await invoke('easytier:join-room', room, 'Player')).toMatchObject({ success: false })
    expect(state.children.length).toBe(1)
  })
  it('管理员启动必须确认系统进程，停止可清理未跟踪的进程', async () => {
    state.elevated = false; state.adminCreates = true
    expect(await start()).toMatchObject({ success: true })
    expect(state.children).toEqual([])
    const encoded = state.adminCommands[0].match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)?.[1]
    expect(encoded).toBeTruthy()
    expect(Buffer.from(encoded!, 'base64').toString('utf16le')).toContain('Start-Process -FilePath')
    expect(await invoke('easytier:get-status')).toMatchObject({ running: true })
    state.autoExit = true
    expect(await invoke('easytier:stop')).toMatchObject({ success: true })
    expect(await invoke('easytier:get-status')).toMatchObject({ running: false })
  })
  it('UAC 取消返回失败', async () => {
    state.elevated = false; state.adminError = true
    expect(await start()).toMatchObject({ success: false, error: 'UAC cancelled' })
  })
  it('EasyTier 停止失败阻止 LAN 状态清除', async () => {
    await mkdir(path.join(state.root, 'ESL'))
    await writeFile(path.join(state.root, 'ESL/lan_status.json'), '{"lan_mode_active":true}')
    await start(); state.killReturn = false; state.failKill = true
    expect(await invoke('esl:exit-lan')).toMatchObject({ success: false, message: expect.stringContaining('Kill denied') })
    const { readFile } = await import('node:fs/promises')
    expect(await readFile(path.join(state.root, 'ESL/lan_status.json'), 'utf8')).toBe('{"lan_mode_active":true}')
  })
  it('退出屏障阻止停止后排队的新启动，释放后可重试', async () => {
    await start(); state.autoExit = true
    const release = blockEasyTierStarts()
    try {
      const [stopped, restarted] = await Promise.all([invoke('easytier:stop'), start()])
      expect(stopped).toMatchObject({ success: true })
      expect(restarted).toMatchObject({ success: false })
      expect(state.children.length).toBe(1)
    } finally { release() }
    expect(await start()).toMatchObject({ success: true })
  })
})
