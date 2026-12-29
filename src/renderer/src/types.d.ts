import type { LaunchLog } from '../../shared/launchLogs'
import type { GameId, GameRegistryData } from '../../shared/games'
export interface BackupResult {
  success: boolean
  backupPath?: string
  warning?: string
  error?: string
}

export interface NetworkResult {
  success: boolean
  log: string[]
  error?: string
}

export interface NetworkInterfaceStatus {
  name: string
  metric: number
  mtu: string
  state: string
  type: string
}

export interface NetworkOptimizationStatus {
  optimized: boolean
  ipBroadcast: boolean
  metricOptimized: boolean
  tcpAckFreq: string
  tcpNoDelay: string
  networkThrottling: string
  systemResponsiveness: string
  autoTuning: string
  congestionProvider: string
  ecn: string
  rss: string
  interfaces: NetworkInterfaceStatus[]
}

export interface ModItem {
  id: string
  name?: string
  source: string
  enabled: boolean
  isExternal?: boolean
  comment?: string
  loadAfter?: Array<{ id: string; optional?: boolean }>
  loadBefore?: Array<{ id: string; optional?: boolean }>
  missing?: boolean
}

export interface NativeItem {
  path: string
  enabled: boolean
  isExternal: boolean
  optional?: boolean
  initializer?: string
  initializerDelayMs?: number
  finalizer?: string
  loadEarly?: boolean
  comment?: string
  loadAfter?: Array<{ id: string; optional?: boolean }>
  loadBefore?: Array<{ id: string; optional?: boolean }>
  missing?: boolean
}

export interface ModsConfigPayload {
  mods: ModItem[]
  natives: NativeItem[]
}

export interface OverwrittenModInfo {
  modName: string
  modPath: string
  sizeBytes: number
}

export interface ModFileConflict {
  relativePath: string
  category: string
  winningModName: string
  winningModPath: string
  winningFileSize: number
  winningPriorityRank: number
  overwrittenMods: OverwrittenModInfo[]
}

export interface ModConflictSummary {
  modName: string
  modPath: string
  priorityRank: number
  overwritesCount: number
  overwrittenByCount: number
}

export interface ModConflictScanResult {
  hasConflicts: boolean
  totalConflicts: number
  conflicts: ModFileConflict[]
  conflictsByCategory: Record<string, ModFileConflict[]>
  conflictsByMod: Record<string, ModConflictSummary>
  winningModsCount: Record<string, number>
  overwrittenModsCount: Record<string, number>
}

export interface BackupArchive {
  name: string
  source: 'Backup' | 'CDBAK'
  modifiedMs: number | null
  bytes: number
  revision: string
}

export interface BackupConfig {
  backupPath: string
  autoBackupEnabled: boolean
  keepCount: number
}

export interface PathDiagnostics {
  hasChinese: boolean
  isDesktop: boolean
  isOneDriveDesktop: boolean
  isCloudDrive: boolean
  issues: string[]
}

export interface EasyTierConfig {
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

export interface EasyTierRoom {
  id?: string
  name?: string
  networkName?: string
  networkSecret?: string
  [key: string]: unknown
}

export interface EasyTierPeer {
  hostname: string
  ip: string
  latency: number
  [key: string]: unknown
}

export type { LegacyPreset as LaunchPreset } from '../../shared/legacyPresets'
import type { LegacyPreset as LaunchPreset, SaveLegacyPreset } from '../../shared/legacyPresets'

export interface NighterConfig {
  forceUnlockDeepNight: boolean
  bypassOnlineCheck: boolean
  forceDeepNight: { enable: boolean; level: number }
  superNightLordList: number[]
}

export interface DownloadProgress {
  taskId: string
  filename: string
  downloaded: number
  total: number
  percent: number
  speed: string
  status: 'downloading' | 'completed' | 'error'
  error?: string
}

export interface Me3Status {
  portableInstalled: boolean
  portableVersion: string | null
  fullInstalled: boolean
  fullVersion: string | null
}

export interface ToolLatestInfo {
  tagName: string
  version?: string
  name?: string
  publishedAt?: string
  prerelease: boolean
  hasPortable?: boolean
  hasInstaller?: boolean
}

export interface ElectronAPI {
  getLaunchLog(id: GameId, cursor?: import('../../shared/launchLogs').LaunchLogCursor): Promise<{ success: boolean; data?: LaunchLog | null; error?: string }>
  openLaunchLog(id: GameId, folder: boolean): Promise<{ success: boolean; error?: string }>
  onInventoryChange?:(callback:(token:string,deep:boolean)=>void)=>()=>void
  invokeGame(id: GameId, channel: string, args: unknown[]): Promise<any>
  getGames(): Promise<{ success: boolean; data?: GameRegistryData; error?: string }>
  selectGame(id: GameId): Promise<{ success: boolean; data?: GameRegistryData; error?: string }>
  saveGameInstallation(id: GameId, path: string | null): Promise<{ success: boolean; data?: GameRegistryData; error?: string }>
  browseGameInstallation(id: GameId): Promise<string | null>
  minimize: () => void
  maximize: () => void
  close: () => void
  guardClose?: (value:boolean) => void
  onVerifyClose?: (cb:()=>void) => ()=>void

  getGamePath: () => Promise<string | null>
  setGamePath: (path: string) => Promise<{ success: boolean; error?: string }>
  browseGamePath: () => Promise<string | null>
  browseSaveFile: () => Promise<{ success: boolean; path: string | null; error?: string }>
  openExternalUrl: (url: string) => Promise<{ success: boolean; error?: string }>

  getRunningProcesses: () => Promise<
    { success: true; processes: string[] } | { success: false; error?: string }
  >
  cleanupProcesses: (gameId?: string, runId?: string) => Promise<{
    success: boolean; message: string; log?: string; error?: string; cancelled?: boolean
  }>

  eslDeploy: () => Promise<{ success: boolean; error?: string }>
  eslGetStatus: () => Promise<{ deployed: boolean; progress: number }>
  eslReadConfig: () => Promise<{ name: string; steamId: string }>
  eslWriteConfig: (payload: { name: string; steamId: string }) =>
    Promise<{ success: boolean; error?: string }>
  eslLaunchLoader: () => Promise<{ success: boolean; error?: string }>
  eslExitLan: () => Promise<{ success: boolean; message: string; error?: string }>
  eslCheckDll: () => Promise<{ success: boolean; injected: boolean; deployed?: boolean; lanModeActive?: boolean; message: string; error?: string }>
  eslLocateSave: () => Promise<{ success: boolean; steamId?: string; error?: string }>

  startEasyTier: (params: {
    roomName: string
    nodeIp: string
    networkSecret: string
  }) => Promise<{
    success: boolean; message: string; error?: string
  }>
  stopEasyTier: () => Promise<{
    success: boolean; message: string; error?: string
  }>
  getEasyTierStatus: () => Promise<{ success?: boolean; running: boolean | null; error?: string }>
  onEasyTierLog: (cb: (log: string) => void) => () => void
  onEasyTierStatusChanged: (cb: (running: boolean) => void) => () => void

  getEasyTierInstallStatus: () => Promise<{ installed: boolean; version: string | null }>
  easytierListRooms: () => Promise<{ success: boolean; rooms: EasyTierRoom[]; error?: string }>
  easytierJoinRoom: (roomCode: string, playerName: string, allowStart?: boolean) => Promise<{
    success: boolean; error?: string; message?: string; running?: boolean; saved?: boolean
  }>
  easytierDeleteRoom: (roomName: string) => Promise<{ success: boolean; error?: string }>
  easytierShareRoom: (roomName: string) => Promise<{ success: boolean; code?: string; error?: string }>
  easytierPingServer: (uri: string) => Promise<{ success: boolean; latency: number }>
  easytierGetPeers: () => Promise<{ success: boolean; peers: EasyTierPeer[]; error?: string }>
  saveEasyTierConfig: (config: EasyTierConfig) => Promise<{ success: boolean; error?: string }>
  loadEasyTierConfig: () => Promise<{
    config: Partial<EasyTierConfig>
    error?: string
  }>
  getEasyTierConfigFile: (config: EasyTierConfig) => Promise<{ success: boolean; path?: string; content?: string; error?: string }>

  scanMods: () => Promise<{ success: boolean; mods: ModItem[]; error?: string }>
  saveModsConfig: (payload: ModsConfigPayload) =>
    Promise<{ success: boolean; error?: string }>
  scanNatives: () => Promise<{ success: boolean; natives: NativeItem[]; error?: string }>
  scanModConflicts: () => Promise<{ success: boolean; result?: ModConflictScanResult; error?: string }>
  addExternalMod: () => Promise<{ success: boolean; message?:string; error?: string }>
  addExternalNative: () => Promise<{ success: boolean; message?:string; error?: string }>
  removeExternalMod: (modName: string) => Promise<{ success: boolean; message?: string; error?: string }>
  removeExternalNative: (dllName: string) => Promise<{ success: boolean; message?: string; error?: string }>
  clearModsConfig: () => Promise<{ success: boolean; error?: string }>
  getModsConfigPreview: () => Promise<{ content: string }>
  loadNrscSettings: () => Promise<{ success: boolean; version?:string; settings?: { healthScaling: number; damageScaling: number; postureScaling: number }; error?: string }>
  saveNrscSettings: (settings: { version?: string; healthScaling: number; damageScaling: number; postureScaling: number }) => Promise<{ success: boolean; error?: string }>

  quickLaunch: (launchParams?: string[]) => Promise<{
    success: boolean; message?: string; error?: string
  }>
  getLaunchParams: () => Promise<{ params: string[]; version?: string; legacyOptions?: boolean }>
  saveLaunchParams: (params: string[], version?: string) => Promise<{ success: boolean; version?: string; error?: string }>
  scanPresets: () => Promise<{ success: boolean; presets: LaunchPreset[]; errors?: string[]; error?: string }>
  launchPreset: (presetId: string, revision?: string) => Promise<{ success: boolean; message?: string; error?: string }>
  savePreset: (preset: SaveLegacyPreset) => Promise<{ success: boolean; id?:string; error?: string }>
  deletePreset: (presetId: string, revision?: string) => Promise<{ success: boolean; error?: string }>

  nighterIsInstalled: () => Promise<{ installed: boolean; error?: string }>
  nighterLoadConfig: () => Promise<{
    success: boolean
    config: NighterConfig
    version?: string
    profileName?: string
    error?: string
  }>
  nighterSaveConfig: (config: Omit<NighterConfig, 'superNightLordList'> & { superNightLordList?: number[] }, version?: string) => Promise<{ success: boolean; error?: string }>
  nighterResetConfig: (version?: string) => Promise<{ success: boolean; error?: string }>

  runBackup: (opts: {
    sourcePath: string
    backupName?: string
    steamId?: string
  }) => Promise<BackupResult>
  onBackupProgress: (
    cb: (data: { percent: number; msg: string }) => void
  ) => () => void

  getNetworkStatus: () => Promise<NetworkResult & { status?: NetworkOptimizationStatus }>
  optimizeNetwork: () => Promise<NetworkResult>
  restoreNetwork: () => Promise<NetworkResult>
  getAppVersion: () => Promise<string>

  getGameInfo: () => Promise<{
    gameVersion: string | null
    steamApi64Size: number | null
    onlineFixStatus: boolean
    onlineFixMissing?: string[]
    gamePathValid: boolean
    pathDiagnostics?: PathDiagnostics
  }>
  getSoftwarePaths: () => Promise<{
    me3Path: string | null
    easyTierPath: string | null
    onlineFixPath: string | null
    eslPath: string | null
  }>
  applyCrack: () => Promise<{ success: boolean; message: string; error?: string }>
  removeCrack: () => Promise<{ success: boolean; message: string; error?: string }>
  restoreSteamApiDll: () => Promise<{ success: boolean; message: string; error?: string }>
  repairOnlineFixFiles: () => Promise<{ success: boolean; message: string; error?: string }>
  getCrackStatus: () => Promise<{ applied: boolean; files: string[]; missing?: string[] }>
  checkSystemStatus: () => Promise<{
    vcredist: boolean
    directx: boolean
    dotnet: boolean
    details: string[]
  }>
  fixSystem: (component: string) => Promise<{ success: boolean; message: string; error?: string }>

  getMe3Status: () => Promise<Me3Status>
  getMe3Latest: () => Promise<ToolLatestInfo>
  downloadMe3Portable: () => Promise<{ success: boolean; error?: string }>
  downloadMe3Installer: () => Promise<{ success: boolean; installerPath?: string; error?: string }>
  cancelDownload: (taskId: string) => Promise<{ success: boolean; error?: string }>
  browseMe3Installer: () => Promise<{ success: boolean; path: string | null; error?: string }>
  cleanupIncompleteDownloads: () => Promise<{ success: boolean; removed: string[]; error?: string }>
  installMe3Installer: (installerPath: string) => Promise<{ success: boolean; error?: string }>
  runMe3Installer?: (installerPath: string) => Promise<{ success: boolean; submitted?: boolean; cancelled?: boolean; error?: string }>
  cancelMe3Installer?: (installerPath: string) => Promise<{ success: boolean; error?: string }>
  uninstallMe3Full: () => Promise<{ success: boolean; error?: string }>
  getEasyTierToolStatus: () => Promise<{ installed: boolean; version: string | null; isPrerelease: boolean }>
  getEasyTierLatest: (includePrerelease: boolean) => Promise<ToolLatestInfo>
  downloadEasyTierTool: (includePrerelease: boolean) => Promise<{ success: boolean; error?: string }>
  getOnlineFixStatus: () => Promise<{ available: boolean; missing: string[]; source?: 'local' | 'bundled' | null; eslAvailable?: boolean; bundledVersion?: string | null }>
  downloadOnlineFix: () => Promise<{ success: boolean; error?: string }>
  fixVcredist: () => Promise<{ success: boolean; code?: number; error?: string }>
  onDownloadProgress: (cb: (data: DownloadProgress) => void) => () => void

  searchRecord: (query: string) => Promise<{
    success: boolean
    player?: {
      steamID: string
      username: string
      totalGames: number
      totalWins: number
      timePlayed: number
    }
    error?: string
  }>
  convertSave: (filePath: string, steamId: string) => Promise<{ success: boolean; message: string; error?: string }>
  checkSeamlessUpdate: () => Promise<{ success: boolean; hasUpdate: boolean; version?: string; localVersion?:string; approval?: string; modsPath?: string; error?: string }>
  downloadSeamlessUpdate: (approval?: string) => Promise<{ success: boolean; message: string; error?: string }>
  fixController: () => Promise<{ success: boolean; message: string; error?: string }>
  listBackups: () => Promise<{ success: boolean; backups: string[]; entries?: BackupArchive[]; error?: string }>
  reviewBackup?: (backupName: string, revision: string, targetPath: string | null) => Promise<string>
  restoreBackup: (backupName: string, targetPath: string, review?: string) => Promise<{ success: boolean; message: string; error?: string }>
  deleteBackup: (backupName: string, review?: string) => Promise<{ success: boolean; error?: string }>
  browseBackupDir: () => Promise<{ success: boolean; path: string | null; error?: string }>
  loadBackupConfig: () => Promise<{
    success: boolean; config: BackupConfig; version?: string; warning?: string; repairVersion?: string; error?: string
  }>
  saveBackupConfig: (config: BackupConfig, version?: string) => Promise<{ success: boolean; version?: string; error?: string }>
  repairBackupConfig?: (version: string) => Promise<{
    success: boolean; config?: BackupConfig; version?: string; recoveryPath?: string; error?: string
  }>
  openGamepadFixGuide: () => Promise<{ success: boolean; message: string; error?: string }>

  setLanguage: (lang: string) => Promise<{ success: boolean; error?: string }>
  getLanguage: () => Promise<{ language: string }>

  pathForDrop: (file: File) => string
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
