import { execFile, type ChildProcess } from 'child_process'
import { promisify } from 'util'
import * as path from 'path'

/** Match this loader's environment, not a pre-existing Steam or another LAN session. */
export function matchesEslEnvironment(value: unknown, pid: number, directory: string): boolean {
  if (!value || typeof value !== 'object' || !Number.isSafeInteger(pid) || pid <= 0) return false
  const data = value as Record<string, unknown>
  const same = (key: string, file: string) => typeof data[key] === 'string' &&
    path.win32.isAbsolute(data[key] as string) && path.win32.normalize(data[key] as string).toLowerCase() === path.win32.resolve(directory, file).toLowerCase()
  return data.pid === pid && same('client', 'steamclient.dll') && same('client64', 'steamclient64.dll') && same('exe', 'steam.exe')
}

async function readEnvironment(): Promise<unknown> {
  const command = [
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    "$ErrorActionPreference = 'Stop'",
    "try { $active = Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Valve\\Steam\\ActiveProcess'; $steam = Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Valve\\Steam'",
    '[pscustomobject]@{pid=$active.pid;client=$active.SteamClientDll;client64=$active.SteamClientDll64;exe=$steam.SteamExe} | ConvertTo-Json -Compress } catch { Write-Output null }',
  ].join('; ')
  const { stdout } = await promisify(execFile)(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 1500, maxBuffer: 64 * 1024, encoding: 'utf8' })
  return JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
}

export async function waitForEslEnvironment(child: ChildProcess, directory: string): Promise<void> {
  const deadline = Date.now() + 6000
  do {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) throw Error('联机客户端已退出，无法建立环境')
    try { if (matchesEslEnvironment(await readEnvironment(), child.pid, directory)) return } catch { /* Retry a bounded number of startup races. */ }
    await new Promise(resolve => setTimeout(resolve, 200))
  } while (Date.now() < deadline)
  throw Error('未确认联机环境初始化成功，请查看客户端错误提示后重试')
}
