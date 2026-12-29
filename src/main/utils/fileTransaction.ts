import * as fs from 'fs-extra'
import * as path from 'path'
import { randomUUID } from 'crypto'

export interface FileChange { file: string; data: string | Buffer | null }
export class RecoveryError extends Error {}
let queue: Promise<unknown> = Promise.resolve()

/** Serialize readers/preparation together with writes for related data operations. */
export function withDataLock<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work)
  queue = result.catch(() => {})
  return result
}

/** Caller holds withDataLock. Durable rollback copies precede any destination change.
 * This handles caught I/O errors, not a crash-atomic multi-file commit.
 */
export async function replaceFiles(changes: FileChange[]): Promise<void> {
  const id = randomUUID()
  const prepared: Array<FileChange & { staged: string; backup: string; existed: boolean; changed: boolean }> = []
  let preserve = false
  try {
    const seen = new Set<string>()
    for (const change of changes) {
      const file = path.resolve(change.file)
      const key = process.platform === 'win32' ? file.toLowerCase() : file
      if (seen.has(key)) throw new Error(`重复的事务目标: ${file}`)
      seen.add(key)
      await fs.ensureDir(path.dirname(file))
      // Appending to a valid long basename can exceed the filesystem component
      // limit. Keep rollback files beside the target, with independent short names.
      const temporaryBase = path.join(path.dirname(file), `.nmodm-${id}-${prepared.length}`)
      const item = { ...change, file, staged: `${temporaryBase}.tmp`, backup: `${temporaryBase}.recovery`, existed: false, changed: false }
      prepared.push(item)
      try {
        const stat = await fs.lstat(file)
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`目标不是普通文件: ${file}`)
        item.existed = true
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (item.existed) await fs.copyFile(file, item.backup, fs.constants.COPYFILE_EXCL)
      if (change.data !== null) await fs.writeFile(item.staged, change.data, { flag: 'wx' })
    }
    for (const item of prepared) {
      if (item.data === null) await fs.remove(item.file)
      else await fs.rename(item.staged, item.file)
      item.changed = true
    }
  } catch (error) {
    const failures: string[] = []
    for (const item of [...prepared].reverse()) {
      if (!item.changed) continue
      try {
        if (item.existed) await fs.copyFile(item.backup, item.file)
        else await fs.remove(item.file)
      } catch { failures.push(item.existed ? `${item.file} 的原文件: ${item.backup}` : `请移除新文件: ${item.file}`) }
    }
    if (failures.length) {
      preserve = true
      throw new RecoveryError(`保存失败: ${String(error)}；回滚未完成；${failures.join('；')}`)
    }
    throw error
  } finally {
    for (const item of prepared) {
      await fs.remove(item.staged).catch(() => {})
      if (!preserve) await fs.remove(item.backup).catch(() => {})
    }
  }
}
