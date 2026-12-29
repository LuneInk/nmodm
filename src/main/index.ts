import { DEVELOPMENT_ORIGIN, isAllowedNavigation, externalWebUrl } from './utils/navigationPolicy'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import * as path from 'path'
import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { registerIpcHandlers, stopEasyTierProcess, isEasyTierRunning, blockEasyTierStarts } from './ipcHandlers'
import { createShutdownController } from './utils/shutdownController'
import { getLanModeStatus } from './utils/lanModeDetector'
import { stopEslSession, isEslSessionRunning, blockEslStarts } from './utils/eslLauncher'
import { getUserDataPath } from './utils/paths'
import { startSteamIfRequested } from './utils/managerSettings'
import { configureElectronUserDataPath, ensureRuntimeDirectories } from './utils/runtimeRoot'

const runtimeRoot = getUserDataPath()
configureElectronUserDataPath(app, runtimeRoot)

let mainWindow: BrowserWindow | null = null
let guarded = false
ipcMain.on('window:guard', (event, value:unknown)=>{
  if (event.sender === mainWindow?.webContents) guarded = value===true
})
function requestClose(event:{preventDefault:()=>void}) {
  if (guarded && mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed()) {
    event.preventDefault()
    mainWindow.webContents.send('window:verify-close')
    return
  }
  void shutdown?.requestClose(event)
}
let ipcRegistered = false
let shutdown: ReturnType<typeof createShutdownController> | null = null

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1040,
    minHeight: 640,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    backgroundColor: '#252a34',
  })

  // 只在首次创建窗口时注册 IPC handler，防止重复注册崩溃
  if (!ipcRegistered) {
    // The renderer has approved this attempt. Leave its guard armed if the
    // subsequent network shutdown prompt is cancelled, or stopping fails.
    registerIpcHandlers(mainWindow, () => { void shutdown?.requestClose({ preventDefault() {} }) })
    ipcRegistered = true
  }

  shutdown = createShutdownController({
    blockStarts: () => { const easy = blockEasyTierStarts(); const esl = blockEslStarts(); return () => { easy(); esl() } },
    running: isEasyTierRunning,
    lan: async () => isEslSessionRunning() || (await getLanModeStatus()).isLanMode,
    confirm: async message => {
      const { response } = await dialog.showMessageBox(mainWindow!, {
        type: 'warning', title: '确认关闭', message,
        buttons: ['取消', '关闭'], defaultId: 0, cancelId: 0,
      })
      return response === 1
    },
    stop: async () => { const easy = await stopEasyTierProcess(); return easy.success ? stopEslSession() : easy },
    report: message => dialog.showErrorBox('无法安全退出', message),
    destroy: () => mainWindow?.destroy(),
    quit: () => app.quit(),
  })
  mainWindow.on('close', requestClose)
  mainWindow.webContents.on('did-start-loading',()=>{ guarded=false })

  const development = !app.isPackaged && process.env.NODE_ENV === 'development'
  const rendererFile = path.join(__dirname, '../../dist/index.html')
  if (development) {
    mainWindow.loadURL(DEVELOPMENT_ORIGIN)
  } else {
    mainWindow.loadFile(rendererFile)
  }

  // 安全：防止导航到外部 URL
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url, development, rendererFile)) {
      event.preventDefault()
    }
  })

  // 安全：新窗口用外部浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try { void shell.openExternal(externalWebUrl(url)).catch(() => {}) } catch {}
    return { action: 'deny' }
  })
}

// A second portable process would have its own queue but write the same profiles
// and backups. userData already identifies the portable directory at this point.
if (app.isPackaged && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
  void app.whenReady().then(startApplication)
}

async function startApplication() {
  try {
    // Keep a write handle for the lifetime of this process. The native host
    // opens the exact same lock with FILE_SHARE_READ on Windows.
    if (process.platform === 'win32') {
      const state = path.join(runtimeRoot, '.nmodm')
      mkdirSync(state, {recursive:true})
      const file = path.join(state, 'instance.lock')
      if (lstatSync(state).isSymbolicLink() || lstatSync(file, {throwIfNoEntry:false})?.isSymbolicLink()) throw Error('Unsafe data directory')
      const fd = openSync(file, 'a+')
      app.once('quit', () => closeSync(fd))
    }
    await ensureRuntimeDirectories(runtimeRoot)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox(
      'Nmodm 无法启动',
      `无法独占便携程序目录。请关闭同目录中的 Nmodm 并确认目录可写。\n\nClose any other copy in this folder and confirm write access.\n\n${message}`,
    )
    app.quit()
    return
  }

  createWindow()
  void startSteamIfRequested('app').catch(() => console.warn('Could not open Steam at startup'))

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 清理：退出时移除所有 IPC handler，防止下次启动重复注册
app.on('before-quit', event => {
  if (shutdown && !shutdown.approved) {
    requestClose(event)
    return
  }

  const channels = [
    'window-minimize', 'window-maximize', 'window-close',
    'app:version', 'network:status', 'mods:scan-conflicts',
    'mods:remove-external-mod', 'mods:remove-external-native',
    'easytier:delete-room', 'easytier:share-room', 'easytier:ping-server', 'easytier:get-config-file',
    'launch:log', 'launch:open-log', 'games:get', 'games:select', 'games:save-path', 'games:browse', 'games:invoke',
    'config:get-game-path', 'config:set-game-path', 'config:browse-game-path', 'config:browse-save-file',
    'config:get-game-info', 'config:get-software-paths',
    'config:apply-crack', 'config:remove-crack', 'config:restore-steam-api', 'config:repair-onlinefix',
    'config:get-crack-status', 'config:ensure-onlinefix',
    'config:check-system', 'config:fix-system',
    'system:cleanup-processes', 'system:get-running-processes',
    'esl:deploy', 'esl:get-status', 'esl:read-config', 'esl:write-config',
    'esl:launch-loader', 'esl:exit-lan', 'esl:check-dll', 'esl:locate-save',
    'easytier:start', 'easytier:stop', 'easytier:get-status',
    'easytier:install-status', 'easytier:list-rooms', 'easytier:join-room',
    'easytier:get-peers', 'easytier:save-config', 'easytier:load-config',
    'mods:scan', 'mods:save-config', 'mods:scan-natives',
    'mods:add-external', 'mods:add-native', 'mods:clear-config', 'mods:preview-config',
    'mods:load-nrsc-settings', 'mods:save-nrsc-settings',
    'quick-launch:run', 'quick-launch:get-params', 'quick-launch:save-params',
    'quick-launch:scan-presets', 'quick-launch:launch-preset',
    'quick-launch:save-preset', 'quick-launch:delete-preset',
    'nighter:is-installed', 'nighter:load-config', 'nighter:save-config', 'nighter:reset-config',
    'backup:run', 'network:optimize', 'network:restore',
    'me3:get-status', 'me3:get-latest', 'me3:download-portable', 'me3:download-installer',
    'download:cancel', 'download:cleanup-incomplete', 'me3:browse-installer',
    'me3:install-installer', 'me3:uninstall-full',
    'easytier-tool:get-status', 'easytier-tool:get-latest', 'easytier-tool:download',
    'onlinefix:get-status', 'onlinefix:download', 'vcredist:fix',
    'misc:search-record', 'misc:convert-save', 'misc:check-seamless-update',
    'misc:download-seamless-update', 'misc:fix-controller',
    'misc:list-backups', 'misc:restore-backup', 'misc:delete-backup', 'misc:browse-backup-dir',
    'misc:load-backup-config', 'misc:save-backup-config', 'misc:open-gamepad-guide',
    'shell:open-external',
    'dll:unload-steamclient', 'dll:restart-steam',
    'i18n:set-language', 'i18n:get-language',
  ]
  for (const ch of channels) {
    ipcMain.removeAllListeners(ch)
    ipcMain.removeHandler(ch)
  }
})
