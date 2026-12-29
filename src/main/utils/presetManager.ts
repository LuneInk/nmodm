import { createModPathInspector } from './modPathAccess'
import { readProfileText } from './boundedText'
import * as fs from 'fs-extra'
import * as path from 'path'
import { orderedMods } from './modOrder'
import { getDefaultModsDir, getModsDir, getPresetsDir, getUserDataPath, getDefaultMe3ConfigPath } from './paths'
import { parseTomlContent, generatePythonToml } from './modManager'

import type { LegacyPreset, SaveLegacyPreset } from '../../shared/legacyPresets'
import { checkLaunchParams } from './launchParams'
import { replaceFiles, withDataLock } from './fileTransaction'
export type PresetInfo = LegacyPreset

function extractMetadata(content: string, key: string): string | null {
  const pattern = new RegExp(`#\\s*${key}:\\s*(.+)`)
  const match = content.match(pattern)
  return match ? match[1].trim() : null
}

export function isSafeFilename(name: string): boolean {
  if (!name || typeof name !== 'string') return false
  if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes(':')) return false
  if (/[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return false
  return !/[<>:"/\\|?*\x00-\x1F]/.test(name)
}

/**
 * 扫描预设方案（优先扫描 Mods/list/*.me3，兼容读取旧 presets/*.json）
 */
export async function scanPresets(): Promise<PresetInfo[]> {
  const inspect = await createModPathInspector()
  const presetsDir = getPresetsDir()
  const modsDir = getModsDir()
  const presets: PresetInfo[] = []
  const seenIds = new Set<string>()

  // 1. 扫描 Mods/list/*.me3
  if ((await inspect(presetsDir))?.isDirectory()) {
    const files = await fs.readdir(presetsDir)
    for (const file of files) {
      if (!file.toLowerCase().endsWith('.me3')) continue
      const fullPath = path.join(presetsDir, file)
      try {
        if (!(await inspect(fullPath))?.isFile()) continue
        const content = await readProfileText(fullPath)
        const name = extractMetadata(content, '方案名称') || path.basename(file, path.extname(file))
        const description = extractMetadata(content, '描述') || '无描述'
        const icon = extractMetadata(content, '图标') || '🎮'

        const parsed = parseTomlContent(content, true)
        orderedMods(parsed.packages)
        orderedMods(parsed.natives)
        const depPackages: string[] = []
        const depNatives: string[] = []
        const missingDeps: string[] = []

        // 检查 packages 依赖
        for (const pkg of parsed.packages) {
          if (!pkg.enabled) continue
          depPackages.push(pkg.source)
          let targetPath: string
          if (pkg.source.startsWith('../')) {
            targetPath = path.resolve(presetsDir, pkg.source)
          } else if (path.isAbsolute(pkg.source)) {
            targetPath = pkg.source
          } else {
            targetPath = path.resolve(modsDir, pkg.source)
          }
          if (!(await inspect(targetPath).catch(() => null))?.isDirectory()) {
            pkg.missing=true
            const displayName = path.basename(pkg.source)
            missingDeps.push(`包: ${displayName}`)
          }
        }

        // 检查 natives 依赖
        for (const nat of parsed.natives) {
          if (!nat.enabled) continue
          depNatives.push(nat.path)
          let targetPath: string
          if (nat.path.startsWith('../')) {
            targetPath = path.resolve(presetsDir, nat.path)
          } else if (path.isAbsolute(nat.path)) {
            targetPath = nat.path
          } else {
            targetPath = path.resolve(modsDir, nat.path)
          }
          const stat=await inspect(targetPath).catch(()=>null)
          if(!stat?.isFile()){
            nat.missing=true
            if(!stat&&nat.optional)continue
            const displayName = path.basename(nat.path)
            missingDeps.push(`DLL: ${displayName}`)
          }
        }

        const id = path.basename(file, path.extname(file))
        seenIds.add(id)
        presets.push({
          id,
          name,
          description,
          icon,
          filePath: fullPath,
          filename: file,
          packages: parsed.packages,
          natives: parsed.natives,
          params: extractMetadata(content, '启动参数') === null ? undefined : checkLaunchParams(JSON.parse(extractMetadata(content, '启动参数')!)),
          dependencies: {
            packages: depPackages,
            natives: depNatives,
          },
          missingDeps,
          available: missingDeps.length === 0,
        })
      } catch {}
    }
  }

  // 2. 兼容读取旧 presets/*.json
  const legacyPresetsDir = path.join(getUserDataPath(), 'presets')
  if (modsDir===getDefaultModsDir() && (await inspect(legacyPresetsDir))?.isDirectory()) {
    const legacyFiles = await fs.readdir(legacyPresetsDir)
    for (const lf of legacyFiles) {
      if (!lf.endsWith('.json')) continue
      const id = lf.replace('.json', '')
      if (seenIds.has(id)) continue
      try {
        const legacy=path.join(legacyPresetsDir,lf)
        if (!(await inspect(legacy))?.isFile())continue
        const data = JSON.parse(await readProfileText(legacy))
        // JSON presets launch the legacy default TOML; carry its entries into the editor
        // so conversion to a standalone .me3 does not silently create an empty profile.
        const currentFile = getDefaultMe3ConfigPath()
        const parsed = await fs.pathExists(currentFile) ? parseTomlContent(await readProfileText(currentFile)) : { packages: [], natives: [] }
        const dependencies = {
          packages: parsed.packages.filter(item => item.enabled).map(item => item.source),
          natives: parsed.natives.filter(item => item.enabled).map(item => item.path),
        }
        const missingDeps: string[] = []
        for (const source of [...dependencies.packages, ...dependencies.natives]) {
          const target = path.isAbsolute(source) ? source : path.resolve(modsDir, source)
          if (!(await inspect(target).catch(() => null))) missingDeps.push(path.basename(source))
        }
        presets.push({
          id,
          name: data.name || id,
          description: data.description || '无描述',
          icon: data.icon || '🎮',
          filePath: path.join(legacyPresetsDir, lf),
          packages: parsed.packages, natives: parsed.natives,
          dependencies, missingDeps,
          available: missingDeps.length === 0,
          params: data.params || [],
        })
      } catch {}
    }
  }

  return presets
}

/**
 * 保存预设方案（保存为 Mods/list/{name}.me3）
 */
export async function savePreset(preset: SaveLegacyPreset): Promise<{ success: boolean; id: string; error?: string }> {
  return withDataLock(async () => {
    try {
      if (!preset || typeof preset.name !== 'string' || !preset.name.trim()) throw new Error('请输入预设名称')
      // Reject stale renderer payloads instead of reporting success with an empty file.
      if ('mods' in preset) throw new Error('预设格式已变更，请重新打开预设编辑器')
      const packages = preset.packages ?? []
      const natives = preset.natives ?? []
      if (!Array.isArray(packages) || !packages.every(p => p && typeof p.id === 'string' && typeof p.source === 'string' && typeof p.enabled === 'boolean' && typeof p.isExternal === 'boolean') ||
          !Array.isArray(natives) || !natives.every(n => n && typeof n.path === 'string' && typeof n.enabled === 'boolean' && typeof n.isExternal === 'boolean')) throw new Error('预设 Mod 或 DLL 格式无效')
      orderedMods(packages)
      orderedMods(natives)
      const params = preset.params === undefined ? undefined : checkLaunchParams(preset.params)
      if (preset.id !== undefined && !isSafeFilename(preset.id)) throw new Error('预设 ID 不合法')
      const filename = preset.filename || `${preset.id || preset.name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_')}.me3`
      if (!isSafeFilename(filename) || !/\.me3$/i.test(filename)) throw new Error('预设文件名必须是有效的 .me3 文件名')
      const id = filename.slice(0, -4)
      if (!isSafeFilename(id)) throw new Error('预设 ID 不合法')
      const presetsDir = getPresetsDir()
      const targetFile = path.join(presetsDir, filename)
      const inspect=await createModPathInspector()
      await inspect(targetFile)
      const previousFile = preset.id ? path.join(presetsDir, `${preset.id}.me3`) : undefined
      if ((!previousFile || previousFile.toLowerCase() !== targetFile.toLowerCase()) && await fs.pathExists(targetFile)) throw new Error('同名预设已存在，请使用其他文件名')
      const comment = (value: string) => value.replace(/[\r\n]/g, ' ')
      let content = `# 方案名称: ${comment(preset.name)}\n# 描述: ${comment(preset.description || '无描述')}\n# 图标: ${comment(preset.icon || '🎮')}\n`
      if (params !== undefined) content += `# 启动参数: ${JSON.stringify(params)}\n`
      content += '\n' + generatePythonToml(packages, natives, true)
      // Validate generated TOML before touching the previous preset.
      parseTomlContent(content, true)
      const changes: Array<{ file: string; data: string | null }> = [{ file: targetFile, data: content }]
      if (previousFile && previousFile.toLowerCase() !== targetFile.toLowerCase() && await fs.pathExists(previousFile)) changes.push({ file: previousFile, data: null })
      const legacyFile = getModsDir()===getDefaultModsDir() && preset.id && path.join(getUserDataPath(), 'presets', `${preset.id}.json`)
      if (legacyFile && await fs.pathExists(legacyFile)) changes.push({ file: legacyFile, data: null })
      await replaceFiles(changes)
      return { success: true, id }
    } catch (e: any) { return { success: false, id: '', error: e.message } }
  })
}

/**
 * 删除预设方案
 */
export async function deletePreset(presetId: string): Promise<{ success: boolean; error?: string }> {
  try {
    if (!isSafeFilename(presetId)) {
      return { success: false, error: '预设 ID 不合法' }
    }
    const presetsDir = getPresetsDir()
    const inspect=await createModPathInspector()
    const files = [path.join(presetsDir, presetId+'.me3')]
    if (getModsDir()===getDefaultModsDir()) files.push(path.join(getUserDataPath(),'presets',presetId+'.json'))
    await withDataLock(async()=>{
      const changes=[]
      for(const file of files) {
        const meta=await inspect(file)
        if (meta&&!meta.isFile()) throw Error('Invalid preset file')
        if (meta)changes.push({file,data:null})
      }
      if (changes.length)await replaceFiles(changes)
    })
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}
