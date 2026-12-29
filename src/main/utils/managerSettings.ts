import * as path from 'node:path'
import * as fs from 'fs-extra'
import { parse, stringify } from 'smol-toml'
import { shell } from 'electron'
import { getUserDataPath, getGameWorkspaceDir } from './paths'
import { readProfileText } from './boundedText'
import { createModPathInspector, isLocalPathSyntax } from './modPathAccess'
import { withDataLock, replaceFiles } from './fileTransaction'
import { writeFileAtomically } from './configFiles'
import { getHttpsJson } from './boundedHttps'
import {
  managerDefaults,
  launchDefaults,
  type ManagerPreferences,
  type ManagerSettings,
  type LaunchSettings,
} from '../../shared/managerSettings'

const preferencesPath = () => path.join(getUserDataPath(), 'manager-preferences.json')
const launchPath = () => path.join(getGameWorkspaceDir(), 'launch-options.json')
const supportedSources = ['auto', 'portable', 'full', 'custom']
function preferences(manager: ManagerSettings, launch: LaunchSettings): ManagerPreferences {
  const booleans = [
    manager.startSteam,
    manager.startSteamOnOpen,
    manager.checkApp,
    manager.checkMe3,
    manager.checkMods,
    launch.showLogos,
    launch.diagnostics,
    launch.noBootBoost,
  ]
  if (
    booleans.some((item) => typeof item !== 'boolean') ||
    !supportedSources.includes(manager.source) ||
    !['v1', 'v2'].includes(manager.format) ||
    ![85, 90, 95, 100, 105, 110, 115, 120, 125].includes(manager.zoom)
  )
    throw Error('Invalid settings / 设置无效')
  if (
    (manager.me3Path !== null &&
      (!isLocalPathSyntax(manager.me3Path) || path.basename(manager.me3Path).toLowerCase() !== 'me3.exe')) ||
    (manager.source === 'custom' && !manager.me3Path) ||
    (manager.steamPath !== null && !isLocalPathSyntax(manager.steamPath)) ||
    (launch.config !== null && (!isLocalPathSyntax(launch.config) || !/\.toml$/i.test(launch.config)))
  )
    throw Error('Invalid launch location / 启动路径无效')
  return { manager, launch }
}
async function read<T extends object>(file: string, defaults: T): Promise<T> {
  try {
    const raw = JSON.parse(await readProfileText(file))
    if (typeof raw !== 'object' || !raw || Array.isArray(raw)) throw Error('Invalid settings file')
    return { ...defaults, ...raw }
  } catch (error: any) {
    if (error.code === 'ENOENT') return { ...defaults }
    throw error
  }
}
export async function managerSettings(): Promise<ManagerSettings> {
  return preferences(await read(preferencesPath(), managerDefaults), launchDefaults).manager
}
export async function getPreferences(): Promise<ManagerPreferences> {
  return preferences(await managerSettings(), await read(launchPath(), launchDefaults))
}
export async function customMe3(file: string) {
  const inspect = await createModPathInspector()
  if (
    path.basename(file).toLowerCase() !== 'me3.exe' ||
    !(await inspect(file))?.isFile() ||
    !(await inspect(path.join(path.dirname(file), 'me3-launcher.exe')))?.isFile()
  )
    throw Error('Select me3.exe alongside me3-launcher.exe / 请确认同目录存在 ME3 启动器')
  return file
}
export function setPreferences(scope: unknown, value: unknown, selectedPath = false) {
  return withDataLock(async () => {
    if (scope !== 'manager' && scope !== 'launch') throw Error('Unknown settings page')
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid preferences')
    const state = await getPreferences()
    const record = state[scope] as unknown as Record<string, unknown>
    for (const [key, item] of Object.entries(value)) {
      if (!Object.prototype.hasOwnProperty.call(scope === 'manager' ? managerDefaults : launchDefaults, key))
        throw Error('Unknown setting')
      if (['config', 'steamPath', 'me3Path'].includes(key) && item !== null && !selectedPath)
        throw Error('Use the file picker')
      record[key] = item
    }
    preferences(state.manager, state.launch)
    if (selectedPath) {
      const inspect = await createModPathInspector()
      if ('me3Path' in value && state.manager.me3Path) await customMe3(state.manager.me3Path)
      if (
        'steamPath' in value &&
        state.manager.steamPath &&
        !(await inspect(path.join(state.manager.steamPath, 'steam.exe')))?.isFile()
      )
        throw Error('Steam.exe not found')
      if ('config' in value && state.launch.config) {
        if (!(await inspect(state.launch.config))?.isFile()) throw Error('Choose a local TOML file')
        parse(await readProfileText(state.launch.config))
      }
    }
    await replaceFiles([
      { file: scope === 'manager' ? preferencesPath() : launchPath(), data: JSON.stringify(record, null, 2) },
    ])
    return state
  })
}
export async function launchArguments(args: string[]) {
  const { manager, launch } = await getPreferences()
  const result = args.slice()
  for (const [active, flag] of [
    [launch.noBootBoost, '--no-boot-boost'],
    [launch.showLogos, '--show-logos'],
    [launch.diagnostics, '-d'],
  ] as const) {
    if (active && !result.includes(flag)) result.push(flag)
  }
  let config = launch.config
  if (config || manager.steamPath) {
    const inspect = await createModPathInspector()
    if (config && !(await inspect(config))?.isFile())
      throw Error('ME3 configuration file not found / 找不到 ME3 配置文件')
    const data = config ? parse(await readProfileText(config)) : {}
    if (manager.steamPath) {
      if (!(await inspect(path.join(manager.steamPath, 'steam.exe')))?.isFile()) throw Error('Steam.exe not found')
      config = path.join(getGameWorkspaceDir(), 'runtime-options.toml')
      if (config.toLowerCase() === launch.config?.toLowerCase())
        throw Error('Choose a separate source configuration')
      await fs.ensureDir(path.dirname(config))
      await writeFileAtomically(config, stringify({ ...data, steam_dir: manager.steamPath }))
    }
    if (config) result.unshift('--config-file', config)
  }
  return result
}
export async function startSteamIfRequested(when: 'app' | 'game' = 'game') {
  const settings = await managerSettings()
  if (when === 'app' ? settings.startSteamOnOpen : settings.startSteam) {
    await shell.openExternal('steam://open/main')
  }
}
export async function appLatest() {
  const release = await getHttpsJson('https://api.github.com/repos/LuneInk/nmodm/releases/latest', 12000, {
    'User-Agent': 'Nmodm',
  })
  if (!/^v?\d+\.\d+\.\d+[\w.-]*$/.test(release?.tag_name)) throw Error('No published app release')
  return { version: release.tag_name as string, date: String(release.published_at || '').slice(0, 10) }
}
