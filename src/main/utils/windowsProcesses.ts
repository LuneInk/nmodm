import { exec } from 'child_process'
import { promisify } from 'util'

const execAsync = promisify(exec)
export interface WindowsProcess { name: string; pid: number }

/** Query failure is unknown state, never an empty process list. */
export async function queryWindowsProcesses(): Promise<WindowsProcess[]> {
  const { stdout } = await execAsync('tasklist /FO CSV /NH', { timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true })
  return stdout.trim().split(/\r?\n/).map(line => {
    const match = line.match(/^"([^"]+)","(\d+)",/)
    if (!match) throw new Error('无法解析 Windows 进程列表，状态未知')
    return { name: match[1].toLowerCase(), pid: Number(match[2]) }
  })
}

export async function terminateWindowsProcess(pid: number, force = false): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) throw new Error('拒绝终止无效 PID 或当前应用')
  await execAsync(`taskkill ${force ? '/F ' : ''}/PID ${pid} /T`, { timeout: 5000, windowsHide: true })
}
