import * as fs from 'fs-extra'
import * as path from 'path'
import { safeExtractZipDetailed } from './zipUtils'

export function hasToolFiles(root: string, names: string[]): boolean {
  return names.every(name => {
    try { const stat = fs.statSync(path.join(root, name)); return stat.isFile() && stat.size > 0 } catch { return false }
  })
}

/** Validate an isolated archive before touching an existing installation. */
export async function installToolArchive(zip: string, target: string, required: string[], wrapperPrefix?: string, flatten = false, options: {
  preservePaths?: string[]
  prepare?: (source: string) => Promise<void>
} = {}) {
  await fs.ensureDir(path.dirname(target))
  const stage = await fs.mkdtemp(path.join(path.dirname(target), '.nmodm-tool-'))
  const unpacked = path.join(stage, 'unpacked')
  const changed: Array<{ dest: string; backup?: string }> = []
  let retainRecovery = false
  try {
    const extracted = await safeExtractZipDetailed(zip, unpacked)
    if (!extracted.success) return extracted
    let source = unpacked
    if (flatten) {
      source = path.join(stage, 'flat')
      await fs.ensureDir(source)
      const names = new Set<string>()
      const collect = async (folder: string): Promise<void> => {
        for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
          const from = path.join(folder, entry.name)
          if (entry.isDirectory()) { await collect(from); continue }
          const key = entry.name.toLowerCase()
          if (names.has(key)) throw new Error(`工具包存在重名文件，无法确定修复来源: ${entry.name}`)
          names.add(key)
          await fs.copy(from, path.join(source, entry.name))
        }
      }
      await collect(unpacked)
    }
    if (wrapperPrefix && !hasToolFiles(source, required)) {
      const candidates = (await fs.readdir(unpacked)).filter(name => name.startsWith(wrapperPrefix) && hasToolFiles(path.join(unpacked, name), required))
      if (candidates.length === 1) source = path.join(unpacked, candidates[0])
    }
    if (!hasToolFiles(source, required)) return { success: false, error: `工具包缺少有效文件: ${required.join(', ')}` }
    await options.prepare?.(source)
    const preserved = new Set(['gconfig.ini', 'easytier_config.json', 'mirrors.json', 'config.toml', 'mods-state.json', ...(options.preservePaths || [])].map(name => name.replace(/\\/g, '/').toLowerCase()))
    const promote = async (folder: string, relative = ''): Promise<void> => {
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        const rel = path.join(relative, entry.name)
        const from = path.join(folder, entry.name)
        if (entry.isDirectory()) { await promote(from, rel); continue }
        const dest = path.join(target, rel)
        let backup: string | undefined
        if (await fs.pathExists(dest)) {
          // Existing portable configuration belongs to the user, not the bundle.
          if (preserved.has(rel.replace(/\\/g, '/').toLowerCase())) continue
          if (!(await fs.stat(dest)).isFile()) throw Error(`目标不是文件: ${rel}`)
          backup = path.join(stage, 'backup', rel)
          await fs.copy(dest, backup)
        }
        changed.push({ dest, backup })
        await fs.ensureDir(path.dirname(dest))
        await fs.copy(from, dest)
      }
    }
    await promote(source)
    return { success: true }
  } catch (error) {
    for (const file of changed.reverse()) {
      try { if (file.backup) await fs.copy(file.backup, file.dest); else await fs.remove(file.dest) }
      catch { retainRecovery = true }
    }
    if (retainRecovery) return { success: false, error: `更新失败且无法完全恢复，请保留恢复目录: ${stage}` }
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    // Failed rollback backups must remain available for manual recovery.
    if (!retainRecovery) await fs.remove(stage).catch(() => {})
  }
}
