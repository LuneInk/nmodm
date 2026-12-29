/**
 * paths.ts
 * 统一运行时路径模型，解决打包后 app.getAppPath() 指向 asar 的问题。
 *
 * 路径分三类：
 * 1. 只读内置资源 — 打包后在 process.resourcesPath 下，开发时在项目根目录
 * 2. 用户可写数据 — 统一放在便携程序目录下
 * 3. 外部可执行工具 — 也归入可写数据目录
 */
import { app } from 'electron'
import * as path from 'path'
import { resolveRuntimeRoot } from './runtimeRoot'
import { gameDefinition } from '../../shared/games'
import { currentGameId } from './gameContext'
import { readProfileIndex, profileFilePath } from './profilePaths'

export function getGameWorkspaceDir(): string {
  return path.join(getUserDataPath(), 'Games', currentGameId())
}
export function getModsStatePath(): string {
  return path.join(currentGameId() === 'nightreign' ? getMe3pDir() : getGameWorkspaceDir(), 'mods-state.json')
}

/** 判断是否为打包环境 */
export function isPackaged(): boolean {
  return app.isPackaged
}

/**
 * 只读资源根目录。
 * - 开发环境：项目根目录（nmodm-electron/）
 * - 打包环境：process.resourcesPath
 */
export function getResourcesPath(): string {
  return isPackaged() ? process.resourcesPath : app.getAppPath()
}

/**
 * 用户可写数据根目录。
 * 所有运行时需要下载、解压、写入的文件都放在这里。
 * - 开发环境：项目根目录（nmodm-electron/）
 * - 打包环境：便携程序可执行文件所在目录
 */
export function getUserDataPath(): string {
  return resolveRuntimeRoot({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    executablePath: app.getPath('exe'),
    portableExecutableDir: process.env.PORTABLE_EXECUTABLE_DIR,
  })
}

/** OnlineFix 目录（可写） */
export function getOnlineFixDir(): string {
  return path.join(getUserDataPath(), 'OnlineFix')
}

/** ESR 目录（可写，EasyTier 可执行文件） */
export function getEsrDir(): string {
  return path.join(getUserDataPath(), 'ESR')
}

/** ESL 目录（可写，局域网联机工具） */
export function getEslDir(): string {
  return path.join(getUserDataPath(), 'ESL')
}

/** Mods 目录（可写） */
export function getModsDir(): string {
  const index = readProfileIndex(getGameWorkspaceDir(), currentGameId())
  return index.profiles.find(p => p.id === index.activeId)?.modsPath || getDefaultModsDir()
}

export function getDefaultModsDir(): string {
  if (currentGameId() !== 'nightreign') return path.join(getGameWorkspaceDir(), gameDefinition(currentGameId()).modsDir || 'Mods')
  return path.join(getUserDataPath(), 'Mods')
}

/** me3p 目录（可写，ME3 便携版） */
export function getMe3pDir(): string {
  return path.join(getUserDataPath(), 'me3p')
}

/** Backup 目录（可写，存档备份） */
export function getBackupDir(): string {
  return path.join(getUserDataPath(), 'Backup')
}

/** 主配置文件路径（可写） */
export function getConfigFilePath(): string {
  return path.join(getUserDataPath(), 'nmodm-config.json')
}

/** gconfig.ini 路径（OnlineFix 游戏路径配置） */
export function getGameConfigPath(): string {
  return path.join(getOnlineFixDir(), 'gconfig.ini')
}

/** ME3 config.toml 路径 */
export function getMe3ConfigTomlPath(): string {
  const active = readProfileIndex(getGameWorkspaceDir(), currentGameId()).activeId
  if (active !== 'default') return profileFilePath(getGameWorkspaceDir(), active)
  return getDefaultMe3ConfigPath()
}

export function hasManagedProfile(): boolean {
  return readProfileIndex(getGameWorkspaceDir(), currentGameId()).activeId !== 'default'
}

export function getDefaultMe3ConfigPath(): string {
  if (currentGameId() !== 'nightreign') return path.join(getGameWorkspaceDir(), gameDefinition(currentGameId()).profileFile || 'default.me3')
  return path.join(getMe3pDir(), 'config.toml')
}

/** Mods/current.me3 路径（与 Python 原版 Mods/current.me3 兼容） */
export function getCurrentMe3ConfigPath(): string {
  if (currentGameId() !== 'nightreign') return getMe3ConfigTomlPath()
  return path.join(getDefaultModsDir(), 'current.me3')
}

/** 预设方案目录（对应 Python Mods/list） */
export function getPresetsDir(): string {
  return path.join(getModsDir(), 'list')
}


/** EasyTier 配置（新版根目录） */
export function getEasyTierConfigPath(): string {
  return path.join(getUserDataPath(), 'easytier-config.json')
}

/** Python 原版 EasyTier 配置路径（ESR/easytier_config.json） */
export function getPythonEasyTierConfigPath(): string {
  return path.join(getEsrDir(), 'easytier_config.json')
}

/** EasyTier 房间列表（新版根目录） */
export function getEasyTierRoomsPath(): string {
  return path.join(getUserDataPath(), 'easytier-rooms.json')
}

/** Python 原版房间配置目录（ESR/rooms_config） */
export function getRoomsConfigDir(): string {
  return path.join(getEsrDir(), 'rooms_config')
}

/** 网络优化配置（Python 原版 ESR/network_optimization.json） */
export function getNetworkOptimizationConfigPath(): string {
  return path.join(getEsrDir(), 'network_optimization.json')
}


/** Python 原版备份目录（CDBAK） */
export function getLegacyBackupDir(): string {
  return path.join(getUserDataPath(), 'CDBAK')
}

/** Python 原版备份配置文件（CDBAK/backup_config.json） */
export function getLegacyBackupConfigPath(): string {
  return path.join(getLegacyBackupDir(), 'backup_config.json')
}
