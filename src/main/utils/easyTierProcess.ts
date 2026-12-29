import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { queryWindowsProcesses, terminateWindowsProcess } from './windowsProcesses'

export interface ProcessResult { success: boolean; message?: string; error?: string }
export interface EasyTierStart { exe: string; args: string[]; elevate?: () => Promise<void> }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const exited = (child: ChildProcessWithoutNullStreams) => child.exitCode !== null || child.signalCode !== null
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export class EasyTierProcessManager {
  private child: ChildProcessWithoutNullStreams | null = null
  private serial: Promise<unknown> = Promise.resolve()
  private startBlocks = 0
  constructor(private readonly notify: (channel: string, value: string | boolean) => void) {}

  blockStarts(): () => void {
    this.startBlocks++
    let released = false
    return () => { if (!released) { released = true; this.startBlocks-- } }
  }

  private async processes() { return (await queryWindowsProcesses()).filter(row => row.name === 'easytier-core.exe') }
  async running(): Promise<boolean> {
    if (this.child && !exited(this.child)) return true
    return (await this.processes()).length > 0
  }
  private exclusive(work: () => Promise<ProcessResult>): Promise<ProcessResult> {
    const result = this.serial.then(work).catch(error => ({ success: false, error: message(error) }))
    this.serial = result
    return result
  }

  start(prepare: () => Promise<EasyTierStart>): Promise<ProcessResult> {
    return this.exclusive(async () => {
      if (this.startBlocks) return { success: false, error: '正在退出或清理连接，暂不能启动或加入房间' }
      if (await this.running()) return { success: false, error: 'EasyTier 已在运行，请先停止后再切换房间' }
      const request = await prepare()
      if (request.elevate) {
        await request.elevate()
        for (let attempt = 0; attempt < 30; attempt++) {
          if ((await this.processes()).length) {
            this.notify('easytier:status-changed', true)
            return { success: true, message: '已确认 EasyTier 管理员进程运行，日志输出受系统限制' }
          }
          await pause(100)
        }
        return { success: false, error: '管理员启动请求已完成，但未检测到 EasyTier 进程' }
      }
      const child = spawn(request.exe, request.args, { windowsHide: true, shell: false })
      this.child = child
      let spawned = false
      const finish = (code: number | null, signal?: string | null) => {
        if (this.child !== child) return
        this.child = null
        this.notify('easytier:status-changed', false)
        this.notify('easytier:log', `[系统] EasyTier 退出，代码: ${code ?? signal ?? 'unknown'}`)
      }
      child.on('exit', finish)
      child.on('close', finish)
      child.stdout.on('data', data => { if (this.child === child) this.notify('easytier:log', data.toString()) })
      child.stderr.on('data', data => { if (this.child === child) this.notify('easytier:log', `[ERROR] ${data.toString()}`) })
      await new Promise<void>((resolve, reject) => {
        child.on('error', error => {
          if (this.child === child) {
            if (!spawned) this.child = null
            this.notify('easytier:log', `[系统] EasyTier 进程错误: ${error.message}`)
          }
          reject(error)
        })
        child.once('spawn', () => { spawned = true; resolve() })
      })
      if (this.child !== child || exited(child)) return { success: false, error: 'EasyTier 启动后立即退出，请检查日志' }
      this.notify('easytier:status-changed', true)
      return { success: true, message: 'EasyTier 进程已启动' }
    })
  }

  stop(): Promise<ProcessResult> {
    return this.exclusive(async () => {
      const tracked = this.child
      if (tracked && !exited(tracked)) {
        // Attach before kill, since exit can race with the signal request.
        let cleanup = () => {}
        const ended = new Promise<boolean>(resolve => {
          const onExit = () => { cleanup(); resolve(true) }
          const timer = setTimeout(() => { cleanup(); resolve(false) }, 1000)
          cleanup = () => { clearTimeout(timer); tracked.off('exit', onExit); tracked.off('close', onExit) }
          tracked.once('exit', onExit); tracked.once('close', onExit)
        })
        let signalled = false
        try { signalled = tracked.kill() } catch {}
        if (signalled) await ended
        else cleanup()
      }
      const remaining = await this.processes()
      const failures: string[] = []
      for (const row of remaining) {
        try { await terminateWindowsProcess(row.pid, true) }
        catch (error) { failures.push(`PID ${row.pid}: ${message(error)}`) }
      }
      // OS queries also cover elevated/external processes without a Node handle.
      for (let attempt = 0; attempt < 30; attempt++) {
        const active = await this.processes()
        if (!active.length) {
          if (this.child === tracked) this.child = null
          this.notify('easytier:status-changed', false)
          return { success: true, message: '已确认 EasyTier 服务停止' }
        }
        if (failures.length) return { success: false, error: `EasyTier 仍在运行；${failures.join('；')}` }
        await pause(100)
      }
      return { success: false, error: '等待 EasyTier 退出超时，进程仍在运行，请重试' }
    })
  }
}
