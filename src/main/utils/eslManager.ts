/**
 * eslManager.ts
 * ESL（局域网联机）环境管理，对应 Python lan_gaming_page.py
 * - 结构完整性校验（文件非空 + PE 头 + 目录）
 * - configs.user.ini 解析 / 无损写回（保留注释与未知字段）
 * - Steam ID / 玩家名校验
 * - Nightreign 存档目录定位
 */
import * as fs from 'fs-extra'
import * as path from 'path'

export const ESL_REQUIRED_FILES = ['steamclient_loader.exe', 'steamclient64.dll', 'unsteam64.dll', 'steam_api64.dll']
export const ESL_REQUIRED_DIRS = ['steam_settings']

export interface EslStructureIssue {
  item: string
  issue: string
}

export interface EslStructureResult {
  valid: boolean
  missing: string[]
  issues: EslStructureIssue[]
}

/**
 * 校验 ESL 目录结构
 * 对应 Python validate_esl_structure：
 * 文件必须存在、非空、PE 头（MZ）完好；steam_settings 必须是目录
 */
export function validateEslStructure(eslDir: string): EslStructureResult {
  const missing: string[] = []
  const issues: EslStructureIssue[] = []

  for (const item of ESL_REQUIRED_FILES) {
    const fullPath = path.join(eslDir, item)
    if (!fs.existsSync(fullPath)) {
      missing.push(item)
      issues.push({ item, issue: '缺失' })
      continue
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(fullPath)
    } catch {
      missing.push(item)
      issues.push({ item, issue: '不可读取' })
      continue
    }
    if (!stat.isFile() || stat.size === 0) {
      missing.push(item)
      issues.push({ item, issue: '文件为空或不是普通文件' })
      continue
    }
    // PE 头校验（MZ）
    try {
      const fd = fs.openSync(fullPath, 'r')
      try {
        const buf = Buffer.alloc(2)
        const read = fs.readSync(fd, buf, 0, 2, 0)
        if (read !== 2 || buf.toString('latin1') !== 'MZ') {
          missing.push(item)
          issues.push({ item, issue: 'PE 头损坏' })
        }
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      missing.push(item)
      issues.push({ item, issue: '无法读取 PE 头' })
    }
  }

  for (const item of ESL_REQUIRED_DIRS) {
    const fullPath = path.join(eslDir, item)
    let isDir = false
    try {
      isDir = fs.statSync(fullPath).isDirectory()
    } catch {}
    if (!isDir) {
      missing.push(item)
      issues.push({ item, issue: '目录缺失或不是目录' })
    }
  }

  return { valid: missing.length === 0, missing, issues }
}

/** 校验 Steam ID：76 开头、17 位数字 */
export function isValidSteamId(value: string): boolean {
  return /^76\d{15}$/.test(value)
}

/**
 * 解析 configs.user.ini 的 [user::general] 段
 * 对应 Python parse_ini_config，保留全部键值
 */
export function parseEslIni(content: string): Record<string, string> {
  const result: Record<string, string> = {}
  let inUserSection = false
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '[user::general]') {
      inUserSection = true
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      inUserSection = false
      continue
    }
    if (!inUserSection || !line.includes('=')) continue
    if (line.startsWith('//') || line.startsWith(';') || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    result[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  return result
}

/** 默认配置内容，与 Python create_default_config 对齐 */
export function createDefaultEslIniContent(accountName: string, steamId: string): string {
  return [
    '[user::general]',
    '//下面的用户名随意更改 因为游戏显示的是你创建的角色名称',
    `account_name=${accountName}`,
    '//将下方的ID改成你steam的76开头的ID(或者自行修改数字保证唯一性)',
    `account_steamid=${steamId}`,
    'language=schinese',
    'ip_country=CN',
    '',
  ].join('\n')
}

/**
 * 无损更新 configs.user.ini
 * 对应 Python update_ini_config：保留注释、其他配置项与未知字段，只更新两项
 */
export async function updateEslIniConfig(
  filePath: string,
  steamId: string,
  accountName: string,
): Promise<{ success: boolean; error?: string }> {
  const cleanName = String(accountName || '').trim()
  const cleanId = String(steamId || '').trim()
  if (!cleanName) return { success: false, error: '玩家名称不能为空' }
  if (!isValidSteamId(cleanId)) return { success: false, error: 'Steam ID 格式错误，应为 76 开头的 17 位数字' }

  try {
    await fs.ensureDir(path.dirname(filePath))
    if (!(await fs.pathExists(filePath))) {
      await fs.writeFile(filePath, createDefaultEslIniContent(cleanName, cleanId), 'utf-8')
      return { success: true }
    }

    const raw = (await fs.readFile(filePath, 'utf-8')).replace(/\r\n/g, '\n')
    const lines = raw.split('\n')
    let inUserSection = false
    let nameUpdated = false
    let idUpdated = false

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (trimmed === '[user::general]') {
        inUserSection = true
        continue
      }
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        inUserSection = false
        continue
      }
      if (!inUserSection || !trimmed.includes('=')) continue
      if (trimmed.startsWith('//') || trimmed.startsWith(';') || trimmed.startsWith('#')) continue
      const key = trimmed.slice(0, trimmed.indexOf('=')).trim()
      if (key === 'account_name') {
        lines[i] = `account_name=${cleanName}`
        nameUpdated = true
      } else if (key === 'account_steamid') {
        lines[i] = `account_steamid=${cleanId}`
        idUpdated = true
      }
    }

    if (!nameUpdated || !idUpdated) {
      const sectionIdx = lines.findIndex((line) => line.trim() === '[user::general]')
      if (sectionIdx >= 0) {
        if (!idUpdated) lines.splice(sectionIdx + 1, 0, `account_steamid=${cleanId}`)
        if (!nameUpdated) lines.splice(sectionIdx + 1, 0, `account_name=${cleanName}`)
      } else {
        lines.push('[user::general]')
        if (!nameUpdated) lines.push(`account_name=${cleanName}`)
        if (!idUpdated) lines.push(`account_steamid=${cleanId}`)
      }
    }

    await fs.writeFile(filePath, lines.join('\n'), 'utf-8')
    return { success: true }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Nightreign 存档目录（%APPDATA%/Nightreign） */
export function getNightreignSaveDir(appDataPath: string): string {
  return path.join(appDataPath, 'Nightreign')
}

/** 读取玩家名与 Steam ID，缺失时回退默认值 */
export async function readEslUserConfig(filePath: string): Promise<{ name: string; steamId: string }> {
  const fallback = { name: 'Player', steamId: '76561197960287930' }
  try {
    if (!(await fs.pathExists(filePath))) return fallback
    const content = await fs.readFile(filePath, 'utf-8')
    const data = parseEslIni(content)
    return {
      name: data.account_name || fallback.name,
      steamId: data.account_steamid || fallback.steamId,
    }
  } catch {
    return fallback
  }
}
