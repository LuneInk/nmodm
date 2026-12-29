/** Typed API shared by the Tauri WebView and the legacy compatibility build.
 * This is the only place that maps renderer methods to desktop operations. */
export interface Transport {
  invoke: (channel: string, ...args: unknown[]) => Promise<any>
  send: (channel: string, ...args: unknown[]) => void
  on: (channel: string, callback: (...args: any[]) => void) => void
  off: (channel: string, callback: (...args: any[]) => void) => void
}
type DesktopEvent = unknown

interface EasyTierConfig {
  networkName: string
  machineId: string
  networkSecret: string
  useDhcp: boolean
  peerIp: string
  encryption: boolean
  ipv6: boolean
  latencyFirst: boolean
  multiThread: boolean
  winipBroadcast: boolean
  autoMetric: boolean
  kcpProxy: boolean
  quicProxy: boolean
  smoltcp: boolean
  compression: boolean
  tcpListen: boolean
  publicServers: string[]
  customPeers?: string[]
}

import type { SaveLegacyPreset } from './legacyPresets'

interface NighterConfigPayload {
  forceUnlockDeepNight: boolean
  bypassOnlineCheck: boolean
  forceDeepNight: { enable: boolean; level: number }
  superNightLordList?: number[]
}

interface ModItemPayload {
  id: string
  source: string
  enabled: boolean
  isExternal?: boolean
  comment?: string
  loadAfter?: Array<{ id: string }>
  loadBefore?: Array<{ id: string }>
  missing?: boolean
}

interface NativeItemPayload {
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
}

interface ModsConfigPayload {
  mods: ModItemPayload[]
  natives: NativeItemPayload[]
}

interface BackupRunPayload {
  sourcePath: string
  backupName?: string
  steamId?: string
}

interface BackupConfigPayload {
  backupPath: string
  autoBackupEnabled: boolean
  keepCount: number
}

interface BackupProgressPayload {
  percent: number
  msg: string
}

interface DownloadProgressPayload {
  taskId: string
  filename: string
  downloaded: number
  total: number
  percent: number
  speed: string
  status: 'downloading' | 'completed' | 'error'
  error?: string
}

export function createDesktopBridge(ipcRenderer: Transport, getFilePath: (file: File) => string) {
  return {
    minimize: () => ipcRenderer.send('window-minimize'),
    maximize: () => ipcRenderer.send('window-maximize'),
    close: () => ipcRenderer.send('window-close'),
    guardClose: (guard: boolean) => ipcRenderer.send('window:guard', guard),
    onVerifyClose: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on('window:verify-close', handler)
      return () => {
        ipcRenderer.off('window:verify-close', handler)
      }
    },

    onInventoryChange: (callback: (token: string, deep: boolean) => void) => {
      const listener = (_event: unknown, token: string, deep: boolean) => callback(token, deep)
      ipcRenderer.on('inventory:change', listener)
      return () => ipcRenderer.off('inventory:change', listener)
    },
    invokeGame: (id: string, channel: string, args: unknown[]) => ipcRenderer.invoke('games:invoke', id, channel, args),
    getLaunchLog: (id: string, cursor?: import('./launchLogs').LaunchLogCursor) =>
      ipcRenderer.invoke('launch:log', id, cursor),
    openLaunchLog: (id: string, folder: boolean) => ipcRenderer.invoke('launch:open-log', id, folder),
    getGames: () => ipcRenderer.invoke('games:get'),
    selectGame: (id: string) => ipcRenderer.invoke('games:select', id),
    saveGameInstallation: (id: string, path: string | null) => ipcRenderer.invoke('games:save-path', id, path),
    browseGameInstallation: (id: string) => ipcRenderer.invoke('games:browse', id),
    getGamePath: () => ipcRenderer.invoke('config:get-game-path'),
    setGamePath: (path: string) => ipcRenderer.invoke('config:set-game-path', path),
    browseGamePath: () => ipcRenderer.invoke('config:browse-game-path'),
    browseSaveFile: () => ipcRenderer.invoke('config:browse-save-file'),
    openExternalUrl: (url: string) => ipcRenderer.invoke('shell:open-external', url),

    getRunningProcesses: () => ipcRenderer.invoke('system:get-running-processes'),
    cleanupProcesses: (gameId?: string, runId?: string) =>
      ipcRenderer.invoke('system:cleanup-processes', ...(gameId === undefined && runId === undefined ? [] : [gameId, runId])),

    eslDeploy: () => ipcRenderer.invoke('esl:deploy'),
    eslGetStatus: () => ipcRenderer.invoke('esl:get-status'),
    eslReadConfig: () => ipcRenderer.invoke('esl:read-config'),
    eslWriteConfig: (payload: { name: string; steamId: string }) => ipcRenderer.invoke('esl:write-config', payload),
    eslLaunchLoader: () => ipcRenderer.invoke('esl:launch-loader'),
    eslExitLan: () => ipcRenderer.invoke('esl:exit-lan'),
    eslCheckDll: () => ipcRenderer.invoke('esl:check-dll'),
    eslLocateSave: () => ipcRenderer.invoke('esl:locate-save'),

    startEasyTier: (params: { roomName: string; nodeIp: string; networkSecret: string }) =>
      ipcRenderer.invoke('easytier:start', params),
    stopEasyTier: () => ipcRenderer.invoke('easytier:stop'),
    getEasyTierStatus: () => ipcRenderer.invoke('easytier:get-status'),
    onEasyTierLog: (cb: (log: string) => void) => {
      const handler = (_: DesktopEvent, log: string) => cb(log)
      ipcRenderer.on('easytier:log', handler)
      return () => ipcRenderer.off('easytier:log', handler)
    },
    onEasyTierStatusChanged: (cb: (running: boolean) => void) => {
      const handler = (_: DesktopEvent, running: boolean) => cb(running)
      ipcRenderer.on('easytier:status-changed', handler)
      return () => ipcRenderer.off('easytier:status-changed', handler)
    },

    getEasyTierInstallStatus: () => ipcRenderer.invoke('easytier:install-status'),
    easytierListRooms: () => ipcRenderer.invoke('easytier:list-rooms'),
    easytierDeleteRoom: (roomName: string) => ipcRenderer.invoke('easytier:delete-room', roomName),
    easytierShareRoom: (roomName: string) => ipcRenderer.invoke('easytier:share-room', roomName),
    easytierJoinRoom: (roomCode: string, playerName: string, allowStart?: boolean) =>
      allowStart === undefined
        ? ipcRenderer.invoke('easytier:join-room', roomCode, playerName)
        : ipcRenderer.invoke('easytier:join-room', roomCode, playerName, allowStart),
    easytierPingServer: (uri: string) => ipcRenderer.invoke('easytier:ping-server', uri),
    easytierGetPeers: () => ipcRenderer.invoke('easytier:get-peers'),
    saveEasyTierConfig: (config: EasyTierConfig) => ipcRenderer.invoke('easytier:save-config', config),
    loadEasyTierConfig: () => ipcRenderer.invoke('easytier:load-config'),
    getEasyTierConfigFile: (config: EasyTierConfig) => ipcRenderer.invoke('easytier:get-config-file', config),

    scanMods: () => ipcRenderer.invoke('mods:scan'),
    saveModsConfig: (payload: ModsConfigPayload) => ipcRenderer.invoke('mods:save-config', payload),
    scanNatives: () => ipcRenderer.invoke('mods:scan-natives'),
    scanModConflicts: () => ipcRenderer.invoke('mods:scan-conflicts'),
    addExternalMod: () => ipcRenderer.invoke('mods:add-external'),
    addExternalNative: () => ipcRenderer.invoke('mods:add-native'),
    removeExternalMod: (modName: string) => ipcRenderer.invoke('mods:remove-external-mod', modName),
    removeExternalNative: (dllName: string) => ipcRenderer.invoke('mods:remove-external-native', dllName),
    clearModsConfig: () => ipcRenderer.invoke('mods:clear-config'),
    getModsConfigPreview: () => ipcRenderer.invoke('mods:preview-config'),
    loadNrscSettings: () => ipcRenderer.invoke('mods:load-nrsc-settings'),
    saveNrscSettings: (settings: {
      version?: string
      healthScaling: number
      damageScaling: number
      postureScaling: number
    }) => ipcRenderer.invoke('mods:save-nrsc-settings', settings),

    quickLaunch: (launchParams?: string[]) => ipcRenderer.invoke('quick-launch:run', launchParams),
    getLaunchParams: () => ipcRenderer.invoke('quick-launch:get-params'),
    saveLaunchParams: (params: string[], version?: string) =>
      ipcRenderer.invoke('quick-launch:save-params', params, ...(version === undefined ? [] : [version])),
    scanPresets: () => ipcRenderer.invoke('quick-launch:scan-presets'),
    launchPreset: (presetId: string, revision?: string) =>
      ipcRenderer.invoke('quick-launch:launch-preset', presetId, revision),
    savePreset: (preset: SaveLegacyPreset) => ipcRenderer.invoke('quick-launch:save-preset', preset),
    deletePreset: (presetId: string, revision?: string) =>
      ipcRenderer.invoke('quick-launch:delete-preset', presetId, revision),

    nighterIsInstalled: () => ipcRenderer.invoke('nighter:is-installed'),
    nighterLoadConfig: () => ipcRenderer.invoke('nighter:load-config'),
    nighterSaveConfig: (config: NighterConfigPayload, version?: string) =>
      ipcRenderer.invoke('nighter:save-config', config, ...(version === undefined ? [] : [version])),
    nighterResetConfig: (version?: string) =>
      ipcRenderer.invoke('nighter:reset-config', ...(version === undefined ? [] : [version])),

    runBackup: (opts: BackupRunPayload) => ipcRenderer.invoke('backup:run', opts),
    onBackupProgress: (cb: (data: BackupProgressPayload) => void) => {
      const handler = (_: DesktopEvent, data: BackupProgressPayload) => cb(data)
      ipcRenderer.on('backup:progress', handler)
      return () => ipcRenderer.off('backup:progress', handler)
    },

    getNetworkStatus: () => ipcRenderer.invoke('network:status'),
    optimizeNetwork: () => ipcRenderer.invoke('network:optimize'),
    restoreNetwork: () => ipcRenderer.invoke('network:restore'),
    getAppVersion: () => ipcRenderer.invoke('app:version'),

    getGameInfo: () => ipcRenderer.invoke('config:get-game-info'),
    getSoftwarePaths: () => ipcRenderer.invoke('config:get-software-paths'),
    applyCrack: () => ipcRenderer.invoke('config:apply-crack'),
    removeCrack: () => ipcRenderer.invoke('config:remove-crack'),
    restoreSteamApiDll: () => ipcRenderer.invoke('config:restore-steam-api'),
    repairOnlineFixFiles: () => ipcRenderer.invoke('config:repair-onlinefix'),
    getCrackStatus: () => ipcRenderer.invoke('config:get-crack-status'),
    checkSystemStatus: () => ipcRenderer.invoke('config:check-system'),
    fixSystem: (component: string) => ipcRenderer.invoke('config:fix-system', component),

    getMe3Status: () => ipcRenderer.invoke('me3:get-status'),
    getMe3Latest: () => ipcRenderer.invoke('me3:get-latest'),
    downloadMe3Portable: () => ipcRenderer.invoke('me3:download-portable'),
    downloadMe3Installer: () => ipcRenderer.invoke('me3:download-installer'),
    cancelDownload: (taskId: string) => ipcRenderer.invoke('download:cancel', taskId),
    browseMe3Installer: () => ipcRenderer.invoke('me3:browse-installer'),
    cleanupIncompleteDownloads: () => ipcRenderer.invoke('download:cleanup-incomplete'),
    installMe3Installer: (installerPath: string) => ipcRenderer.invoke('me3:install-installer', installerPath),
    runMe3Installer: (installerPath: string) => ipcRenderer.invoke('me3:run-installer', installerPath),
    cancelMe3Installer: (installerPath: string) => ipcRenderer.invoke('me3:cancel-installer', installerPath),
    uninstallMe3Full: () => ipcRenderer.invoke('me3:uninstall-full'),
    getEasyTierToolStatus: () => ipcRenderer.invoke('easytier-tool:get-status'),
    getEasyTierLatest: (includePrerelease: boolean) =>
      ipcRenderer.invoke('easytier-tool:get-latest', includePrerelease),
    downloadEasyTierTool: (includePrerelease: boolean) =>
      ipcRenderer.invoke('easytier-tool:download', includePrerelease),
    getOnlineFixStatus: () => ipcRenderer.invoke('onlinefix:get-status'),
    downloadOnlineFix: () => ipcRenderer.invoke('onlinefix:download'),
    fixVcredist: () => ipcRenderer.invoke('vcredist:fix'),
    onDownloadProgress: (cb: (data: DownloadProgressPayload) => void) => {
      const handler = (_: DesktopEvent, data: DownloadProgressPayload) => cb(data)
      ipcRenderer.on('download:progress', handler)
      return () => ipcRenderer.off('download:progress', handler)
    },

    searchRecord: (query: string) => ipcRenderer.invoke('misc:search-record', query),
    convertSave: (filePath: string, steamId: string) => ipcRenderer.invoke('misc:convert-save', filePath, steamId),
    checkSeamlessUpdate: () => ipcRenderer.invoke('misc:check-seamless-update'),
    downloadSeamlessUpdate: (approval?: string) =>
      ipcRenderer.invoke('misc:download-seamless-update', ...(approval === undefined ? [] : [approval])),
    fixController: () => ipcRenderer.invoke('misc:fix-controller'),
    listBackups: () => ipcRenderer.invoke('misc:list-backups'),
    restoreBackup: (backupName: string, targetPath: string, review?: string) =>
      ipcRenderer.invoke('misc:restore-backup', backupName, targetPath, ...(review ? [review] : [])),
    deleteBackup: (backupName: string, review?: string) =>
      ipcRenderer.invoke('misc:delete-backup', backupName, ...(review ? [review] : [])),
    browseBackupDir: () => ipcRenderer.invoke('misc:browse-backup-dir'),
    loadBackupConfig: () => ipcRenderer.invoke('misc:load-backup-config'),
    saveBackupConfig: (config: BackupConfigPayload, version?: string) =>
      ipcRenderer.invoke('misc:save-backup-config', config, ...(version === undefined ? [] : [version])),
    repairBackupConfig: (version: string) => ipcRenderer.invoke('misc:repair-backup-config', version),
    openGamepadFixGuide: () => ipcRenderer.invoke('misc:open-gamepad-guide'),

    setLanguage: (lang: string) => ipcRenderer.invoke('i18n:set-language', lang),
    getLanguage: () => ipcRenderer.invoke('i18n:get-language'),

    pathForDrop: getFilePath,
  }
}
