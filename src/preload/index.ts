import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createDesktopBridge } from '../shared/desktopBridge'

// Kept only for the separate legacy build and the cross-runtime test suite.
contextBridge.exposeInMainWorld(
  'electronAPI',
  createDesktopBridge(ipcRenderer, (file) => webUtils.getPathForFile(file)),
)
