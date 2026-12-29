import { createModPathInspector } from './modPathAccess'
/**
 * conflictScanner.ts
 * Mod 文件级冲突检测（移植自 2Pz/me3-manager core/conflict_scanner.py）
 * - 递归扫描已启用 Mod 的资产文件
 * - 相同相对路径（不区分大小写）由多个 Mod 提供时判定冲突
 * - 调用方将 ME3 的实际加载顺序反转为 priorityRank，后加载的资源优先
 * - 按 regulation.bin / 目录名 / other 分类，忽略 .bak/.tmp/.old 与元数据文件
 */
import * as fs from 'fs-extra'
import * as path from 'path'

const IGNORED_FILENAMES = new Set([
  '.nexus_metadata.json',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  'me3.toml',
  '.gitignore',
  '.git',
])

const IGNORED_EXTENSIONS = ['.bak', '.tmp', '.old']

export interface ModFileRecord {
  modName: string
  modPath: string
  relativePath: string
  fullPath: string
  priorityRank: number
  sizeBytes: number
  mtime: number
}

export interface OverwrittenMod {
  modName: string
  modPath: string
  sizeBytes: number
}

export interface FileConflict {
  relativePath: string
  category: string
  winningModName: string
  winningModPath: string
  winningFileSize: number
  winningPriorityRank: number
  overwrittenMods: OverwrittenMod[]
}

export interface ModConflictSummary {
  modName: string
  modPath: string
  priorityRank: number
  overwritesCount: number
  overwrittenByCount: number
}

export interface ConflictScanResult {
  hasConflicts: boolean
  totalConflicts: number
  conflicts: FileConflict[]
  conflictsByCategory: Record<string, FileConflict[]>
  conflictsByMod: Record<string, ModConflictSummary>
  winningModsCount: Record<string, number>
  overwrittenModsCount: Record<string, number>
}

export interface ConflictModEntry {
  modName: string
  modPath: string
  modDir: string
  priorityRank: number
}

/** 相对路径分类：regulation.bin 优先，其次目录名，其余为 other */
export function categorizeRelativePath(relPath: string): string {
  const normalized = relPath.toLowerCase().replace(/\\/g, '/')
  const parts = normalized.split('/')
  if (parts[0] === 'regulation.bin' || parts[0].startsWith('regulation.bin')) {
    return 'regulation.bin'
  }
  if (parts.length > 1 && parts[0]) {
    return parts[0]
  }
  return 'other'
}

async function walkFiles(dir: string, base: string): Promise<Array<{ relPath: string; fullPath: string; sizeBytes: number; mtime: number }>> {
  const result: Array<{ relPath: string; fullPath: string; sizeBytes: number; mtime: number }> = []
  const walk = async (current: string): Promise<void> => {
    let entries: string[]
    try {
      entries = await fs.readdir(current)
    } catch {
      return
    }
    for (const name of entries) {
      const lower = name.toLowerCase()
      if (lower.startsWith('.nmodm') || IGNORED_FILENAMES.has(lower)) continue
      if (IGNORED_EXTENSIONS.some((ext) => lower.endsWith(ext))) continue
      const fullPath = path.join(current, name)
      let stat: fs.Stats
      try {
        stat = await fs.lstat(fullPath)
        if (stat.isSymbolicLink()) continue
      } catch {
        continue
      }
      if (stat.isDirectory()) {
        await walk(fullPath)
      } else if (stat.isFile()) {
        const relPath = path.relative(base, fullPath).split(path.sep).join('/')
        result.push({ relPath, fullPath, sizeBytes: stat.size, mtime: stat.mtimeMs })
      }
    }
  }
  await walk(dir)
  return result
}

/**
 * 扫描启用 Mod 的文件冲突
 * priorityRank 越小优先级越高，同文件冲突时 rank 最小者胜出
 */
export async function scanModConflicts(entries: ConflictModEntry[]): Promise<ConflictScanResult> {
  const fileMap = new Map<string, ModFileRecord[]>()
  const inspect = await createModPathInspector()

  for (const entry of entries) {
    const stat = await inspect(entry.modDir).catch(() => null)
    if (!stat || !stat.isDirectory()) continue
    const files = await walkFiles(entry.modDir, entry.modDir)
    for (const file of files) {
      const key = file.relPath.toLowerCase()
      const records = fileMap.get(key) || []
      records.push({
        modName: entry.modName,
        modPath: entry.modPath,
        relativePath: file.relPath,
        fullPath: file.fullPath,
        priorityRank: entry.priorityRank,
        sizeBytes: file.sizeBytes,
        mtime: file.mtime,
      })
      fileMap.set(key, records)
    }
  }

  const conflicts: FileConflict[] = []
  const conflictsByCategory: Record<string, FileConflict[]> = {}
  const conflictsByMod: Record<string, ModConflictSummary> = {}
  const winningModsCount: Record<string, number> = {}
  const overwrittenModsCount: Record<string, number> = {}

  for (const entry of entries) {
    conflictsByMod[entry.modPath] = {
      modName: entry.modName,
      modPath: entry.modPath,
      priorityRank: entry.priorityRank,
      overwritesCount: 0,
      overwrittenByCount: 0,
    }
  }

  for (const [, records] of fileMap) {
    if (records.length < 2) continue
    const sorted = [...records].sort((a, b) => a.priorityRank - b.priorityRank)
    const winner = sorted[0]
    const losers = sorted.slice(1)

    const conflict: FileConflict = {
      relativePath: winner.relativePath,
      category: categorizeRelativePath(winner.relativePath),
      winningModName: winner.modName,
      winningModPath: winner.modPath,
      winningFileSize: winner.sizeBytes,
      winningPriorityRank: winner.priorityRank,
      overwrittenMods: losers.map((loser) => ({
        modName: loser.modName,
        modPath: loser.modPath,
        sizeBytes: loser.sizeBytes,
      })),
    }
    conflicts.push(conflict)
    if (!conflictsByCategory[conflict.category]) conflictsByCategory[conflict.category] = []
    conflictsByCategory[conflict.category].push(conflict)

    const winnerSummary = conflictsByMod[winner.modPath]
    if (winnerSummary) winnerSummary.overwritesCount += 1
    winningModsCount[winner.modName] = (winningModsCount[winner.modName] || 0) + 1

    for (const loser of losers) {
      const loserSummary = conflictsByMod[loser.modPath]
      if (loserSummary) loserSummary.overwrittenByCount += 1
      overwrittenModsCount[loser.modName] = (overwrittenModsCount[loser.modName] || 0) + 1
    }
  }

  // 排序：regulation.bin 优先，其次按目录名，再按路径
  conflicts.sort((a, b) => {
    const key = (conflict: FileConflict): [number, string] => {
      if (conflict.category === 'regulation.bin') return [0, conflict.relativePath.toLowerCase()]
      if (conflict.category === 'other') return [2, conflict.relativePath.toLowerCase()]
      return [1, conflict.relativePath.toLowerCase()]
    }
    const [ka] = key(a)
    const [kb] = key(b)
    if (ka !== kb) return ka - kb
    return key(a)[1].localeCompare(key(b)[1])
  })

  return {
    hasConflicts: conflicts.length > 0,
    totalConflicts: conflicts.length,
    conflicts,
    conflictsByCategory,
    conflictsByMod,
    winningModsCount,
    overwrittenModsCount,
  }
}
