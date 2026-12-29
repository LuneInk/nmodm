import { execFile } from 'child_process'
import { promisify } from 'util'
import * as path from 'path'

/** Drive type metadata only: never query readiness, labels or capacity of a share. */
let snapshot: { expires: number; roots: Promise<Set<string>> } | undefined
// Several checks share one short-lived drive inventory. Do not launch PowerShell
// once per directory while listing a profile, packing mods or refreshing a view.
export function localDriveRoots(): Promise<Set<string>> {
  if (!snapshot || Date.now() >= snapshot.expires) {
    snapshot = {
      expires: Date.now() + 5000,
      roots: queryRoots().catch((error) => {
        snapshot = undefined
        throw error
      }),
    }
  }
  return snapshot.roots
}
async function queryRoots(): Promise<Set<string>> {
  if (process.platform !== 'win32') return new Set(['/'])
  const executable = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const script =
    '[System.IO.DriveInfo]::GetDrives() | ForEach-Object { if ([int]$_.DriveType -in 2,3,5,6) { $_.Name } }'
  const { stdout } = await promisify(execFile)(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 16384,
  })
  return new Set(
    stdout
      .split(/\r?\n/)
      .map((root) => root.trim().toLowerCase())
      .filter((root) => /^[a-z]:\\$/.test(root))
  )
}
