import { spawn } from 'child_process'
import * as path from 'path'
import script from './steamDesktopBroker.ps1?raw'

export interface SteamRestartBroker { launch(): Promise<void>; cancel(): void }

/** A verified, existing medium-integrity Explorer performs the final ShellExecute. */
export async function prepareSteamRestart(): Promise<SteamRestartBroker> {
  if (process.platform !== 'win32') throw new Error('Steam 桌面启动仅支持 Windows')
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const executable = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Fixed source is one argv element. Stdin carries only protocol words.
  const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { cwd: system, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false })
  let ready = false, submitted = false, launched = false, finished = false
  let buffer = '', outputBytes = 0, stderr = ''
  let resolveReady!: () => void, rejectReady!: (error: Error) => void
  let resolveDone!: () => void, rejectDone!: (error: Error) => void
  const readiness = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const completion = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
  void completion.catch(() => {})
  const timer = setTimeout(() => fail(new Error('Steam 桌面启动超时')), 45000)
  const fail = (error: Error) => {
    if (finished) return
    finished = true; clearTimeout(timer)
    rejectReady(error); rejectDone(error)
    child.stdin.destroy(); child.kill()
  }
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  child.stderr.on('error', fail)
  child.stdout.on('data', (chunk: Buffer) => {
    outputBytes += chunk.length
    if (outputBytes > 16384) return fail(new Error('桌面启动响应超出上限'))
    buffer += chunk.toString('utf8')
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1)
      if (!line) continue
      try {
        const message = JSON.parse(line)
        if (message.status === 'ready' && !ready) { ready = true; resolveReady() }
        else if (message.status === 'submitted' && launched && !submitted) submitted = true
        else throw new Error(message.status === 'error' && typeof message.message === 'string' ? message.message : '桌面启动响应无效')
      } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
    }
  })
  child.stderr.on('data', (chunk: Buffer) => {
    outputBytes += chunk.length
    if (outputBytes > 16384) return fail(new Error('桌面启动响应超出上限'))
    stderr += chunk.toString('utf8')
  })
  child.once('close', code => {
    if (finished) return
    if (code !== 0 || !submitted) return fail(new Error(stderr.trim() || '无法使用普通权限桌面启动 Steam，请手动启动'))
    finished = true; clearTimeout(timer); resolveDone()
  })
  child.stdin.write('prepare\n')
  await readiness
  return {
    async launch() {
      if (launched) throw new Error('Steam 启动请求已发送')
      launched = true
      if (!finished) child.stdin.end('launch\n')
      await completion
    },
    cancel() { fail(new Error('Steam 启动已取消')) },
  }
}
