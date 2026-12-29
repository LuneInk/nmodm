import { execFile } from 'child_process'
import { promisify } from 'util'
import * as path from 'path'

/** Read the installer's exact keys; do not run an uninstall command or search PATH. */
export async function registeredMe3Directories(): Promise<unknown[]> {
  if (process.platform !== 'win32') return []
  const script = String.raw`
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$keys = @(
  'Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\me3',
  'Registry::HKEY_CURRENT_USER\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\me3',
  'Registry::HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\Uninstall\me3',
  'Registry::HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\me3'
)
$locations = @(foreach ($key in $keys) {
  $entry = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
  if ($entry.DisplayName -eq 'me3' -and $entry.InstallLocation -is [string]) { $entry.InstallLocation }
})
ConvertTo-Json -InputObject $locations -Compress
`
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await promisify(execFile)(executable, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 5000, maxBuffer: 32768, encoding: 'utf8' })
  const values: unknown = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
  return Array.isArray(values) ? values : []
}
