import { runJob, controlJob } from './utils/managerJobs'
import { launchArguments } from './utils/managerSettings'
import { nightreignLaunchFile } from './utils/profileManager'
import { readGameCover, changeGameCover } from './utils/gameCovers'
import { managerAction } from './managerHandlers'
import { libraryAction } from './libraryHandlers'
import { checkStartupUpdates } from './utils/nexusTracking'
import { externalWebUrl } from './utils/navigationPolicy'
import { createModPathInspector } from './utils/modPathAccess'
import { launchLogs } from './utils/launchTracking'
import { watchInventory,stopInventoryWatch } from './utils/inventoryWatcher'
import { runForGame, serializeGameOperation } from './utils/gameContext'
import { listGamePresets, saveGamePreset, applyGamePreset, deleteGamePreset, getPresetEditor, writePresetDraft, validatePresetLaunch } from './utils/gamePresets'
import { ensureGameProfile, saveGameMods } from './utils/gameProfile'
import { listProfiles, getActiveProfile, getProfile, createProfile, duplicateProfile, renameProfile, deleteProfile, activateProfile, importProfile, exportProfile } from './utils/profileManager'
import { hasManagedProfile } from './utils/paths'
import { launchGameProfile, getGameLaunchMode, setGameLaunchMode } from './utils/gameLaunch'
import { GAME_CHANNELS } from '../shared/gameApi'
import { GameRegistry } from './utils/gameRegistry'
import { allGameIds, gameDefinition } from '../shared/games'
import { ipcMain, dialog, BrowserWindow, shell, app } from 'electron'
import { exec } from 'child_process'
import { promisify } from 'util'
import * as fs from 'fs-extra'
import * as path from 'path'
import { Me3Manager } from './utils/me3Manager'
import { ensureOnlineFixResources } from './utils/onlineFixResources'
import { deployEsl } from './utils/eslDeployment'
import { startEslSession, stopEslSession, isEslSessionRunning, isEslSessionActive, blockEslStarts } from './utils/eslLauncher'
import {
  backupSaveFile,
  convertSaveFile,
  restoreSaveFile,
  listBackupsCompat,
  pruneAutoBackups,
  resolveBackupPath,
  deleteBackup,
  loadBackupConfigCompat,
  saveBackupConfigCompat,
  type BackupConfig,
} from './utils/saveBackup'
import { applyNetworkOptimizations, restoreNetworkDefaults, getOptimizationStatus } from './utils/networkOptimizer'
import { applyCrack, removeCrack, getCrackStatus, ensureOnlineFixAvailable, getMissingOnlineFixFiles, extractOnlineFixZip } from './utils/crackManager'
import { cleanupGameProcesses, getRunningGameProcesses } from './utils/processCleaner'
import { createDllIsolatedEnv, forceUnloadSteamclient, restartSteamProcesses, escapeBatPath, sanitizeLaunchParams, isSafeFilename, isPathSafe } from './utils/dllManager'
import {
  scanModsDirectory,
  saveModsWithDependencies,
  addExternalPackage,
  addExternalNative,
  removeExternalPackage,
  removeExternalNative,
  clearModsConfig,
  getMe3ExecutablePath,
  type ModPackage,
  type ModNative,
} from './utils/modManager'
import {
  scanPresets,
  savePreset,
  deletePreset,
  isSafeFilename as isSafePresetFilename,
} from './utils/presetManager'
import { orderedMods } from './utils/modOrder'
import { scanModConflicts } from './utils/conflictScanner'
import { searchPlayerRecord } from './utils/recordSearcher'
import { checkSeamlessUpdate, downloadSeamlessUpdate } from './utils/seamlessModUpdater'
import { cancelDownloadTask, cleanupIncompleteDownloads } from './utils/downloadManager'
import { loadScaling, saveScaling } from './utils/nrscScaling'
import { validateGamePath, writeFileAtomically } from './utils/configFiles'
import { checkLaunchParams, loadLaunchParams, saveLaunchParams } from './utils/launchParams'
import {
  isNighterInstalled,
  loadNighterConfig,
  saveNighterConfig,
  resetNighterConfig,
} from './utils/nighterManager'
import {
  getOnlineFixDir,
  getGameConfigPath,
  getEsrDir,
  getEslDir,
  getMe3pDir,
  getModsDir,
  getBackupDir,
  getConfigFilePath,
  getMe3ConfigTomlPath,
  getUserDataPath,
} from './utils/paths'
import {
  validateEslStructure,
  readEslUserConfig,
  updateEslIniConfig,
} from './utils/eslManager'
import {
  validateEasyTierConfig,
  loadEasyTierConfigCompat,
  saveEasyTierConfigCompat,
  parseEasyTierRoomCode,
  buildShareRoomCode,
  listRoomsCompat,
  saveRoomCompat,
  deleteRoomCompat,
  assertRoomStorageSafe,
  EASYTIER_PUBLIC_SERVERS,
  type EasyTierConfig,
} from './utils/easytierCompat'
import { getLanModeStatus } from './utils/lanModeDetector'
import { EasyTierProcessManager } from './utils/easyTierProcess'

const execAsync = promisify(exec)

let easyTierWindow: BrowserWindow | null = null
const easyTierManager = new EasyTierProcessManager((channel, value) => {
  if (easyTierWindow && !easyTierWindow.isDestroyed()) easyTierWindow.webContents.send(channel, value)
})

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function stopEasyTierProcess() { return easyTierManager.stop() }
export function isEasyTierRunning() { return easyTierManager.running() }
export function blockEasyTierStarts() { return easyTierManager.blockStarts() }

function createPathDiagnostics(targetPath: string | null): { hasChinese: boolean; isDesktop: boolean; isOneDriveDesktop: boolean; isCloudDrive: boolean; issues: string[] } {
  const source = targetPath || ''
  const normalized = source.replace(/\\/g, '/')
  const lower = normalized.toLowerCase()
  const hasChinese = /[\u4e00-\u9fa5]/.test(source)
  const isDesktop = /(^|\/)desktop(\/|$)/i.test(normalized) || normalized.includes('/桌面/') || normalized.endsWith('/桌面')
  const isOneDriveDesktop = lower.includes('/onedrive/') && isDesktop
  const isCloudDrive = lower.includes('/onedrive/') || lower.includes('/dropbox/') || lower.includes('/google drive/') || lower.includes('/icloud')
  const issues: string[] = []
  if (!source) issues.push('未配置路径')
  if (hasChinese) issues.push('路径包含中文字符')
  if (isDesktop) issues.push('位于桌面目录')
  if (isOneDriveDesktop) issues.push('位于 OneDrive 桌面同步目录')
  else if (isCloudDrive) issues.push('位于云同步目录')
  return { hasChinese, isDesktop, isOneDriveDesktop, isCloudDrive, issues }
}

function getDefaultBackupConfig(): BackupConfig {
  return { backupPath: '', autoBackupEnabled: false, keepCount: 5 }
}

function isBackupConfig(value: unknown): value is BackupConfig {
  if (!value || typeof value !== 'object') return false
  const config = value as Record<string, unknown>
  return typeof config.backupPath === 'string'
    && typeof config.autoBackupEnabled === 'boolean'
    && typeof config.keepCount === 'number'
    && Number.isFinite(config.keepCount)
}

async function writeLanModeStatus(eslDir: string, active: boolean): Promise<void> {
  const statusFile = path.join(eslDir, 'lan_status.json')
  if (!active) {
    await fs.remove(statusFile)
    return
  }
  await fs.ensureDir(eslDir)
  await fs.writeJson(statusFile, {
    lan_mode_active: true,
    last_update: new Date().toISOString(),
    detection_method: 'electron_launcher',
    process_id: process.pid,
  }, { spaces: 2 })
}

async function isProcessElevated(): Promise<boolean> {
  if (process.platform !== 'win32') return true
  try {
    await execAsync('net session', { timeout: 3000, windowsHide: true })
    return true
  } catch {
    return false
  }
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

async function startProcessAsAdmin(exePath: string, args: string[]): Promise<void> {
  const argList = args.map((arg) => arg.includes(' ') ? `"${arg.replace(/"/g, '\\"')}"` : arg).join(' ')
  const command = `Start-Process -FilePath ${psQuote(exePath)} -ArgumentList ${psQuote(argList)} -Verb RunAs -WindowStyle Hidden -ErrorAction Stop`
  const encoded = Buffer.from(command, 'utf16le').toString('base64')
  await execAsync(`powershell.exe -NoProfile -EncodedCommand ${encoded}`, { timeout: 10000, windowsHide: true })
}



async function runAutoBackupIfEnabled(mainWindow: BrowserWindow | null | undefined): Promise<void> {
  const configFile = path.join(getUserDataPath(), 'backup-config.json')
  try {
    const config = await loadBackupConfigCompat(configFile)
    if (!config || !config.autoBackupEnabled || !config.backupPath) return
    const result = await backupSaveFile({
      sourcePath: config.backupPath,
      backupDir: getBackupDir(),
      backupName: `auto-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`,
      onProgress: (percent, msg) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('backup:progress', { percent, msg }) },
    })
    if (!result.success) console.warn(`[AutoBackup] ${result.error || '自动备份失败'}`)
    else await pruneAutoBackups(getBackupDir(),config.keepCount,result.backupPath)
  } catch (e) {
    console.warn(`[AutoBackup] ${getErrorMessage(e)}`)
  }
}

function validateEasyTierArg(value: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(value)
}

function quoteToml(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function getEasyTierPeers(config: EasyTierConfig): string[] {
  const selected = (config.publicServers || []).map((id) => EASYTIER_PUBLIC_SERVERS[id]).filter(Boolean)
  const custom = (config.customPeers || []).filter(Boolean)
  const peers = [...custom, ...selected]
  return peers.length ? peers : ['tcp://public.easytier.top:11010']
}

function parseServerHost(uri: string): string | null {
  const host = uri.replace(/^\w+:\/\//, '').split(':')[0]?.trim()
  if (!host || !/^[a-zA-Z0-9.-]+$/.test(host)) return null
  return host
}

async function measurePingLatency(host: string): Promise<number> {
  try {
    const { stdout } = await execAsync(`ping -n 3 ${host}`, { timeout: 10000, windowsHide: true, encoding: 'buffer' })
    const output = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout)
    const match = output.match(/(?:平均|Average)\s*=\s*(?:<)?(\d+)\s*ms/i) || output.match(/=\s*(?:<)?(\d+)\s*ms\s*$/im)
    return match ? Number(match[1]) : -1
  } catch {
    return -1
  }
}

function buildEasyTierToml(config: EasyTierConfig): string {
  const peers = getEasyTierPeers(config)
  const lines: string[] = [
    `hostname = ${quoteToml(config.machineId || 'NmodmPlayer')}`,
    `instance_name = ${quoteToml(config.networkName)}`,
    `dhcp = ${config.useDhcp}`,
    `listeners = [${config.tcpListen ? quoteToml('tcp://0.0.0.0:11010') : quoteToml('udp://0.0.0.0:11010')}]`,
    `rpc_portal = ${quoteToml('127.0.0.1:15888')}`,
  ]
  if (!config.useDhcp && config.peerIp) lines.push(`ipv4 = ${quoteToml(config.peerIp)}`)
  lines.push('', '[network_identity]', `network_name = ${quoteToml(config.networkName)}`, `network_secret = ${quoteToml(config.networkSecret)}`, '')
  for (const peer of peers) lines.push('[[peer]]', `uri = ${quoteToml(peer)}`, '')
  lines.push('[flags]')
  lines.push(`enable_kcp_proxy = ${config.kcpProxy}`)
  lines.push(`enable_quic_proxy = ${config.quicProxy}`)
  lines.push(`latency_first = ${config.latencyFirst}`)
  lines.push(`multi_thread = ${config.multiThread}`)
  lines.push(`enable_encryption = ${config.encryption}`)
  lines.push(`enable_ipv6 = ${config.ipv6}`)
  lines.push(`use_smoltcp = ${config.smoltcp}`)
  if (config.compression) lines.push('data_compress_algo = 2')
  return `${lines.join('\n')}\n`
}

async function writeEasyTierToml(configPath: string, config: EasyTierConfig): Promise<void> {
  await fs.writeFile(configPath, buildEasyTierToml(config), 'utf-8')
}



export function registerIpcHandlers(mainWindow?: BrowserWindow | null, verifiedClose?: () => void) {
  easyTierWindow = mainWindow || null
  const onlineFixDir = getOnlineFixDir()
  const gameConfigPath = getGameConfigPath()
  const games = new GameRegistry(getUserDataPath(), gameConfigPath)
  let pendingOperations = 0
  let changingGame = false
  // Unscoped legacy operations remain Nightreign-only; shared tools are explicitly allowed.
  const scopedListeners = new Map<string, Parameters<typeof ipcMain.handle>[1]>()
  const sharedToolChannel = (channel: string) => channel.startsWith('me3:') || channel.startsWith('easytier-tool:') || channel.startsWith('download:') || channel === 'vcredist:fix'
  const handle: typeof ipcMain.handle = (channel, listener) => {
    scopedListeners.set(channel, listener)
    ipcMain.handle(channel, async (event, ...args) => {
      if (channel.startsWith('i18n:') || channel === 'app:version' || channel === 'shell:open-external' || channel === 'me3:get-status') {
        return listener(event, ...args)
      }
      if (changingGame) return { success: false, error: 'Game selection is changing; retry shortly' }
      pendingOperations++
      try {
        try {
          if (fs.existsSync(games.file)) {
            const state = await games.read()
            if (!gameDefinition(state.activeGameId).capabilities.legacyOperations && !sharedToolChannel(channel)) {
              return { success: false, error: 'This operation currently supports Nightreign only' }
            }
          }
        } catch (error: any) { return { success: false, error: error.message } }
        return await listener(event, ...args)
      } finally { pendingOperations-- }
    })
  }
  let startupUpdates: ReturnType<typeof checkStartupUpdates> | undefined
  ipcMain.handle('games:invoke', async (event, id: unknown, channel: unknown, args: unknown) => {
    if(channel==='game:manager'&&Array.isArray(args)&&args[0]==='unwatch-inventory'){
      stopInventoryWatch(event.sender,args[1])
      return {success:true}
    }
    if (changingGame) return { success: false, error: 'Game selection is changing' }
    // Background reads have immutable game context and may outlive the page.
    const readingCover = channel === 'game:cover' && Array.isArray(args) && ['read', 'retry', 'thumbnail'].includes(args[0])
    const background = readingCover || (channel==='game:catalog' && Array.isArray(args) && args[0]==='modes') || ['game:workspace', 'game:profiles-list', 'game:profiles-read', 'game:presets-list',
      'game:presets-editor', 'mods:scan-conflicts', 'mods:preview-config'].includes(String(channel)) ||
      (channel === 'game:manager' && Array.isArray(args) && ['watch-inventory','inventory-stamp', 'inventory', 'settings', 'me3-status', 'app-latest', 'profile', 'profile-compare', 'requirements'].includes(args[0])) ||
      (channel === 'game:library' && Array.isArray(args) && (['list', 'downloads', 'nexus-session', 'files', 'config', 'accounts', 'backups', 'community'].includes(args[0]) || (args[0]==='nexus-check' && args[2]===true)))
    if (!background) pendingOperations++
    try {
      const game = gameDefinition(id)
      if (typeof channel !== 'string' || !(GAME_CHANNELS as readonly string[]).includes(channel) || !Array.isArray(args)) throw new Error('Unsupported game operation')
      if (channel === 'game:job' && args[0] !== 'run') return { success: true, data: controlJob(game.id, args[1], event.sender, args[0], args[2], args[3]) }
      const registry = await games.read()
      if (registry.activeGameId !== game.id) throw new Error('Game changed; reload this page before continuing')
      // Artwork is display-only and read from local files without blocking other queues.
      if (readingCover) {
        const preview = args[0] === 'thumbnail'
        const data = await readGameCover(preview ? args[1] : game.id, preview)
        return { success: true, data }
      }
      if (channel === 'game:library' && args[0] === 'nexus-check' && args[1] === null && args[2] === true) {
        startupUpdates ??= checkStartupUpdates(registry.visibleGames || [...allGameIds])
        return {success:true, data:await startupUpdates}
      }
      return await serializeGameOperation(game.id, () => runForGame(game.id, async () => {
        if (channel === 'game:cover') return { success: true, data: await changeGameCover(mainWindow, game.id, args[0], loadLanguageConfig() === 'en_US') }
        if (channel === 'game:job') {
          const result = await runJob(args[1], event.sender, () => libraryAction(mainWindow, args.slice(2), registry.installations[game.id].executablePath, loadLanguageConfig() === 'en_US'))
          return { success: true, data: result }
        }
        if(channel==='game:manager'&&args[0]==='watch-inventory')return {success:true,data:await watchInventory(event.sender,args[1])}
        if (channel === 'game:manager') return { success: true, data: await managerAction(mainWindow, args) }
        if (channel === 'game:library') return { success: true, data: await libraryAction(mainWindow, args, registry.installations[game.id].executablePath, loadLanguageConfig() === 'en_US') }
        if (channel==='game:catalog' && args[0]==='modes') {
          const entries=await Promise.all(allGameIds.map(async id=>[id,id==='nightreign'?'custom':await runForGame(id,getGameLaunchMode).catch(()=>'unknown')]))
          return {success:true,data:Object.fromEntries(entries)}
        }
        if (channel === 'game:catalog') return { success: true, data: await games.editCatalog(args[0], args[1]) }
        if (channel === 'game:arrange') return { success: true, data: await games.arrange(args[0]) }
        if (channel.startsWith('game:profiles-')) {
          if (channel === 'game:profiles-list') return { success: true, data: await listProfiles() }
          if (channel === 'game:profiles-read') return { success: true, data: await getProfile(args[0]) }
          if (channel === 'game:profiles-create') return { success: true, data: await createProfile(args[0]) }
          if (channel === 'game:profiles-copy') return { success: true, data: await duplicateProfile(args[0], args[1]) }
          if (channel === 'game:profiles-rename') { await renameProfile(args[0], args[1]); return { success: true } }
          if (channel === 'game:profiles-delete') { await deleteProfile(args[0]); return { success: true } }
          if (channel === 'game:profiles-activate') { await activateProfile(args[0]); return { success: true } }
          if (channel === 'game:profiles-import') {
            const options = { filters: [{ name: 'ME3 Profile', extensions: ['me3', 'toml'] }], properties: ['openFile'] as Array<'openFile'> }
            const choice = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
            if (choice.canceled || !choice.filePaths[0]) return { success: true, canceled: true }
            return { success: true, data: await importProfile(choice.filePaths[0]) }
          }
          if (channel === 'game:profiles-export') {
            const profile = await getProfile(args[0])
            const safeName = (profile.name || game.id).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '') || 'profile'
            const options = { defaultPath: `${safeName}${args[1] === 'v2' ? '.v2' : ''}.me3`, filters: [{ name: 'ME3 Profile', extensions: ['me3'] }] }
            const choice = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
            if (choice.canceled || !choice.filePath) return { success: true, canceled: true }
            await exportProfile(args[0], choice.filePath, args[1] === 'v2' ? 'v2' : 'v1')
            return { success: true, data: { path: choice.filePath } }
          }
        }
        const managed = hasManagedProfile()
        if ((game.id !== 'nightreign' || managed) && channel !== 'game:launch') await ensureGameProfile()
        if (channel.startsWith('game:presets-')) {
          if (game.id === 'nightreign') throw new Error('Use Nightreign presets for this game')
          if (channel === 'game:presets-list') return { success: true, data: await listGamePresets() }
          if (channel === 'game:presets-editor') return { success: true, data: await getPresetEditor(args[0]) }
          if (channel === 'game:presets-write') return { success: true, data: await writePresetDraft(args[0]) }
          if (channel === 'game:presets-save') return { success: true, data: await saveGamePreset(args[0]) }
          if (channel === 'game:presets-delete') { await deleteGamePreset(args[0]); return { success: true } }
          const presetName = channel === 'game:presets-launch' ? await validatePresetLaunch(args[0]) : undefined
          await applyGamePreset(args[0])
          if (channel === 'game:presets-launch') await launchGameProfile(registry.installations[game.id].executablePath, undefined, presetName)
          return { success: true }
        }
        if (channel === 'game:workspace') {
          const catalog = await listProfiles()
          const executable = registry.installations[game.id].executablePath
          const executableReady = executable ? !!(await (await createModPathInspector())(executable).catch(()=>null))?.isFile() : false
          return { success: true, data: { executableReady, profileId: catalog.activeId, modsPath: getModsDir(), profilePath: getMe3ConfigTomlPath(), profileName: catalog.profiles.find(p => p.active)?.name, managedProfile: managed, launchMode: game.id === 'nightreign' ? 'custom' : await getGameLaunchMode() } }
        }
        if (channel === 'game:open-mods') {
          await fs.ensureDir(getModsDir())
          const error = await shell.openPath(getModsDir())
          return error ? { success: false, error } : { success: true }
        }
        if (channel === 'game:set-mode') {
          await setGameLaunchMode(args[0]); return { success: true }
        }
        if (channel === 'game:launch') {
          if (game.id === 'nightreign' && !managed) return scopedListeners.get('quick-launch:run')!(event)
          const executable = registry.installations[game.id].executablePath
          const catalog = await listProfiles()
          const profileName = catalog.profiles.find(p => p.active)?.name || undefined
          await launchGameProfile(executable, game.id === 'nightreign' ? 'custom' : undefined, profileName,
            game.id === 'nightreign' ? { env: executable ? createDllIsolatedEnv(path.dirname(executable)) : undefined, beforeLaunch: () => runAutoBackupIfEnabled(mainWindow) } : undefined)
          return { success: true }
        }
        if (game.id !== 'nightreign' || managed) {
          if (channel === 'mods:scan' || channel === 'mods:scan-natives') {
            const current = await scanModsDirectory()
            return channel === 'mods:scan' ? { success: true, mods: current.packages } : { success: true, natives: current.natives }
          }
          if (channel === 'mods:add-external' || channel === 'mods:add-native') {
            const native = channel === 'mods:add-native'
            const options = native ? { filters: [{ name: 'DLL', extensions: ['dll'] }], properties: ['openFile'] as Array<'openFile'> } : { properties: ['openDirectory'] as Array<'openDirectory'> }
            const choice = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
            if (choice.canceled || !choice.filePaths[0]) return { success: false }
            const file = path.resolve(choice.filePaths[0])
            const relative = path.relative(getModsDir(), file)
            if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Use the internal Mod list for this path')
            const inspect = await createModPathInspector()
            const stat = await inspect(file)
            if (!stat || (native ? !stat.isFile() || path.extname(file).toLowerCase() !== '.dll' : !stat.isDirectory())) throw new Error('Invalid Mod path')
            const current = await scanModsDirectory()
            const name = path.basename(file)
            if (native) {
              if (current.natives.some(n => path.basename(n.path).toLowerCase() === name.toLowerCase())) throw new Error('A DLL with this name already exists')
              current.natives.push({ path: file, enabled: true, isExternal: true })
            } else {
              if (current.packages.some(p => p.id.toLowerCase() === name.toLowerCase())) throw new Error('A Mod with this name already exists')
              current.packages.push({ id: name, source: file, enabled: true, isExternal: true })
            }
            await saveGameMods(current.packages, current.natives)
            return { success: true }
          }
          if (channel === 'mods:save-config') {
            const payload = args[0]
            if (!payload || !Array.isArray(payload.mods) || !Array.isArray(payload.natives)) throw new Error('Invalid Mod configuration')
            await saveGameMods(payload.mods, payload.natives, payload.revision)
            return { success: true }
          }
          if (channel === 'mods:remove-external-mod' || channel === 'mods:remove-external-native') {
            const current = await scanModsDirectory()
            if (channel === 'mods:remove-external-mod') current.packages = current.packages.filter(p => !p.isExternal || p.id !== args[0])
            else current.natives = current.natives.filter(n => !n.isExternal || path.basename(n.path) !== args[0])
            await saveGameMods(current.packages, current.natives)
            return { success: true }
          }
          if (channel === 'mods:clear-config') {
            const current = await scanModsDirectory()
            await saveGameMods(current.packages.map(p => ({ ...p, enabled: false, loadBefore: undefined, loadAfter: undefined })), current.natives.map(n => ({ ...n, enabled: false, loadBefore: undefined, loadAfter: undefined, loadEarly: false })))
            return { success: true }
          }
        }
        const listener = scopedListeners.get(channel)
        if (!listener) throw new Error('Game operation unavailable')
        return listener(event, ...args)
      }))
    } catch (error: any) { return { success: false, error: error.message } }
    finally { if (!background) pendingOperations-- }
  })
  ipcMain.handle('launch:log', async (_, id: unknown, cursor?: import('../shared/launchLogs').LaunchLogCursor) => {
    try { return { success: true, data: await launchLogs().read(gameDefinition(id).id, cursor) } }
    catch (error: any) { return { success: false, error: error.message } }
  })
  ipcMain.handle('launch:open-log', async (_, id: unknown, folder: unknown) => {
    try {
      if (typeof folder !== 'boolean') throw new Error('Invalid log action')
      const record = await launchLogs().read(gameDefinition(id).id)
      if (!record) throw new Error('No launch log yet')
      const error = await shell.openPath(folder ? path.dirname(record.logPath) : record.logPath)
      return error ? { success: false, error } : { success: true }
    } catch (error: any) { return { success: false, error: error.message } }
  })
  ipcMain.handle('games:get', async () => {
    try { return { success: true, data: await games.read() } }
    catch (error: any) { return { success: false, error: error.message } }
  })
  const changeGames = async (work: () => Promise<unknown>) => {
    if (pendingOperations || changingGame) return { success: false, error: 'Wait for the current operation to finish' }
    changingGame = true
    try { return { success: true, data: await work() } }
    catch (error: any) { return { success: false, error: error.message } }
    finally { changingGame = false }
  }
  ipcMain.handle('games:select', (_, id: unknown) => changeGames(() => games.select(id)))
  ipcMain.handle('games:save-path', (_, id: unknown, value: unknown) => changeGames(() => games.savePath(id, value)))
  ipcMain.handle('games:browse', async (_, id: unknown) => {
    gameDefinition(id)
    const options = { filters: [{ name: 'Executable', extensions: ['exe'] }], properties: ['openFile'] as Array<'openFile'> }
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : result.filePaths[0]
  })

  const esrDir = getEsrDir()
  const easyTierExe = path.join(esrDir, 'easytier-core.exe')
  const eslDir = getEslDir()
  const eslFlagPath = path.join(eslDir, '.esl_extracted')
  const steamSettingsDir = path.join(eslDir, 'steam_settings')
  const configsUserIniPath = path.join(steamSettingsDir, 'configs.user.ini')
  const me3Dir = getMe3pDir()
  const legacyCommand = (executable:string,args:string[]) => [executable.replace(/%/g,'%%'), ...args.map(arg => path.isAbsolute(arg) ? '"'+escapeBatPath(arg).replace(/%/g,'%%')+'"' : arg)]
  const configFile = getConfigFilePath()
  const me3Manager = new Me3Manager()

  const escapePowerShellString = (value: string) => value.replace(/'/g, "''")

  const getFileVersion = async (filePath: string): Promise<string> => {
    try {
      const escapedPath = escapePowerShellString(filePath)
      const { stdout } = await execAsync(
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "(Get-Item -LiteralPath '${escapedPath}').VersionInfo.FileVersion"`,
        { windowsHide: true, timeout: 5000 }
      )
      const version = stdout.trim()
      if (version) return version
    } catch {}

    try {
      const stat = await fs.stat(filePath)
      const date = stat.mtime
      return `文件版本: ${date.getFullYear()}.${date.getMonth() + 1}.${date.getDate()} (大小: ${stat.size} 字节)`
    } catch {
      return '无法获取'
    }
  }

  const saveLanguageConfig = async (lang: unknown) => {
    if (lang !== 'zh_CN' && lang !== 'en_US') throw new Error('不支持的语言')
    const oldConfig = await fs.pathExists(configFile) ? await fs.readJson(configFile) : {}
    if (!oldConfig || typeof oldConfig !== 'object' || Array.isArray(oldConfig)) {
      throw new Error('配置文件格式错误，请先检查 nmodm-config.json；原文件未修改')
    }
    await writeFileAtomically(configFile, `${JSON.stringify({ ...oldConfig, language: lang }, null, 2)}\n`)
  }

  const loadLanguageConfig = () => {
    try {
      if (fs.existsSync(configFile)) {
        const data = fs.readJsonSync(configFile)
        return data?.language === 'en_US' ? 'en_US' : 'zh_CN'
      }
    } catch {}
    return 'zh_CN'
  }

  // ─── 窗口控制 ──────────────────────────────────────
  ipcMain.on('window-minimize', () => mainWindow?.minimize())
  ipcMain.on('window-maximize', () => {
    if (mainWindow?.isMaximized()) mainWindow.unmaximize()
    else mainWindow?.maximize()
  })
  ipcMain.on('window-close', event => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return
    if (verifiedClose) verifiedClose()
    else mainWindow.close()
  })

  // ─── 应用信息 ──────────────────────────────────────
  handle('app:version', async () => app.getVersion())

  // ─── 游戏路径配置 ──────────────────────────────────
  handle('config:get-game-path', async () => {
    try {
      if (await fs.pathExists(gameConfigPath)) {
        const content = await fs.readFile(gameConfigPath, 'utf-8')
        return content.trim().replace(/^"|"$/g, '')
      }
      return null
    } catch { return null }
  })

  handle('config:set-game-path', async (_, gamePath: unknown) => {
    try {
      const normalized = await validateGamePath(gamePath)
      await games.savePath('nightreign', normalized)
      return { success: true }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('config:browse-game-path', async () => {
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, {
        title: '选择 nightreign.exe',
        filters: [{ name: 'Executable', extensions: ['exe'] }],
        properties: ['openFile'],
      })
      : await dialog.showOpenDialog({
        filters: [{ name: 'Executable', extensions: ['exe'] }],
        properties: ['openFile'],
      })
    return result.canceled ? null : result.filePaths[0]
  })

  handle('config:browse-save-file', async () => {
    try {
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, {
          title: '选择 .sl2 存档文件',
          filters: [{ name: 'Nightreign / Elden Ring Save', extensions: ['sl2', 'bak'] }],
          properties: ['openFile'],
        })
        : await dialog.showOpenDialog({
          filters: [{ name: 'Nightreign / Elden Ring Save', extensions: ['sl2', 'bak'] }],
          properties: ['openFile'],
        })
      return { success: true, path: result.canceled ? null : result.filePaths[0] }
    } catch (e) { return { success: false, path: null, error: getErrorMessage(e) } }
  })

  handle('shell:open-external', async (_, url: string) => {
    try {
      await shell.openExternal(externalWebUrl(url))
      return { success: true }
    } catch (e) { return { success: false, error: getErrorMessage(e) } }
  })

  // ─── 游戏信息检测 ──────────────────────────────────
  handle('config:get-game-info', async () => {
    try {
      const gamePathRaw = await fs.pathExists(gameConfigPath)
        ? (await fs.readFile(gameConfigPath, 'utf-8')).trim().replace(/^"|"$/g, '')
        : null
      let gameVersion: string | null = null
      let steamApi64Size: number | null = null
      let gamePathValid = false
      gamePathValid = await validateGamePath(gamePathRaw).then(() => true, () => false)
      if (gamePathRaw && gamePathValid) {
        gameVersion = await getFileVersion(gamePathRaw)
        const gameDir = path.dirname(gamePathRaw)
        const steamApiPath = path.join(gameDir, 'steam_api64.dll')
        if (await fs.pathExists(steamApiPath)) {
          const stat = await fs.stat(steamApiPath)
          steamApi64Size = stat.size
        }
      }
      const onlineFixMissing = await getMissingOnlineFixFiles()
      const onlineFixStatus = onlineFixMissing.length === 0
      return { gameVersion, steamApi64Size, onlineFixStatus, onlineFixMissing, gamePathValid, pathDiagnostics: createPathDiagnostics(gamePathRaw) }
    } catch { return { gameVersion: null, steamApi64Size: null, onlineFixStatus: false, onlineFixMissing: [], gamePathValid: false, pathDiagnostics: createPathDiagnostics(null) } }
  })

  // ─── 软件路径检测 ──────────────────────────────────
  handle('config:get-software-paths', async () => {
    const me3Path = fs.existsSync(path.join(me3Dir, 'bin', 'me3.exe')) ? path.join(me3Dir, 'bin') : null
    const easyTierPath = fs.existsSync(easyTierExe) ? esrDir : null
    const onlineFixPath = fs.existsSync(onlineFixDir) ? onlineFixDir : null
    const eslPath = fs.existsSync(eslFlagPath) ? eslDir : null
    return { me3Path, easyTierPath, onlineFixPath, eslPath }
  })

  // ─── 破解管理（使用 crackManager 模块） ─────────────
  handle('config:apply-crack', async () => {
    return await applyCrack()
  })

  handle('config:remove-crack', async () => {
    return await removeCrack()
  })

  handle('config:restore-steam-api', async () => {
    try {
      if (!(await fs.pathExists(gameConfigPath))) return { success: false, message: '未配置游戏路径' }
      const gamePathRaw = (await fs.readFile(gameConfigPath, 'utf-8')).trim().replace(/^"|"$/g, '')
      const gamePath = await validateGamePath(gamePathRaw)
      const ready = await ensureOnlineFixResources(['steam_api64.dll'])
      if (!ready.success) return { success: false, message: ready.error }
      const src = path.join(onlineFixDir, 'steam_api64.dll')
      if (!(await fs.stat(src).then(stat => stat.isFile(), () => false))) return { success: false, message: 'OnlineFix 中未找到 steam_api64.dll 文件' }
      const dest = path.join(path.dirname(gamePath), 'steam_api64.dll')
      if (!(await fs.stat(dest).then(stat => stat.isFile(), () => false))) return { success: false, message: '游戏目录中未找到原 steam_api64.dll 文件' }
      const replacement = await fs.readFile(src)
      const original = await fs.readFile(dest)
      if (original.equals(replacement)) return { success: true, message: 'steam_api64.dll 已恢复' }
      const backup = `${dest}.bak`
      try {
        await fs.writeFile(backup, original, { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const sameBackup = await fs.readFile(backup).then(data => data.equals(original), () => false)
        if (!sameBackup) return { success: false, message: '已有不同的 steam_api64.dll.bak，请先另存并处理旧备份后重试；原 DLL 未修改' }
      }
      await writeFileAtomically(dest, replacement)
      return { success: true, message: 'steam_api64.dll 已恢复' }
    } catch (e) { return { success: false, message: getErrorMessage(e), error: getErrorMessage(e) } }
  })

  handle('config:repair-onlinefix', async () => {
    try {
      const extracted = await extractOnlineFixZip()
      if (!extracted.success) return { success: false, message: extracted.error || 'OnlineFix 解压失败' }
      const ready = await ensureOnlineFixAvailable()
      return ready
        ? { success: true, message: 'OnlineFix 文件已修复' }
        : { success: false, message: '修复后仍有 OnlineFix 文件缺失' }
    } catch (e) { return { success: false, message: getErrorMessage(e), error: getErrorMessage(e) } }
  })

  handle('config:get-crack-status', async () => {
    const status = await getCrackStatus()
    return { applied: status.applied, files: status.files, missing: status.missing }
  })

  handle('config:ensure-onlinefix', async () => {
    const ready = await ensureOnlineFixAvailable()
    return { success: ready }
  })

  // ─── 系统检查与修复 ────────────────────────────────
  handle('config:check-system', async () => {
    const details: string[] = []
    let vcredist = false, directx = false, dotnet = false
    try {
      await execAsync('reg query "HKLM\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64" /v Version', { timeout: 5000 })
      vcredist = true
      details.push('VC++ Redistributable 2015-2022 x64: 已安装')
    } catch { details.push('VC++ Redistributable 2015-2022 x64: 未安装') }
    try {
      await execAsync('reg query "HKLM\\SOFTWARE\\Microsoft\\DirectX"', { timeout: 5000 })
      directx = true
      details.push('DirectX: 已安装')
    } catch { details.push('DirectX: 状态未知') }
    try {
      await execAsync('reg query "HKLM\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full" /v Release', { timeout: 5000 })
      dotnet = true
      details.push('.NET Framework 4.x: 已安装')
    } catch { details.push('.NET Framework 4.x: 未安装') }
    return { vcredist, directx, dotnet, details }
  })

  handle('config:fix-system', async (_, component: string) => {
    if (!mainWindow) return { success: false, message: '主窗口未就绪' }
    if (component === 'vcredist') return await me3Manager.fixVcredist(mainWindow)
    return { success: false, message: `暂不支持修复 ${component}` }
  })

  // ─── 进程清理 ──────────────────────────────────────
  handle('system:cleanup-processes', async () => {
    const result = await cleanupGameProcesses()
    return result
  })

  handle('system:get-running-processes', async () => {
    try { return { success: true, processes: await getRunningGameProcesses() } }
    catch (error) { return { success: false, processes: [], error: getErrorMessage(error) } }
  })

  // ─── ESL 局域网联机 ────────────────────────────────
  handle('esl:deploy', async () => {
    try {
      if (isEslSessionRunning()) return { success: false, error: '请先退出局域网联机，再重新部署 ESL' }
      return await deployEsl()
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('esl:get-status', async () => {
    const integrity = validateEslStructure(eslDir)
    const deployed = fs.existsSync(eslFlagPath) && integrity.valid
    return { deployed, progress: deployed ? 100 : 0, missing: integrity.missing }
  })

  handle('esl:read-config', async () => {
    return await readEslUserConfig(configsUserIniPath)
  })

  handle('esl:write-config', async (_, { name, steamId }) => {
    return await updateEslIniConfig(configsUserIniPath, steamId, name)
  })

  handle('esl:launch-loader', async () => {
    try {
      const game = await validateGamePath((await fs.readFile(gameConfigPath, 'utf8')).trim().replace(/^"|"$/g, ''))
      return await startEslSession(game)
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('esl:exit-lan', async () => {
    const releaseEasy = blockEasyTierStarts()
    const releaseEsl = blockEslStarts()
    const release = () => { releaseEasy(); releaseEsl() }
    let exiting = false
    try {
      const stopped = await stopEasyTierProcess()
      if (!stopped.success) return { success: false, message: stopped.error || 'EasyTier 停止失败，LAN 状态已保留' }
      const eslStopped = await stopEslSession()
      if (!eslStopped.success) return { success: false, message: eslStopped.error }
      const unload = await forceUnloadSteamclient()
      const restart = await restartSteamProcesses()
      const success = unload.success && restart.success
      if (success) await writeLanModeStatus(eslDir, false)
      const messages = [unload.message, restart.message, success ? '局域网模式状态已清理' : '局域网模式状态已保留，请完成清理后重试'].filter(Boolean)

      // 延迟重启应用以清理 DLL 注入状态（对齐 Python restart_nmodm_application）
      if (success) {
        exiting = true
        setTimeout(() => {
          try { app.relaunch(); app.exit(0) }
          finally { release() }
        }, 1500)
      }

      return { success, message: success ? `安全退出完成: ${messages.join('；')}，应用即将重启...` : `安全退出未完全成功: ${messages.join('；')}` }
    } catch (e: any) { return { success: false, message: e.message } }
    finally { if (!exiting) release() }
  })

  handle('esl:check-dll', async () => {
    try {
      const gamePathRaw = (await fs.readFile(gameConfigPath, 'utf-8')).trim().replace(/^"|"$/g, '')
      if (!gamePathRaw) return { success: false, injected: false, message: '未配置游戏路径' }
      const gameDir = path.dirname(gamePathRaw)
      const dllDeployed = fs.existsSync(path.join(gameDir, 'winmm.dll'))
      const lanStatus = await getLanModeStatus()
      const lanModeActive = isEslSessionActive() || lanStatus.isLanMode
      return {
        success: true,
        injected: dllDeployed && lanModeActive,
        deployed: dllDeployed,
        lanModeActive,
        message: dllDeployed
          ? (lanModeActive ? '局域网模式已启用' : '联机 DLL 已部署')
          : '联机 DLL 未部署',
      }
    } catch (e: any) { return { success: false, injected: false, message: e.message } }
  })

  handle('esl:locate-save', async () => {
    try {
      const savesRoot = path.join(app.getPath('appData'), 'Nightreign')
      const options: Electron.OpenDialogOptions = {
        title: '选择 Steam ID 存档文件夹',
        properties: ['openDirectory'],
      }
      if (await fs.pathExists(savesRoot)) options.defaultPath = savesRoot

      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options)
      if (result.canceled || !result.filePaths[0]) return { success: false }

      const saveDir = result.filePaths[0]
      const dirMatch = saveDir.match(/(?:^|[\\/])(76\d{15})(?:[\\/]|$)/)
      if (dirMatch) return { success: true, steamId: dirMatch[1] }
      return { success: false, error: '请选择名称为 Steam ID 的存档文件夹' }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  // ─── EasyTier 进程管理 ─────────────────────────────
  handle('easytier:start', async (_, params: { roomName: string; nodeIp: string; networkSecret: string }) => {
    return easyTierManager.start(async () => {
      if (!(await fs.pathExists(easyTierExe))) throw new Error('未找到 easytier-core.exe')
      if (!(await fs.pathExists(path.join(esrDir, 'wintun.dll')))) throw new Error('缺少 WinTUN 驱动文件 wintun.dll，请重新下载 EasyTier 工具包')
      const savedConfig = await loadEasyTierConfigCompat()
      const config: EasyTierConfig = {
        networkName: params.roomName,
        machineId: String(savedConfig.machineId || 'NmodmPlayer'),
        networkSecret: params.networkSecret,
        useDhcp: params.nodeIp === 'dhcp',
        peerIp: params.nodeIp === 'dhcp' ? '' : params.nodeIp,
        encryption: savedConfig.encryption ?? true,
        ipv6: savedConfig.ipv6 ?? false,
        latencyFirst: savedConfig.latencyFirst ?? true,
        multiThread: savedConfig.multiThread ?? true,
        winipBroadcast: savedConfig.winipBroadcast ?? false,
        autoMetric: savedConfig.autoMetric ?? true,
        kcpProxy: savedConfig.kcpProxy ?? true,
        quicProxy: savedConfig.quicProxy ?? true,
        smoltcp: savedConfig.smoltcp ?? false,
        compression: savedConfig.compression ?? false,
        tcpListen: savedConfig.tcpListen ?? false,
        publicServers: savedConfig.publicServers || [],
      }
      if (!config.networkName || !validateEasyTierArg(config.networkName)) throw new Error('房间名只能包含字母、数字、点、连字符')
      if (!config.useDhcp && (!config.peerIp || !validateEasyTierArg(config.peerIp))) throw new Error('节点 IP 格式不合法')
      if (!config.networkSecret || !validateEasyTierArg(config.networkSecret)) throw new Error('网络密钥格式不合法')
      const tomlPath = path.join(esrDir, 'easytier.toml')
      await writeEasyTierToml(tomlPath, config)
      const cmdArgs = ['--config-file', tomlPath]
      return { exe: easyTierExe, args: cmdArgs,
        elevate: process.platform === 'win32' && !(await isProcessElevated()) ? () => startProcessAsAdmin(easyTierExe, cmdArgs) : undefined }
    })
  })

  handle('easytier:stop', async () => await stopEasyTierProcess())

  handle('easytier:get-status', async () => {
    try { return { success: true, running: await isEasyTierRunning() } }
    catch (error) { return { success: false, running: null, error: getErrorMessage(error) } }
  })

  // ─── EasyTier 扩展 ─────────────────────────────────
  handle('easytier:install-status', async () => {
    const installed = fs.existsSync(easyTierExe)
    let version: string | null = null
    const vf = path.join(esrDir, 'version.json')
    if (fs.existsSync(vf)) { try { version = fs.readJsonSync(vf).version || null } catch {} }
    return { installed, version }
  })

  handle('easytier:list-rooms', async () => {
    try {
      const rooms = await listRoomsCompat()
      return { success: true, rooms }
    } catch (e: any) { return { success: false, error: e.message, rooms: [] } }
  })

  handle('easytier:join-room', async (_, roomCode: string, playerName: string) => {
    return easyTierManager.start(async () => {
      if (!roomCode) throw new Error('房间码不能为空')
      if (!playerName || !validateEasyTierArg(playerName)) throw new Error('玩家名格式不合法')
      const config = parseEasyTierRoomCode(roomCode, playerName)
      await assertRoomStorageSafe(config.networkName)
      if (!config.encryption) {
        const options = {
          type: 'warning' as const, title: '加入未加密房间',
          message: `房间“${config.networkName}”要求关闭流量加密。`,
          detail: '旧版分享码未声明加密时也使用此模式。继续后，本机该房间的流量加密将关闭。',
          buttons: ['取消', '关闭加密并加入'], defaultId: 0, cancelId: 0, noLink: true,
        }
        const choice = mainWindow ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options)
        if (choice.response !== 1) throw new Error('已取消加入未加密房间')
      }
      const saveResult = await saveEasyTierConfigCompat(config)
      if (!saveResult.success) throw new Error(saveResult.error)
      const roomResult = await saveRoomCompat({ networkName: config.networkName, networkSecret: config.networkSecret, joinedBy: playerName })
      if (!roomResult.success) throw new Error(roomResult.error)
      if (!(await fs.pathExists(easyTierExe))) throw new Error('房间配置已保存，但 EasyTier 未安装')
      if (!(await fs.pathExists(path.join(esrDir, 'wintun.dll')))) throw new Error('房间配置已保存，但缺少 wintun.dll 驱动')
      const tomlPath = path.join(esrDir, 'easytier.toml')
      await writeEasyTierToml(tomlPath, config)
      const cmdArgs = ['--config-file', tomlPath]
      return { exe: easyTierExe, args: cmdArgs,
        elevate: process.platform === 'win32' && !(await isProcessElevated()) ? () => startProcessAsAdmin(easyTierExe, cmdArgs) : undefined }
    })
  })

  handle('easytier:delete-room', async (_, roomName: string) => {
    return await deleteRoomCompat(roomName)
  })

  handle('easytier:share-room', async (_, roomName: string) => {
    try {
      if (!roomName) return { success: false, error: '房间名称不能为空' }
      const config = await loadEasyTierConfigCompat()
      const rooms = await listRoomsCompat()
      const targetRoom = rooms.find((room) => (room.networkName || room.name) === roomName)
      if (targetRoom?.networkName) config.networkName = targetRoom.networkName
      if (targetRoom?.networkSecret) config.networkSecret = String(targetRoom.networkSecret)
      if (!config.networkName) return { success: false, error: '未加载房间配置' }
      const fullConfig: EasyTierConfig = {
        networkName: config.networkName,
        machineId: config.machineId || '',
        networkSecret: config.networkSecret || '',
        useDhcp: config.useDhcp ?? true,
        peerIp: config.peerIp || '',
        encryption: config.encryption ?? true,
        ipv6: config.ipv6 ?? true,
        latencyFirst: config.latencyFirst ?? true,
        multiThread: config.multiThread ?? true,
        winipBroadcast: config.winipBroadcast ?? true,
        autoMetric: config.autoMetric ?? true,
        kcpProxy: config.kcpProxy ?? true,
        quicProxy: config.quicProxy ?? true,
        smoltcp: config.smoltcp ?? false,
        compression: config.compression ?? false,
        tcpListen: config.tcpListen ?? false,
        publicServers: config.publicServers || [],
        customPeers: config.customPeers || [],
      }
      const code = buildShareRoomCode(fullConfig)
      return { success: true, code }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('easytier:ping-server', async (_, uri: string) => {
    try {
      const host = parseServerHost(String(uri || ''))
      if (!host) return { success: false, latency: -1 }
      const latency = await measurePingLatency(host)
      return { success: latency >= 0, latency }
    } catch {
      return { success: false, latency: -1 }
    }
  })

  handle('easytier:get-peers', async () => {
    try {
      const cliPath = path.join(esrDir, 'easytier-cli.exe')
      if (!(await fs.pathExists(cliPath))) return { success: false, peers: [], error: '未找到 easytier-cli.exe' }
      const { stdout } = await execAsync(`"${cliPath}" -o json peer list`, { timeout: 5000, windowsHide: true })
      const data = JSON.parse(stdout || '[]')
      const rawPeers = Array.isArray(data) ? data : (Array.isArray(data.peers) ? data.peers : [])
      const peers = rawPeers.map((peer: any) => ({
        hostname: String(peer.hostname || peer.name || peer.node_name || '-'),
        ip: String(peer.ipv4 || peer.ip || peer.virtual_ip || '-'),
        latency: Number(peer.latency_ms || peer.latency || peer.cost || 0),
      }))
      return { success: true, peers }
    } catch (e: any) { return { success: false, peers: [], error: e.message } }
  })

  handle('easytier:save-config', async (_, config: unknown) => {
    return await saveEasyTierConfigCompat(config)
  })

  handle('easytier:load-config', async () => {
    try {
      const config = await loadEasyTierConfigCompat()
      return { config }
    } catch { return { config: {} } }
  })

  handle('easytier:get-config-file', async (_, config: unknown) => {
    try {
      if (!validateEasyTierConfig(config)) return { success: false, error: 'EasyTier 配置格式不合法' }
      // Preview must not modify either saved configuration or the live TOML.
      return { success:true, path:path.join(esrDir,'easytier.toml'),content:buildEasyTierToml(config) }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  // ─── MOD 管理（使用 modManager 模块） ──────────────
  handle('mods:scan', async () => {
    try {
      const result = await scanModsDirectory()
      return { success: true, mods: result.packages }
    } catch (e: any) { return { success: false, error: e.message, mods: [] } }
  })

  handle('mods:save-config', async (_, payload: {
    revision?: string
    mods: Array<{
      id: string
      source: string
      enabled: boolean
      isExternal?: boolean
      comment?: string
      loadAfter?: Array<{ id: string }>
      loadBefore?: Array<{ id: string }>
      missing?: boolean
    }>
    natives: Array<{
      path: string
      enabled: boolean
      isExternal: boolean
      optional?: boolean
      initializer?: string
      initializerDelayMs?: number
      finalizer?: string
      loadEarly?: boolean
      comment?: string
      loadAfter?: Array<{ id: string }>
      loadBefore?: Array<{ id: string }>
      missing?: boolean
    }>
  }) => {
    try {
      const packages: ModPackage[] = payload.mods.map((m) => ({
        id: m.id,
        source: m.source,
        enabled: m.enabled,
        isExternal: Boolean(m.isExternal),
        comment: m.comment,
        loadAfter: m.loadAfter,
        loadBefore: m.loadBefore,
        missing: m.missing,
      }))
      const natives: ModNative[] = payload.natives.map((n) => ({
        path: n.path,
        enabled: n.enabled,
        isExternal: Boolean(n.isExternal),
        optional: n.optional,
        initializer: n.initializer,
        initializerDelayMs: n.initializerDelayMs,
        finalizer: n.finalizer,
        loadEarly: n.loadEarly,
        comment: n.comment,
        loadAfter: n.loadAfter,
        loadBefore: n.loadBefore,
        missing: n.missing,
      }))
      const success = await saveModsWithDependencies(packages, natives, payload.revision)
      return { success }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('mods:scan-natives', async () => {
    try {
      const result = await scanModsDirectory()
      return { success: true, natives: result.natives }
    } catch (e: any) { return { success: false, error: e.message, natives: [] } }
  })

  handle('mods:scan-conflicts', async () => {
    try {
      const { packages } = await scanModsDirectory()
      const entries = []
      const order = orderedMods(packages)
      // The scanner uses smaller numbers for higher priority. ME3 v0.14
      // resolves duplicate asset paths by replacing the previous mapping.
      let rank = order.length
      for (const pkg of order) {
        if (pkg.missing) continue
        const modDir = pkg.isExternal ? pkg.source : path.join(getModsDir(), pkg.source)
        entries.push({ modName: pkg.id, modPath: pkg.source, modDir, priorityRank: --rank })
      }
      const result = await scanModConflicts(entries)
      return { success: true, result }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('mods:add-external', async () => {
    try {
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] })
      if (result.canceled || !result.filePaths[0]) return { success: false }
      const addResult = await addExternalPackage(result.filePaths[0])
      return { success: addResult.success, message: addResult.message }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('mods:add-native', async () => {
    try {
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, { filters: [{ name: 'DLL', extensions: ['dll'] }], properties: ['openFile'] })
        : await dialog.showOpenDialog({ filters: [{ name: 'DLL', extensions: ['dll'] }], properties: ['openFile'] })
      if (result.canceled || !result.filePaths[0]) return { success: false }
      const addResult = await addExternalNative(result.filePaths[0])
      return { success: addResult.success, message: addResult.message }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('mods:remove-external-mod', async (_, modName: string) => {
    return await removeExternalPackage(modName)
  })

  handle('mods:remove-external-native', async (_, dllName: string) => {
    return await removeExternalNative(dllName)
  })

  handle('mods:clear-config', async () => {
    try {
      const success = await clearModsConfig()
      return { success }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('mods:preview-config', async () => {
    const { content } = await getActiveProfile()
    return { content }
  })

  const nrscSettingsPath = () => path.join(getModsDir(), 'SeamlessCoop', 'nrsc_settings.ini')
  handle('mods:load-nrsc-settings', async () => {
    try { return { success: true, ...await loadScaling(nrscSettingsPath()) } }
    catch (e) { return { success: false, error: getErrorMessage(e) } }
  })
  handle('mods:save-nrsc-settings', async (_, settings) => {
    try { await saveScaling(nrscSettingsPath(), settings); return { success: true } }
    catch (e) { return { success: false, error: getErrorMessage(e) } }
  })

  // ─── 快速启动（使用 DLL 隔离启动） ──────────────────
  handle('quick-launch:run', async (_, launchParams?: string[]) => {
    try {
      await launchLogs().start('nightreign', async () => {
      if (!(await fs.pathExists(gameConfigPath))) throw new Error('未配置游戏路径')
      const gamePath = await validateGamePath((await fs.readFile(gameConfigPath, 'utf-8')).trim().replace(/^"|"$/g, ''))
      const gameDir = path.dirname(gamePath)
      // 使用智能 ME3 路径选择（版本对比）
      const me3ExePath = await getMe3ExecutablePath()
      if (!me3ExePath) throw new Error('未找到 ME3，请先下载安装')
      const me3Cmd = me3ExePath === 'me3' ? 'me3' : `"${escapeBatPath(path.resolve(me3ExePath))}"`
      const rawParams = launchParams === undefined ? await loadLaunchParams() : checkLaunchParams(launchParams)
      // 过滤非法参数，防止命令注入
      const params = sanitizeLaunchParams(rawParams)
      const args = await launchArguments(['launch', '--exe', path.resolve(gamePath), ...params, '--game', 'nightreign', '-p', await nightreignLaunchFile()])
      await runAutoBackupIfEnabled(mainWindow)
      const cmdParts = legacyCommand(me3Cmd,args)
      const startDir = path.join(me3Dir, 'start')
      await fs.ensureDir(startDir)
      const batPath = path.join(startDir, 'current.bat')
      await fs.writeFile(batPath, `chcp 65001\nsetlocal DisableDelayedExpansion\nstart "Nmodm-ME3" ${cmdParts.join(' ')}\n`, 'utf-8')
      // 使用 DLL 隔离启动，防止破解 DLL 污染游戏进程
      return { executable: me3ExePath, args, cwd: startDir, env: createDllIsolatedEnv(gameDir) }
      })
      return { success: true }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('quick-launch:get-params', async () => {
    return { params: await loadLaunchParams() }
  })

  handle('quick-launch:save-params', async (_, params: string[]) => {
    try { await saveLaunchParams(params); return { success: true } }
    catch (e: any) { return { success: false, error: e.message } }
  })

  // ─── Nighter 难度配置 ──────────────────────────────
  handle('nighter:is-installed', async () => {
    return { installed: await isNighterInstalled() }
  })

  handle('nighter:load-config', async () => {
    const config = await loadNighterConfig()
    return { success: true, config }
  })

  handle('nighter:save-config', async (_, config: any) => {
    return await saveNighterConfig(config)
  })

  handle('nighter:reset-config', async () => {
    return await resetNighterConfig()
  })

  handle('quick-launch:scan-presets', async () => {
    try {
      const presets = await scanPresets()
      return { success: true, presets }
    } catch (e: any) { return { success: false, error: e.message, presets: [] } }
  })

  handle('quick-launch:launch-preset', async (_, presetId: string) => {
    try {
      await launchLogs().start('nightreign', async () => {
      if (!isSafePresetFilename(presetId)) throw new Error('预设 ID 不合法')
      const presets = await scanPresets()
      const preset = presets.find((p) => p.id === presetId)
      if (!preset) throw new Error('预设不存在')
      if (!preset.available) {
        throw new Error(`预设存在缺失依赖: ${preset.missingDeps.join(', ')}`)
      }
      if (!(await fs.pathExists(gameConfigPath))) throw new Error('未配置游戏路径')
      const gamePath = await validateGamePath((await fs.readFile(gameConfigPath, 'utf-8')).trim().replace(/^"|"$/g, ''))
      const gameDir = path.dirname(gamePath)
      const me3ExePath = await getMe3ExecutablePath()
      if (!me3ExePath) throw new Error('未找到 ME3')
      const me3Cmd = me3ExePath === 'me3' ? 'me3' : `"${escapeBatPath(path.resolve(me3ExePath))}"`
      const safeParams = preset.params === undefined ? await loadLaunchParams() : checkLaunchParams(preset.params)
      const profilePath = preset.filePath.toLowerCase().endsWith('.me3')
        ? path.resolve(preset.filePath)
        : await nightreignLaunchFile()
      const args = await launchArguments(['launch', '--exe', path.resolve(gamePath), ...safeParams, '--game', 'nightreign', '-p', profilePath])
      await runAutoBackupIfEnabled(mainWindow)
      const cmdParts = legacyCommand(me3Cmd,args)
      const startDir = path.join(me3Dir, 'start')
      await fs.ensureDir(startDir)
      const batPath = path.join(startDir, 'current.bat')
      await fs.writeFile(batPath, `chcp 65001\nsetlocal DisableDelayedExpansion\nstart "Nmodm-ME3" ${cmdParts.join(' ')}\n`, 'utf-8')
      return { presetName: preset.name, executable: me3ExePath, args, cwd: startDir, env: createDllIsolatedEnv(gameDir) }
      })
      return { success: true }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('quick-launch:save-preset', async (_, preset: any) => {
    try {
      return await savePreset(preset)
    } catch (e: any) { return { success: false, error: e.message } }
  })

  handle('quick-launch:delete-preset', async (_, presetId: string) => {
    try {
      return await deletePreset(presetId)
    } catch (e: any) { return { success: false, error: e.message } }
  })

  // ─── 存档备份 ──────────────────────────────────────
  handle('backup:run', async (_, { sourcePath, backupName, steamId }) => {
    return await backupSaveFile({
      sourcePath, backupDir: getBackupDir(), backupName, steamId,
      onProgress: (percent, msg) => { if (mainWindow) mainWindow.webContents.send('backup:progress', { percent, msg }) }
    })
  })

  // ─── 网络优化 ──────────────────────────────────────
  handle('network:status', async () => getOptimizationStatus())
  handle('network:optimize', async () => applyNetworkOptimizations())
  handle('network:restore', async () => restoreNetworkDefaults())

  // ─── ME3 / 工具下载 ────────────────────────────────
  handle('me3:get-status', async () => me3Manager.getMe3Status())
  handle('me3:get-latest', async () => me3Manager.getMe3Latest())
  handle('me3:download-portable', async () => { if (!mainWindow) return { success: false, error: '主窗口未就绪' }; return me3Manager.downloadMe3Portable(mainWindow) })

  handle('download:cancel', async (_, taskId: string) => cancelDownloadTask(taskId))
  handle('download:cleanup-incomplete', async () => {
    try {
      const removed = await cleanupIncompleteDownloads([me3Dir, esrDir, onlineFixDir, path.join(me3Dir, 'tools')])
      return { success: true, removed }
    } catch (e) { return { success: false, removed: [], error: getErrorMessage(e) } }
  })
  handle('me3:browse-installer', async () => {
    try {
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, { title: '选择 ME3 安装程序', filters: [{ name: 'ME3 Installer', extensions: ['exe'] }], properties: ['openFile'] })
        : await dialog.showOpenDialog({ filters: [{ name: 'ME3 Installer', extensions: ['exe'] }], properties: ['openFile'] })
      return { success: true, path: result.canceled ? null : result.filePaths[0] }
    } catch (e) { return { success: false, path: null, error: getErrorMessage(e) } }
  })
  handle('me3:install-installer', async (_, p: string) => me3Manager.installMe3Installer(p))
  handle('me3:uninstall-full', async () => me3Manager.uninstallMe3Full())
  handle('easytier-tool:get-status', async () => me3Manager.getEasyTierStatus())
  handle('easytier-tool:get-latest', async (_, p: boolean) => me3Manager.getEasyTierLatest(p))
  handle('easytier-tool:download', async (_, p: boolean) => { if (!mainWindow) return { success: false, error: '主窗口未就绪' }; return me3Manager.downloadEasyTier(mainWindow, p) })
  handle('onlinefix:get-status', async () => me3Manager.getOnlineFixStatus())
  handle('onlinefix:download', async () => { if (!mainWindow) return { success: false, error: '主窗口未就绪' }; return me3Manager.downloadOnlineFix(mainWindow) })
  handle('vcredist:fix', async () => { if (!mainWindow) return { success: false, error: '主窗口未就绪' }; return me3Manager.fixVcredist(mainWindow) })

  // ─── Misc 扩展 ─────────────────────────────────────
  handle('misc:search-record', async (_, query: string) => {
    const result = await searchPlayerRecord(query)
    return { success: result.success, player: result.player, error: result.error }
  })

  handle('misc:convert-save', async (_, filePath: string, steamId: string) => {
    return await convertSaveFile(filePath, steamId)
  })

  handle('misc:check-seamless-update', async () => {
    const result = await checkSeamlessUpdate()
    return {
      success: result.success,
      hasUpdate: result.needsUpdate || false,
      version: result.latestVersion,
      localVersion: result.localVersion,
      error: result.error,
    }
  })

  let seamlessVersionInfo: any = null
  handle('misc:download-seamless-update', async () => {
    try {
      // 如果没有 versionInfo，先检查
      if (!seamlessVersionInfo) {
        const checkResult = await checkSeamlessUpdate()
        if (!checkResult.success || !checkResult.latestInfo) {
          return { success: false, message: checkResult.error || '无法获取版本信息' }
        }
        seamlessVersionInfo = checkResult.latestInfo
      }
      const result = await downloadSeamlessUpdate(seamlessVersionInfo)
      if (result.success) seamlessVersionInfo = null
      return result
    } catch (e: any) {
      return { success: false, message: e.message }
    }
  })

  handle('misc:fix-controller', async () => {
    // 与 misc:open-gamepad-guide 合并，统一打开手柄修复指南图片
    try {
      const guidePath = path.join(onlineFixDir, '无缝手柄问题解决方案.png')
      if (!(await fs.pathExists(guidePath))) return { success: false, message: '未找到无缝手柄问题解决方案图片' }
      await shell.openPath(guidePath)
      return { success: true, message: '已打开无缝手柄问题解决方案' }
    } catch (e) { return { success: false, message: getErrorMessage(e) } }
  })

  handle('misc:list-backups', async () => {
    try {
      const backups = await listBackupsCompat(getBackupDir())
      return { success: true, backups }
    } catch (e: any) { return { success: false, error: e.message, backups: [] } }
  })

  handle('misc:restore-backup', async (_, backupName: string, targetPath: string) => {
    try {
      if (!isSafeFilename(backupName)) return { success: false, message: '备份名不合法' }
      if (!targetPath || !path.isAbsolute(targetPath)) return { success: false, message: '恢复目标路径无效' }
      const backupPath = await resolveBackupPath(getBackupDir(), backupName)
      if (!backupPath) return { success: false, message: '备份文件不存在' }
      const resolvedDir = path.resolve(path.dirname(backupPath))
      if (!isPathSafe(backupPath, resolvedDir)) return { success: false, message: '备份路径越界' }
      const result = await restoreSaveFile(backupPath, targetPath, getBackupDir())
      return result
    } catch (e: any) { return { success: false, message: e.message } }
  })

  handle('misc:delete-backup', async (_, backupName: string) => {
    if (!isSafeFilename(backupName)) return { success: false, error: '备份名不合法' }
    const backupPath = await resolveBackupPath(getBackupDir(), backupName)
    if (!backupPath) return { success: false, error: '备份文件不存在' }
    const success = await deleteBackup(path.dirname(backupPath), backupName)
    return { success }
  })

  handle('misc:browse-backup-dir', async () => {
    try {
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] })
      if (result.canceled || !result.filePaths[0]) return { success: true, path: null }
      return { success: true, path: result.filePaths[0] }
    } catch (e: any) { return { success: false, error: e.message } }
  })

  const backupConfigFile = path.join(getUserDataPath(), 'backup-config.json')
  handle('misc:load-backup-config', async () => {
    try {
      const config = await loadBackupConfigCompat(backupConfigFile)
      if (!config) return { success: true, config: getDefaultBackupConfig() }
      return { success: true, config }
    } catch (e) { return { success: false, config: getDefaultBackupConfig(), error: getErrorMessage(e) } }
  })

  handle('misc:save-backup-config', async (_, config: unknown) => {
    try {
      if (!isBackupConfig(config)) return { success: false, error: '备份配置格式不合法' }
      const normalized: BackupConfig = {
        backupPath: config.backupPath,
        autoBackupEnabled: config.autoBackupEnabled,
        keepCount: Math.max(1, Math.min(100, Math.trunc(config.keepCount))),
      }
      await saveBackupConfigCompat(backupConfigFile, normalized)
      return { success: true }
    } catch (e) { return { success: false, error: getErrorMessage(e) } }
  })

  handle('misc:open-gamepad-guide', async () => {
    try {
      const guidePath = path.join(onlineFixDir, '无缝手柄问题解决方案.png')
      if (!(await fs.pathExists(guidePath))) return { success: false, message: '未找到无缝手柄问题解决方案图片' }
      await shell.openPath(guidePath)
      return { success: true, message: '已打开无缝手柄问题解决方案' }
    } catch (e) { return { success: false, message: getErrorMessage(e), error: getErrorMessage(e) } }
  })

  handle('me3:download-installer', async () => {
    if (!mainWindow) return { success: false, error: '主窗口未就绪' }
    const result = await me3Manager.downloadMe3Installer(mainWindow)
    if (result.success && 'installerPath' in result && result.installerPath) {
      const installResult = await me3Manager.installMe3Installer(result.installerPath)
      return {
        ...result,
        success: installResult.success,
        autoInstalled: installResult.success,
        error: installResult.success ? undefined : installResult.error,
      }
    }
    return result
  })

  // ─── DLL 管理 ──────────────────────────────────────
  handle('dll:unload-steamclient', async () => {
    return await forceUnloadSteamclient()
  })

  handle('dll:restart-steam', async () => {
    return await restartSteamProcesses()
  })

  // ─── 语言 ──────────────────────────────────────────
  handle('i18n:set-language', async (_, lang: unknown) => {
    try {
      await saveLanguageConfig(lang)
      return { success: true }
    } catch (e) {
      return { success: false, error: getErrorMessage(e) }
    }
  })
  handle('i18n:get-language', async () => { return { language: loadLanguageConfig() } })
}
