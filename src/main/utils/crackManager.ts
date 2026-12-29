/**
 * crackManager.ts
 * 破解文件管理（对应 Python config_manager.py 中的破解管理逻辑）
 * - ensure_onlinefix_available: 检查 + 自动解压 OnlineFix.zip
 * - apply_crack: 白名单复制 + 大小验证 + 最终验证
 * - remove_crack: 删除 + 验证
 * - is_crack_applied: 检查 4 个必需文件
 */
import * as fs from 'fs-extra'
import * as path from 'path'
import { getOnlineFixDir, getGameConfigPath } from './paths'
import { ensureOnlineFixResources, missingOnlineFixFiles } from './onlineFixResources'
import { replaceFiles, withDataLock, type FileChange } from './fileTransaction'

// 破解文件白名单（与 Python 一致）
const CRACK_FILES = [
  'OnlineFix.ini',
  'OnlineFix64.dll',
  'dlllist.txt',
  'winmm.dll',
]

// Python 核心四文件；steam_api64.dll 只在恢复操作中单独检查。
const ONLINEFIX_REQUIRED_FILES = [
  'OnlineFix.ini',
  'OnlineFix64.dll',
  'dlllist.txt',
  'winmm.dll',
]

export interface CrackResult {
  success: boolean
  message: string
  error?: string
}

export interface CrackStatus {
  applied: boolean
  files: string[]
  missing: string[]
}

/** Read-only integrity check; querying status must not extract or change files. */
export async function getMissingOnlineFixFiles(): Promise<string[]> {
  return missingOnlineFixFiles(ONLINEFIX_REQUIRED_FILES)
}

/**
 * 确保 OnlineFix 文件可用
 * 对应 Python ensure_onlinefix_available
 */
export async function ensureOnlineFixAvailable(): Promise<boolean> {
  return (await ensureOnlineFixResources()).success
}

/**
 * 解压 OnlineFix.zip
 * 对应 Python extract_onlinefix_zip
 */
export async function extractOnlineFixZip(): Promise<{ success: boolean; error?: string }> {
  return ensureOnlineFixResources(ONLINEFIX_REQUIRED_FILES, true)
}

/**
 * 获取游戏目录
 */
async function getGameDirectory(): Promise<string | null> {
  try {
    const gameConfigPath = getGameConfigPath()
    if (!(await fs.pathExists(gameConfigPath))) return null
    const content = await fs.readFile(gameConfigPath, 'utf-8')
    const gamePath = content.trim().replace(/^"|"$/g, '')
    if (!gamePath) return null
    if (!(await fs.pathExists(gamePath))) return null
    return path.dirname(gamePath)
  } catch {
    return null
  }
}

/**
 * 应用破解文件
 * 对应 Python apply_crack
 */
export async function applyCrack(): Promise<CrackResult> {
  return withDataLock(async () => {
    try {
      const gameDir = await getGameDirectory()
      if (!gameDir) throw new Error('无法获取游戏目录')
      const ready = await ensureOnlineFixResources()
      if (!ready.success) throw new Error(ready.error || 'OnlineFix 文件不可用，无法应用')
      const backupDir = path.join(gameDir, '.nmodm-onlinefix-originals')
      const manifestPath = path.join(backupDir, 'manifest.json')
      const recorded = await readOriginalManifest(manifestPath)
      const existing = recorded?.removed ? null : recorded
      const originals: Record<string, boolean> = existing || {}
      const changes: FileChange[] = []
      for (const name of CRACK_FILES) {
        const dest = path.join(gameDir, name)
        const saved = path.join(backupDir, name)
        const source = await readRequiredFile(path.join(getOnlineFixDir(), name))
        if (!existing) {
          const original = await readOptionalFile(dest)
          originals[name] = original !== null && !original.equals(source)
          if (originals[name]) {
            if (await fs.pathExists(saved)) throw new Error(`已有未登记的恢复文件，请先检查: ${saved}`)
            changes.push({ file: saved, data: original! })
          }
        } else if (originals[name]) {
          // Never overwrite the original on repeated application; require it
          // to remain readable before modifying game files again.
          await readRequiredFile(saved)
        }
        changes.push({ file: dest, data: source })
      }
      if (!existing) changes.unshift({ file: manifestPath, data: JSON.stringify(originals, null, 2) })
      await replaceFiles(changes)
      return { success: true, message: 'OnlineFix 应用成功，覆盖前文件已保留，移除时将恢复' }
    } catch (e: any) { return { success: false, message: e.message, error: e.message } }
  })
}

async function readRequiredFile(file: string): Promise<Buffer> {
  const stat = await fs.lstat(file)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`不是普通文件: ${file}`)
  return fs.readFile(file)
}
async function readOptionalFile(file: string): Promise<Buffer | null> {
  try { return await readRequiredFile(file) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}
async function readOriginalManifest(file: string): Promise<Record<string, boolean> | null> {
  const data = await readOptionalFile(file)
  if (data === null) return null
  const manifest = JSON.parse(data.toString('utf8'))
  if (!manifest || typeof manifest !== 'object' || CRACK_FILES.some(name => typeof manifest[name] !== 'boolean')) {
    throw new Error(`OnlineFix 原文件记录损坏，请检查: ${file}`)
  }
  return manifest
}

/** Restore pre-application files; old installations without a manifest use
 * the original whitelist removal behavior. Both paths roll back on failure. */
export async function removeCrack(): Promise<CrackResult> {
  return withDataLock(async () => {
    try {
      const gameDir = await getGameDirectory()
      if (!gameDir) throw new Error('无法获取游戏目录')
      const backupDir = path.join(gameDir, '.nmodm-onlinefix-originals')
      const manifestPath = path.join(backupDir, 'manifest.json')
      const originals = await readOriginalManifest(manifestPath)
      if (originals?.removed) return { success: true, message: 'OnlineFix 已移除，保留当前原文件' }
      const changes: FileChange[] = []
      for (const name of CRACK_FILES) {
        const data = originals?.[name] ? await readRequiredFile(path.join(backupDir, name)) : null
        changes.push({ file: path.join(gameDir, name), data })
      }
      if (originals) {
        for (const name of CRACK_FILES) if (originals[name]) changes.push({ file: path.join(backupDir, name), data: null })
        changes.push({ file: manifestPath, data: JSON.stringify({ ...originals, removed: true }, null, 2) })
      }
      await replaceFiles(changes)
      return { success: true, message: originals ? '已移除本次应用的 OnlineFix 并还原此前文件；来源不明的旧文件已保留' : 'OnlineFix 文件移除完成' }
    } catch (e: any) { return { success: false, message: e.message, error: e.message } }
  })
}

/**
 * 检查破解状态
 * 对应 Python is_crack_applied / get_crack_status_info
 */
export async function getCrackStatus(): Promise<CrackStatus> {
  try {
    const gameDir = await getGameDirectory()
    if (!gameDir) {
      return { applied: false, files: [], missing: CRACK_FILES }
    }

    const found: string[] = []
    const missing: string[] = []

    for (const crackFilename of CRACK_FILES) {
      const crackFile = path.join(gameDir, crackFilename)
      if (await fs.pathExists(crackFile)) {
        found.push(crackFilename)
      } else {
        missing.push(crackFilename)
      }
    }

    return {
      applied: missing.length === 0,
      files: found,
      missing,
    }
  } catch {
    return { applied: false, files: [], missing: CRACK_FILES }
  }
}
