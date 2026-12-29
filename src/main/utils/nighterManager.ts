/**
 * nighterManager.ts
 * Nighter 难度配置管理（对应 Python quick_launch_page.py 中的 Nighter 逻辑）
 * - 读写 Mods/nighter/nighter.json
 * - forceUnlockDeepNight: 解锁深夜模式
 * - bypassOnlineCheck: 绕过在线检查
 * - forceDeepNight: 强制深夜模式 { enable, level 1-5 }
 * - superNightLordList: 深夜领主列表
 */
import * as fs from 'fs-extra'
import * as path from 'path'
import { getModsDir } from './paths'
import { writeFileAtomically } from './configFiles'

const NIGHTER_DIR = 'nighter'
const NIGHTER_DLL = 'nighter.dll'
const NIGHTER_CONFIG = 'nighter.json'

export interface NighterConfig {
  forceUnlockDeepNight: boolean
  bypassOnlineCheck: boolean
  forceDeepNight: {
    enable: boolean
    level: number  // 1-5
  }
  superNightLordList: number[]
}

export const DEFAULT_NIGHTER_CONFIG: NighterConfig = {
  forceUnlockDeepNight: true,
  bypassOnlineCheck: false,
  forceDeepNight: {
    enable: false,
    level: 3,
  },
  superNightLordList: [0, 1, 2, 3, 4, 5, 6],
}

/**
 * 获取 nighter 模块目录
 */
export function getNighterDir(): string {
  return path.join(getModsDir(), NIGHTER_DIR)
}

/**
 * 获取 nighter.dll 路径
 */
export function getNighterDllPath(): string {
  return path.join(getNighterDir(), NIGHTER_DLL)
}

/**
 * 获取 nighter.json 配置路径
 */
export function getNighterConfigPath(): string {
  return path.join(getNighterDir(), NIGHTER_CONFIG)
}

/**
 * 检查 nighter 模块是否已安装
 */
export async function isNighterInstalled(): Promise<boolean> {
  return fs.stat(getNighterDllPath()).then(stat => stat.isFile(), () => false)
}

const defaults = (): NighterConfig => ({
  ...DEFAULT_NIGHTER_CONFIG,
  forceDeepNight: { ...DEFAULT_NIGHTER_CONFIG.forceDeepNight },
  superNightLordList: [...DEFAULT_NIGHTER_CONFIG.superNightLordList],
})
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const validLevel = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5
const validLords = (value: unknown): value is number[] => Array.isArray(value) && value.every(n => Number.isInteger(n) && n >= 0 && n <= 6)

/**
 * 读取 nighter 配置
 */
export async function loadNighterConfig(): Promise<NighterConfig> {
  try {
    const configPath = getNighterConfigPath()
    if (!(await fs.pathExists(configPath))) {
      return defaults()
    }
    const raw = await fs.readJson(configPath)
    const data = object(raw) ? raw : {}
    const force = object(data.forceDeepNight) ? data.forceDeepNight : {}
    return {
      forceUnlockDeepNight: typeof data.forceUnlockDeepNight === 'boolean' ? data.forceUnlockDeepNight : true,
      bypassOnlineCheck: typeof data.bypassOnlineCheck === 'boolean' ? data.bypassOnlineCheck : false,
      forceDeepNight: {
        enable: typeof force.enable === 'boolean' ? force.enable : false,
        level: validLevel(force.level) ? force.level : 3,
      },
      superNightLordList: validLords(data.superNightLordList) ? data.superNightLordList : defaults().superNightLordList,
    }
  } catch {
    return defaults()
  }
}

/**
 * 保存 nighter 配置
 */
export async function saveNighterConfig(config: unknown): Promise<{ success: boolean; error?: string }> {
  try {
    if (!object(config) || typeof config.forceUnlockDeepNight !== 'boolean' || typeof config.bypassOnlineCheck !== 'boolean'
      || !object(config.forceDeepNight) || typeof config.forceDeepNight.enable !== 'boolean' || !validLevel(config.forceDeepNight.level)
      || (config.superNightLordList !== undefined && !validLords(config.superNightLordList))) {
      throw new Error('Nighter 配置无效：开关必须为布尔值，难度必须为 1–5 的整数，领主列表必须为 0–6 的整数数组')
    }
    const configPath = getNighterConfigPath()
    const existing = await fs.pathExists(configPath) ? await fs.readJson(configPath) : {}
    if (!object(existing)) throw new Error('Nighter 配置不是 JSON 对象，原文件未修改')
    const merged = {
      ...defaults(), ...existing,
      forceUnlockDeepNight: config.forceUnlockDeepNight,
      bypassOnlineCheck: config.bypassOnlineCheck,
      forceDeepNight: { ...(object(existing.forceDeepNight) ? existing.forceDeepNight : {}), ...config.forceDeepNight },
      superNightLordList: config.superNightLordList ?? existing.superNightLordList ?? defaults().superNightLordList,
    }
    await writeFileAtomically(configPath, JSON.stringify(merged, null, 2))
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

/**
 * 重置为默认配置
 */
export async function resetNighterConfig(): Promise<{ success: boolean; error?: string }> {
  const { superNightLordList: _, ...visible } = defaults()
  return await saveNighterConfig(visible)
}
