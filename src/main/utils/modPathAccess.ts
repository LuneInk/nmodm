import * as fs from 'fs-extra'
import * as path from 'path'
import { localDriveRoots } from './windowsLocalDrives'

export function isLocalPathSyntax(file: unknown): file is string {
  if (typeof file !== 'string' || !file || /[\x00-\x1f]/.test(file)) return false
  if (process.platform === 'win32') return /^[a-z]:[\\/]/i.test(file) && !file.slice(2).includes(':')
  return file.startsWith('/') && !file.startsWith('//') && !file.includes('\\')
}

/** One drive snapshot per operation; reject remote/device paths before filesystem I/O. */
export async function createModPathInspector() {
  const roots = await localDriveRoots().catch(() => new Set<string>())
  return async (file: string): Promise<fs.Stats | null> => {
    const blocked = () => new Error('Mod 路径必须位于本机磁盘，不能使用网络路径或目录链接')
    if (!isLocalPathSyntax(file)) throw blocked()
    const resolved = path.resolve(file), root = path.parse(resolved).root
    if (!roots.has(root.toLowerCase())) throw blocked()
    let current = root, stat: fs.Stats | null = null
    // lstat each ancestor before descending: do not follow a local junction to SMB.
    for (const component of ['', ...path.relative(root, resolved).split(path.sep).filter(Boolean)]) {
      if (component) current = path.join(current, component)
      try { stat = await fs.lstat(current) }
      catch (error: any) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error }
      if (stat.isSymbolicLink()) throw blocked()
    }
    return stat
  }
}
