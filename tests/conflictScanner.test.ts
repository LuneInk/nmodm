import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'

const state = vi.hoisted(() => ({
  root: '',
  handlers: new Map<string, (...args: any[]) => any>(),
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => state.root,
    getPath: () => path.join(state.root, 'Nmodm.exe'),
  },
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => state.handlers.set(name, fn),
    on: () => {},
  },
  dialog: {},
  shell: {},
}))

vi.mock('child_process', async () => {
  const { promisify } = await import('util')
  const blocked = () => { throw new Error('External process blocked in test') }
  return {
    exec: Object.assign(blocked, { [promisify.custom]: async () => blocked() }),
    spawn: blocked,
  }
})

import {
  categorizeRelativePath,
  scanModConflicts,
  type ConflictScanResult,
} from '../src/main/utils/conflictScanner'
import { registerIpcHandlers } from '../src/main/ipcHandlers'
import { getModsDir } from '../src/main/utils/paths'

const invoke = (name: string, ...args: unknown[]) => {
  const handler = state.handlers.get(name)
  if (!handler) throw new Error('Missing handler: ' + name)
  return handler({}, ...args)
}

describe('参考 me3-manager：Mod 文件冲突检测', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = path.join(tmpdir(), `nmodm-conflict-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    await fs.ensureDir(tempRoot)
    state.root = tempRoot
    state.handlers.clear()
  })

  afterEach(async () => {
    await fs.remove(tempRoot)
  })

  it('相对路径分类：regulation.bin、目录名与 other', () => {
    expect(categorizeRelativePath('regulation.bin')).toBe('regulation.bin')
    expect(categorizeRelativePath('chr/c0000.chrbnd.dcx')).toBe('chr')
    expect(categorizeRelativePath('parts/wp_a_1500.partsbnd.dcx')).toBe('parts')
    expect(categorizeRelativePath('somefile.bin')).toBe('other')
  })

  it('同路径文件冲突时，加载顺序靠前（rank 小）的 Mod 胜出', async () => {
    const modA = path.join(tempRoot, 'ModA')
    const modB = path.join(tempRoot, 'ModB')
    await fs.ensureDir(path.join(modA, 'chr'))
    await fs.ensureDir(path.join(modB, 'chr'))
    await fs.writeFile(path.join(modA, 'chr', 'c0000.chrbnd.dcx'), 'from A')
    await fs.writeFile(path.join(modB, 'chr', 'c0000.chrbnd.dcx'), 'from B')

    const result = await scanModConflicts([
      { modName: 'ModA', modPath: 'ModA', modDir: modA, priorityRank: 0 },
      { modName: 'ModB', modPath: 'ModB', modDir: modB, priorityRank: 1 },
    ])

    expect(result.hasConflicts).toBe(true)
    expect(result.totalConflicts).toBe(1)
    expect(result.conflicts[0].relativePath).toBe('chr/c0000.chrbnd.dcx')
    expect(result.conflicts[0].category).toBe('chr')
    expect(result.conflicts[0].winningModName).toBe('ModA')
    expect(result.conflicts[0].overwrittenMods).toHaveLength(1)
    expect(result.conflicts[0].overwrittenMods[0].modName).toBe('ModB')

    // Mod 摘要统计
    expect(result.conflictsByMod['ModA'].overwritesCount).toBe(1)
    expect(result.conflictsByMod['ModA'].overwrittenByCount).toBe(0)
    expect(result.conflictsByMod['ModB'].overwrittenByCount).toBe(1)
  })

  it('路径不区分大小写地判定同一文件', async () => {
    const modA = path.join(tempRoot, 'ModA')
    const modB = path.join(tempRoot, 'ModB')
    await fs.ensureDir(path.join(modA, 'Chr'))
    await fs.ensureDir(path.join(modB, 'chr'))
    await fs.writeFile(path.join(modA, 'Chr', 'C0000.DCX'), 'A')
    await fs.writeFile(path.join(modB, 'chr', 'c0000.dcx'), 'B')

    const result = await scanModConflicts([
      { modName: 'ModA', modPath: 'ModA', modDir: modA, priorityRank: 0 },
      { modName: 'ModB', modPath: 'ModB', modDir: modB, priorityRank: 1 },
    ])
    expect(result.totalConflicts).toBe(1)
    expect(result.conflicts[0].winningModName).toBe('ModA')
  })

  it('忽略 .bak/.tmp/.old 与元数据文件', async () => {
    const modA = path.join(tempRoot, 'ModA')
    const modB = path.join(tempRoot, 'ModB')
    await fs.ensureDir(modA)
    await fs.ensureDir(modB)
    // 两个 mod 都有同名 .bak 与元数据文件，不应判定冲突
    await fs.writeFile(path.join(modA, 'shared.bak'), 'A')
    await fs.writeFile(path.join(modB, 'shared.bak'), 'B')
    await fs.writeFile(path.join(modA, '.nexus_metadata.json'), '{}')
    await fs.writeFile(path.join(modB, '.nexus_metadata.json'), '{}')

    const result = await scanModConflicts([
      { modName: 'ModA', modPath: 'ModA', modDir: modA, priorityRank: 0 },
      { modName: 'ModB', modPath: 'ModB', modDir: modB, priorityRank: 1 },
    ])
    expect(result.hasConflicts).toBe(false)
    expect(result.totalConflicts).toBe(0)
  })

  it('不重叠的文件不产生冲突，缺失目录安全返回', async () => {
    const modA = path.join(tempRoot, 'ModA')
    const modB = path.join(tempRoot, 'ModB')
    await fs.ensureDir(modA)
    await fs.ensureDir(modB)
    await fs.writeFile(path.join(modA, 'only-a.bin'), 'A')
    await fs.writeFile(path.join(modB, 'only-b.bin'), 'B')

    const result = await scanModConflicts([
      { modName: 'ModA', modPath: 'ModA', modDir: modA, priorityRank: 0 },
      { modName: 'ModB', modPath: 'ModB', modDir: modB, priorityRank: 1 },
      { modName: 'Missing', modPath: 'Missing', modDir: path.join(tempRoot, 'does-not-exist'), priorityRank: 2 },
    ])
    expect(result.hasConflicts).toBe(false)
    expect(result.totalConflicts).toBe(0)
  })

  it('IPC mods:scan-conflicts 返回启用 Mod 的冲突', async () => {
    registerIpcHandlers(null)
    const modsDir = getModsDir()
    await fs.ensureDir(path.join(modsDir, 'AA-Weapon', 'parts'))
    await fs.ensureDir(path.join(modsDir, 'ZZ-Other', 'parts'))
    await fs.writeFile(path.join(modsDir, 'AA-Weapon', 'parts', 'wp_a.partsbnd.dcx'), 'A')
    await fs.writeFile(path.join(modsDir, 'ZZ-Other', 'parts', 'wp_a.partsbnd.dcx'), 'B')

    expect(await invoke('mods:scan-conflicts')).toMatchObject({ success: true, result: { hasConflicts: false } })
    expect(await invoke('mods:save-config', { mods: ['AA-Weapon', 'ZZ-Other'].map(id => ({ id, source: id, enabled: true })), natives: [] })).toMatchObject({ success: true })
    const result = await invoke('mods:scan-conflicts') as { success: boolean; result?: ConflictScanResult }
    expect(result.success).toBe(true)
    expect(result.result?.hasConflicts).toBe(true)
    const conflict = result.result?.conflicts.find((c) => c.relativePath === 'parts/wp_a.partsbnd.dcx')
    expect(conflict).toBeDefined()
    // ME3 0.14 inserts later entries over previous ones in mod-host-assets/src/mapping.rs.
    expect(conflict?.winningModName).toBe('ZZ-Other')
    expect(conflict?.overwrittenMods[0].modName).toBe('AA-Weapon')
    expect(await invoke('mods:save-config', {
      mods: ['ZZ-Other', 'AA-Weapon'].map(id => ({ id, source: id, enabled: true })), natives: [],
    })).toMatchObject({ success: true })
    expect(await invoke('mods:scan-conflicts')).toMatchObject({
      success: true, result: { conflicts: [{ winningModName: 'AA-Weapon' }] },
    })
  })
})
