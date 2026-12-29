import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'

const state = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => state.root,
    getPath: () => path.join(state.root, 'Nmodm.exe'),
  }
}))

import {
  scanPresets,
  savePreset,
  deletePreset,
  isSafeFilename,
} from '../src/main/utils/presetManager'
import { getPresetsDir, getModsDir, getUserDataPath } from '../src/main/utils/paths'

describe('预设方案系统 (RUN-03 / DATA-02)', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = path.join(tmpdir(), `nmodm-preset-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    await fs.ensureDir(tempRoot)
    state.root = tempRoot
  })

  afterEach(async () => {
    await fs.remove(tempRoot)
  })

  it('扫描 Python 原版 Mods/list/*.me3，解析元数据与依赖可用性', async () => {
    const presetsDir = getPresetsDir()
    const modsDir = getModsDir()
    await fs.ensureDir(presetsDir)
    await fs.ensureDir(modsDir)

    // 创建依赖的 Mod 文件夹
    await fs.ensureDir(path.join(modsDir, 'ExistingPack'))

    // 1. 创建一个完全满足依赖的预设
    const preset1Content = `# 方案名称: 基础优化方案
# 描述: 优化画质与帧率
# 图标: 🚀

profileVersion = "v1"

[[supports]]
game = "nightreign"

[[packages]]
id = "ExistingPack"
source = "Mods/ExistingPack"
`
    await fs.writeFile(path.join(presetsDir, 'opt.me3'), preset1Content, 'utf-8')

    // 2. 创建一个缺失依赖的预设
    const preset2Content = `# 方案名称: 高级联机方案
# 描述: 包含无缝联机
# 图标: 🌐

profileVersion = "v1"

[[packages]]
id = "MissingPack"
source = "Mods/MissingPack"

[[natives]]
path = "Mods/MissingPack/online.dll"
`
    await fs.writeFile(path.join(presetsDir, 'online.me3'), preset2Content, 'utf-8')

    const presets = await scanPresets()
    expect(presets.length).toBe(2)

    const optPreset = presets.find((p) => p.id === 'opt')
    expect(optPreset).toBeDefined()
    expect(optPreset?.name).toBe('基础优化方案')
    expect(optPreset?.description).toBe('优化画质与帧率')
    expect(optPreset?.icon).toBe('🚀')
    expect(optPreset?.available).toBe(true)
    expect(optPreset?.missingDeps.length).toBe(0)

    const onlinePreset = presets.find((p) => p.id === 'online')
    expect(onlinePreset).toBeDefined()
    expect(onlinePreset?.name).toBe('高级联机方案')
    expect(onlinePreset?.available).toBe(false)
    expect(onlinePreset?.missingDeps.length).toBeGreaterThan(0)
    expect(onlinePreset?.missingDeps.some((d) => d.includes('MissingPack'))).toBe(true)
  })

  it('保存预设为 Mods/list/{name}.me3，携带元数据和 TOML 结构', async () => {
    const res = await savePreset({
      name: '我的自定义方案',
      description: '测试保存预设',
      icon: '✨',
      packages: [
        { id: 'CustomPack', source: 'CustomPack', enabled: true, isExternal: false }
      ],
      natives: [
        { path: 'CustomPack/custom.dll', enabled: true, isExternal: false }
      ]
    })

    expect(res.success).toBe(true)
    const targetFile = path.join(getPresetsDir(), `${res.id}.me3`)
    expect(await fs.pathExists(targetFile)).toBe(true)

    const savedContent = await fs.readFile(targetFile, 'utf-8')
    expect(savedContent).toContain('# 方案名称: 我的自定义方案')
    expect(savedContent).toContain('# 描述: 测试保存预设')
    expect(savedContent).toContain('# 图标: ✨')
    expect(savedContent).toContain('[[packages]]')
    expect(savedContent).toContain('id = "CustomPack"')
    expect(savedContent).toContain('[[natives]]')
    expect(savedContent).toContain('path = "../CustomPack/custom.dll"')
  })

  it('删除预设，防止路径穿越攻击', async () => {
    await savePreset({ name: '待删除方案' })
    const presetsBefore = await scanPresets()
    expect(presetsBefore.some((p) => p.name === '待删除方案')).toBe(true)

    const targetPreset = presetsBefore.find((p) => p.name === '待删除方案')!
    const delRes = await deletePreset(targetPreset.id)
    expect(delRes.success).toBe(true)

    const presetsAfter = await scanPresets()
    expect(presetsAfter.some((p) => p.name === '待删除方案')).toBe(false)

    // 拒绝危险的非法名称
    expect(isSafeFilename('../evil')).toBe(false)
    expect(isSafeFilename('c:/evil')).toBe(false)
    const evilDel = await deletePreset('../evil')
    expect(evilDel.success).toBe(false)
  })

  it('平滑兼容读取旧版本 presets/*.json 方案', async () => {
    const legacyDir = path.join(getUserDataPath(), 'presets')
    await fs.ensureDir(legacyDir)
    await fs.writeJson(path.join(legacyDir, 'legacy1.json'), {
      id: 'legacy1',
      name: '旧版JSON预设',
      description: '兼容旧版',
      icon: '📦',
      params: ['--online']
    })

    const presets = await scanPresets()
    const legacy = presets.find((p) => p.id === 'legacy1')
    expect(legacy).toBeDefined()
    expect(legacy?.name).toBe('旧版JSON预设')
    expect(legacy?.icon).toBe('📦')
    expect(legacy?.params).toEqual(['--online'])
  })
})
