import { queryWindowsProcesses, terminateWindowsProcess, type WindowsProcess } from './windowsProcesses'

const TARGET_PROCESSES = ['nightreign.exe', 'me3.exe', 'me3-launcher.exe', 'winipbroadcast.exe', 'easytier-core.exe', 'steamclient_loader.exe']
export interface ProcessDetailStatus {
  name: string
  pid?: number
  status: 'terminated_gracefully' | 'force_killed' | 'not_found' | 'access_denied' | 'error'
  message?: string
}
export interface CleanupResult { success: boolean; killed: string[]; details: ProcessDetailStatus[]; message: string; error?: string }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const stillRunning = (rows: WindowsProcess[], target: WindowsProcess) => rows.some(row => row.pid === target.pid && row.name === target.name)

export async function getRunningGameProcesses(): Promise<string[]> {
  return [...new Set((await queryWindowsProcesses()).filter(row => TARGET_PROCESSES.includes(row.name)).map(row => row.name))]
}

let activeCleanup: Promise<CleanupResult> | null = null
export function cleanupGameProcesses(): Promise<CleanupResult> {
  if (activeCleanup) return activeCleanup
  activeCleanup = cleanup().finally(() => { activeCleanup = null })
  return activeCleanup
}

async function cleanup(): Promise<CleanupResult> {
  const details: ProcessDetailStatus[] = []
  const killed: string[] = []
  try {
    const targets = (await queryWindowsProcesses()).filter(row => TARGET_PROCESSES.includes(row.name) && row.pid !== process.pid)
    if (!targets.length) return { success: true, killed, details, message: '未检测到目标进程' }
    const failures = new Map<number, string>()
    for (const target of targets) {
      try { await terminateWindowsProcess(target.pid) }
      catch (error) { failures.set(target.pid, message(error)) }
    }
    await new Promise(resolve => setTimeout(resolve, 2000))
    const afterGrace = await queryWindowsProcesses()
    const remaining = targets.filter(target => stillRunning(afterGrace, target))
    for (const target of targets.filter(target => !stillRunning(afterGrace, target))) {
      if (!killed.includes(target.name)) killed.push(target.name)
      details.push({ ...target, status: 'terminated_gracefully', message: '已确认进程退出' })
    }
    if (remaining.length) {
      for (const target of remaining) {
        try { await terminateWindowsProcess(target.pid, true); failures.delete(target.pid) }
        catch (error) { failures.set(target.pid, message(error)) }
      }
      await new Promise(resolve => setTimeout(resolve, 250))
      const final = await queryWindowsProcesses()
      for (const target of remaining) {
        if (stillRunning(final, target)) {
          const error = failures.get(target.pid) || '终止请求已发送，但进程仍在运行'
          details.push({ ...target, status: /拒绝访问|access.*denied/i.test(error) ? 'access_denied' : 'error', message: error })
        } else {
          if (!killed.includes(target.name)) killed.push(target.name)
          details.push({ ...target, status: 'force_killed', message: '已确认进程退出' })
        }
      }
    }
    const failed = details.filter(detail => detail.status === 'access_denied' || detail.status === 'error')
    if (failed.length) {
      const error = `未能清理: ${failed.map(detail => `${detail.name} (PID ${detail.pid}): ${detail.message}`).join('；')}`
      return { success: false, killed, details, message: `已确认 ${killed.length} 类进程退出；${error}`, error }
    }
    return { success: true, killed, details, message: `已确认本次目标进程退出: ${killed.join(', ')}` }
  } catch (error) {
    const text = `进程清理未完成，状态查询失败: ${message(error)}`
    return { success: false, killed, details, message: text, error: text }
  }
}
