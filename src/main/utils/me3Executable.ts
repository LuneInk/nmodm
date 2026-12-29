import * as path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { hasToolFiles } from './toolArchive'
import { registeredMe3Directories } from './windowsMe3Registry'
import { localDriveRoots } from './windowsLocalDrives'

/** Default destination for a new installation when no existing install is found. */
export function fullMe3Directory(): string | null {
  const local = process.env.LOCALAPPDATA
  return local && path.isAbsolute(local) ? path.join(local, 'Programs', 'garyttierney', 'me3') : null
}
export async function installedFullMe3Directory(): Promise<string | null> {
  const registered = await registeredMe3Directories().catch(() => [])
  const drives = registered.length ? await localDriveRoots().catch(() => new Set<string>()) : new Set<string>()
  for (const candidate of registered) {
    if (typeof candidate !== 'string' || /[\x00-\x1f]/.test(candidate) || !/^[a-z]:[\\/]/i.test(candidate)) continue
    const directory = path.normalize(candidate)
    if (!drives.has(path.parse(directory).root.toLowerCase())) continue
    if (hasToolFiles(directory, ['bin/me3.exe', 'bin/me3-launcher.exe'])) return directory
  }
  const fallback = fullMe3Directory()
  return fallback && hasToolFiles(fallback, ['bin/me3.exe', 'bin/me3-launcher.exe']) ? fallback : null
}
export async function fullMe3Executable(): Promise<string | null> {
  const directory = await installedFullMe3Directory()
  return directory ? path.join(directory, 'bin', 'me3.exe') : null
}
export async function queryToolVersion(executable: string): Promise<string | null> {
  if (!path.isAbsolute(executable)) throw new Error('工具路径必须是绝对路径')
  const { stdout } = await promisify(execFile)(executable, ['-V'], { cwd: path.dirname(executable), timeout: 5000, windowsHide: true, maxBuffer: 65536 })
  const match = stdout.match(/v?(\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?)/i)
  return match ? `v${match[1]}` : null
}
