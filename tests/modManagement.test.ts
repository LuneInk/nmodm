import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'

const state = vi.hoisted(() => ({
  root: '',
  handlers: new Map<string, (...args: any[]) => any>()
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

import { registerIpcHandlers } from '../src/main/ipcHandlers'
import {
  detectModType,
  scanDllFiles,
  scanModsDirectory,
  loadExternalMods,
  addExternalPackage,
  addExternalNative,
  removeExternalPackage,
  generateTomlConfig,
  parseTomlContent,
  clearModsConfig,
  saveModsWithDependencies,
  setForceLoadLast,
  isForceLoadLast,
  setForceLoadFirstNative,
  isForceLoadFirstNative,
  type ModPackage,
  type ModNative,
} from '../src/main/utils/modManager'
import { getModsDir, getMe3pDir, getMe3ConfigTomlPath, getCurrentMe3ConfigPath } from '../src/main/utils/paths'

const invoke = (name: string, ...args: unknown[]) => {
  const handler = state.handlers.get(name)
  if (!handler) throw new Error(`Missing handler: ${name}`)
  return handler({}, ...args)
}

describe('MOD 管理与配置引擎', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = path.join(tmpdir(), `nmodm-mod-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    await fs.ensureDir(tempRoot)
    state.root = tempRoot
    state.handlers.clear()
    registerIpcHandlers(null)
  })

  afterEach(async () => {
    await fs.remove(tempRoot)
  })

  describe('MOD-01: 智能类型识别与扫描', () => {
    it('正确识别文件夹型、DLL型、混合型与未知类型Mod，并排除非Mod DLL', async () => {
      const modsDir = getModsDir()

      // 1. 文件夹型 Mod（含 msg 目录和 regulation.bin）
      const folderMod = path.join(modsDir, 'FolderMod')
      await fs.ensureDir(path.join(folderMod, 'msg'))
      await fs.writeFile(path.join(folderMod, 'regulation.bin'), 'fake bin')
      expect(detectModType(folderMod)).toBe('folder')

      // 2. DLL 型 Mod（只有有效 DLL，排除 oo2core/steam_api64）
      const dllMod = path.join(modsDir, 'DllMod')
      await fs.ensureDir(dllMod)
      await fs.writeFile(path.join(dllMod, 'feature.dll'), 'fake dll')
      await fs.writeFile(path.join(dllMod, 'oo2core_9_win64.dll'), 'ignored dll')
      expect(detectModType(dllMod)).toBe('dll')

      // 3. 混合型 Mod（既有 chr 目录，又有 DLL）
      const mixedMod = path.join(modsDir, 'MixedMod')
      await fs.ensureDir(path.join(mixedMod, 'chr'))
      await fs.outputFile(path.join(mixedMod, 'cutscene', 'chapter.dcx'), 'scene')
      await fs.outputFile(path.join(mixedMod, 'other', 'decal.tpf.dcx'), 'decal')
      await fs.writeFile(path.join(mixedMod, 'modengine2.dll'), 'loader')
      await fs.writeFile(path.join(mixedMod, 'hook.dll'), 'fake dll')
      expect(detectModType(mixedMod)).toBe('mixed')

      // 4. 未知类型（空目录或只有非 mod dll）
      const unknownMod = path.join(modsDir, 'UnknownMod')
      await fs.ensureDir(unknownMod)
      await fs.writeFile(path.join(unknownMod, 'steam_api64.dll'), 'ignored')
      expect(detectModType(unknownMod)).toBe('unknown')

      // 5. 递归扫描子目录 DLL（深度 1 层）
      const nestedDllMod = path.join(modsDir, 'NestedDllMod')
      await fs.ensureDir(path.join(nestedDllMod, 'sub'))
      await fs.writeFile(path.join(nestedDllMod, 'sub', 'nested.dll'), 'nested dll')
      const scannedDlls = scanDllFiles(nestedDllMod, 'NestedDllMod')
      expect(scannedDlls).toContain('NestedDllMod/sub/nested.dll')
    })

    it('扫描 Mods 目录返回完整的 packages 和 natives，排除系统缓存目录', async () => {
      const modsDir = getModsDir()
      await fs.ensureDir(path.join(modsDir, '__pycache__'))
      await fs.ensureDir(path.join(modsDir, '.git'))
      await fs.ensureDir(path.join(modsDir, 'list'))

      // 放置一个内部 folder mod
      await fs.ensureDir(path.join(modsDir, 'WeaponMod', 'param'))
      // 放置一个内部 dll
      await fs.writeFile(path.join(modsDir, 'root_plugin.dll'), 'dll content')

      const result = await scanModsDirectory()
      expect(result.packages.some((p) => p.id === 'WeaponMod')).toBe(true)
      expect(result.natives.some((n) => n.path === 'root_plugin.dll')).toBe(true)
      expect(result.packages.some((p) => p.id === '__pycache__' || p.id === '.git' || p.id === 'list')).toBe(false)
    })
  })

  describe('MOD-02 & MOD-03: 外部 Mod 注册与管理', () => {
    it('添加外部 Mod 包与 DLL：校验路径、拒绝内部 Mods、排重', async () => {
      const modsDir = getModsDir()
      await fs.ensureDir(modsDir)

      // 拒绝不存在路径
      const nonExist = path.join(tempRoot, 'NonExistFolder')
      const res1 = await addExternalPackage(nonExist)
      expect(res1.success).toBe(false)

      // 拒绝内部 Mods 目录内的文件夹
      const internalSub = path.join(modsDir, 'InternalFolder')
      await fs.ensureDir(internalSub)
      const res2 = await addExternalPackage(internalSub)
      expect(res2.success).toBe(false)
      expect(res2.message).toContain('不能添加内部 Mods 目录')

      // 成功添加外部目录
      const externalModDir = path.join(tempRoot, 'ExternalPack')
      await fs.ensureDir(externalModDir)
      const res3 = await addExternalPackage(externalModDir)
      expect(res3.success).toBe(true)

      // 再次添加相同路径应拒绝
      const res4 = await addExternalPackage(externalModDir)
      expect(res4.success).toBe(false)
      expect(res4.message).toContain('已作为外部 mod')

      // 成功添加外部 DLL
      const externalDll = path.join(tempRoot, 'ExternalHelper.dll')
      await fs.writeFile(externalDll, 'dll')
      const res5 = await addExternalNative(externalDll)
      expect(res5.success).toBe(true)

      // 验证 external_mods.json 写入
      const extConfig = await loadExternalMods()
      expect(extConfig.packages['ExternalPack']).toBe(path.resolve(externalModDir))
      expect(extConfig.natives['ExternalHelper.dll']).toBe(path.resolve(externalDll))
    })

    it('移除外部 Mod：仅注销登记，不删除实际文件，保存后不再重现', async () => {
      const externalModDir = path.join(tempRoot, 'ExternalPack')
      await fs.ensureDir(externalModDir)
      await addExternalPackage(externalModDir)

      // 确认添加成功
      let scan1 = await scanModsDirectory()
      expect(scan1.packages.some((p) => p.id === 'ExternalPack' && p.isExternal)).toBe(true)

      // 显式注销
      const remRes = await removeExternalPackage('ExternalPack')
      expect(remRes.success).toBe(true)

      // 重新扫描不应再出现
      let scan2 = await scanModsDirectory()
      expect(scan2.packages.some((p) => p.id === 'ExternalPack')).toBe(false)

      // 物理文件夹依然完好存在！
      expect(await fs.pathExists(externalModDir)).toBe(true)
    })
  })

  describe('MOD-04: IPC 接口往返保持字段完整性（无损往返）', () => {
    it('mods:save-config 完整保留 isExternal, comment, loadAfter, loadBefore 等字段', async () => {
      const modsDir = getModsDir()
      const extDir = path.join(tempRoot, 'MyExtMod')
      await fs.ensureDir(extDir)

      const payload = {
        mods: [
          {
            id: 'MyExtMod',
            source: extDir,
            enabled: true,
            isExternal: true,
            comment: '外部绝版Mod',
            loadAfter: [{ id: 'BaseMod' }]
          },
          {
            id: 'BaseMod',
            source: 'BaseMod',
            enabled: true,
            isExternal: false,
            comment: '内部基础包'
          }
        ],
        natives: [
          {
            path: 'MyExtMod/hook.dll',
            enabled: true,
            isExternal: false,
            loadEarly: true,
            comment: '优先加载钩子',
            loadBefore: [{ id: 'other.dll' }]
          }
        ]
      }

      const saveRes = await invoke('mods:save-config', payload) as { success: boolean }
      expect(saveRes.success).toBe(true)

      // 重新调用 mods:scan
      const scanRes = await invoke('mods:scan') as { success: boolean; mods: ModPackage[] }
      expect(scanRes.success).toBe(true)

      const extItem = scanRes.mods.find((m) => m.id === 'MyExtMod')
      expect(extItem).toBeDefined()
      expect(extItem?.isExternal).toBe(true)
      expect(extItem?.comment).toBe('外部绝版Mod')
      expect(extItem?.loadAfter).toEqual([{ id: 'BaseMod' }])

      // 重新调用 mods:scan-natives
      const nativeRes = await invoke('mods:scan-natives') as { success: boolean; natives: ModNative[] }
      expect(nativeRes.success).toBe(true)
      const nativeItem = nativeRes.natives.find((n) => n.path === 'MyExtMod/hook.dll')
      expect(nativeItem).toBeDefined()
      expect(nativeItem?.loadEarly).toBe(true)
      expect(nativeItem?.comment).toBe('优先加载钩子')
    })
  })

  describe('MOD-05: 依赖引擎与 Python 双向兼容 (DATA-05)', () => {
    it('保存配置时自动应用依赖引擎，并同时同步生成 me3p/config.toml 与 Mods/current.me3', async () => {
      const packages: ModPackage[] = [
        { id: 'ModA', source: 'ModA', enabled: true, isExternal: false },
        { id: 'ModB', source: 'ModB', enabled: true, isExternal: false },
      ]
      const natives: ModNative[] = [
        { path: 'first.dll', enabled: true, isExternal: false },
        { path: 'second.dll', enabled: true, isExternal: false },
      ]

      setForceLoadLast(packages, 'ModA')
      expect(isForceLoadLast(packages, 'ModA')).toBe(true)
      expect(packages.find((p) => p.id === 'ModA')?.loadAfter).toEqual([{ id: 'ModB' }])

      setForceLoadFirstNative(natives, 'first.dll')
      expect(isForceLoadFirstNative(natives, 'first.dll')).toBe(true)

      const saveRes = await saveModsWithDependencies(packages, natives)
      expect(saveRes).toBe(true)

      const me3Toml = await fs.readFile(getMe3ConfigTomlPath(), 'utf-8')
      expect(me3Toml).toContain('id = "ModA"')
      expect(me3Toml).toContain('load_after = [{ id = "ModB", optional = false }]')
      expect(me3Toml).toContain('path = "../Mods/first.dll"')

      const currentMe3 = await fs.readFile(getCurrentMe3ConfigPath(), 'utf-8')
      expect(currentMe3).toContain('[[supports]]')
      expect(currentMe3).toContain('game = "nightreign"')
      expect(currentMe3).toContain('[[packages]]')
      expect(currentMe3).toContain('id = "ModA"')
      expect(currentMe3).toContain('load_after = [{ id = "ModB", optional = false }]')
    })

    it('从 Python 原版 current.me3 无损解析还原 packages/natives 及其依赖', async () => {
      const currentMe3Content = `profileVersion = "v1"

[[supports]]
game = "nightreign"

[[packages]]
id = "PyMod"
source = "Mods/PyMod"
load_after = [{ id = "DepMod" }]

[[natives]]
path = "PyMod/hook.dll"
optional = true
load_early = true
load_before = [{ id = "other.dll" }]
`
      const parsed = parseTomlContent(currentMe3Content)
      expect(parsed.packages.length).toBe(1)
      expect(parsed.packages[0].id).toBe('PyMod')
      expect(parsed.packages[0].source).toBe('PyMod')
      expect(parsed.packages[0].loadAfter).toEqual([{ id: 'DepMod' }])

      expect(parsed.natives.length).toBe(1)
      expect(parsed.natives[0].path).toBe('PyMod/hook.dll')
      expect(parsed.natives[0].optional).toBe(true)
      expect(parsed.natives[0].loadEarly).toBe(true)
      expect(parsed.natives[0].loadBefore).toEqual([{ id: 'other.dll' }])
    })
  })

  describe('MOD-06: 清空配置与 NRSC', () => {
    it('清空配置将 me3p/config.toml 与 Mods/current.me3 清空，但不删除 Mods 文件夹内容', async () => {
      const modsDir = getModsDir()
      const realModFolder = path.join(modsDir, 'MyActualMod')
      await fs.ensureDir(realModFolder)
      await fs.writeFile(path.join(realModFolder, 'mod.ini'), 'data')

      const packages: ModPackage[] = [
        { id: 'MyActualMod', source: 'MyActualMod', enabled: true, isExternal: false }
      ]
      await saveModsWithDependencies(packages, [])

      const cleared = await clearModsConfig()
      expect(cleared).toBe(true)

      const toml = await fs.readFile(getMe3ConfigTomlPath(), 'utf-8')
      expect(toml).toContain('packages = []')
      const currentMe3 = await fs.readFile(getCurrentMe3ConfigPath(), 'utf-8')
      expect(currentMe3).toContain('packages = []')

      expect(await fs.pathExists(path.join(realModFolder, 'mod.ini'))).toBe(true)
    })

    it('edits only scaling keys and refuses to overwrite changes made outside the editor', async () => {
      const file=path.join(state.root,'Mods/SeamlessCoop/nrsc_settings.ini')
      const content='\ufeff[SETTINGS]\r\nother = keep\r\n[SCALING]\r\nhealth_scaling = 40 ; note\r\n[INPUT]\r\nkey=3\r\n'
      await fs.outputFile(file,content)
      const first:any=await invoke('mods:load-nrsc-settings')
      expect(first.settings.healthScaling).toBe(40)
      const request={...first.settings,healthScaling:79,version:first.version}
      expect(await invoke('mods:save-nrsc-settings',request)).toMatchObject({success:true})
      const after=await fs.readFile(file,'utf8')
      expect(after).toBe(content.replace('40','79').replace('[SCALING]','[SCALING]\r\ndamage_scaling=100\r\nposture_scaling=100'))
      expect(await invoke('mods:save-nrsc-settings',request)).toMatchObject({success:false})
      expect(await invoke('mods:save-nrsc-settings',{...request,version:undefined,healthScaling:NaN})).toMatchObject({success:false})
      expect(await fs.readFile(file,'utf8')).toBe(after)
    })

    it('NRSC 设置读写与范围夹紧 (1~1000)', async () => {
      // 写入超限值，应当被 clamp 限制
      const saveRes = await invoke('mods:save-nrsc-settings', {
        healthScaling: 2000,
        damageScaling: -50,
        postureScaling: 350
      }) as { success: boolean }
      expect(saveRes.success).toBe(true)

      const loadRes = await invoke('mods:load-nrsc-settings') as { success: boolean; settings: any }
      expect(loadRes.success).toBe(true)
      expect(loadRes.settings.healthScaling).toBe(1000)
      expect(loadRes.settings.damageScaling).toBe(1)
      expect(loadRes.settings.postureScaling).toBe(350)
    })
  })
})
