import { invoke as callHost } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { createDesktopBridge, type Transport } from '../../shared/desktopBridge'
import { nativeResponse } from './nativeResponses'
import { createDesktopReload, type ReloadNavigation } from './desktopReload'
import type { ElectronAPI } from './types'
import type { DiagnosticReport } from '../../shared/diagnostics'

export const nativeDesktop = '__TAURI_INTERNALS__' in window

let guarded = false
const blockedReload = () => window.dispatchEvent(new Event('nmodm-reload-blocked'))
const refresh = createDesktopReload(
  () => guarded || !!document.querySelector('[role="dialog"],[role="alertdialog"]'),
  () => window.location.reload(),
  blockedReload,
)
function invoke<T>(command: string, args: Record<string, unknown>) {
  return refresh.track(command, args, () => callHost<T>(command, args))
}

interface Shortcut {
  gameId: string
  name: string
  profileName: string
  token: string
  report: DiagnosticReport
}
async function request<T>(channel: string, ...args: unknown[]) {
  const result = await invoke<{ success: boolean; data: T; error?: string }>('desktop', { channel, args })
  if (!result.success) throw Error(result.error)
  return result.data
}
export const reviewShortcut = () => request<Shortcut | null>('app:shortcut-review')
export const launchShortcut = (token: string) => request<{ warning?: string }>('app:shortcut-launch', token)
export const cancelShortcut = (token: string) => request('app:shortcut-cancel', token)

export async function attachNativeDesktop() {
  if (!nativeDesktop) throw Error('The native desktop connection is unavailable')
  type Callback = Parameters<Transport['on']>[1]
  const events = new Map<string, Set<Callback>>()
  for (const name of [
    'window:verify-close',
    'inventory:change',
    'download:progress',
    'easytier:log',
    'easytier:status-changed',
    'backup:progress',
    'desktop:drop',
    'desktop:drag',
    'desktop:drop-error',
    'desktop:busy-close',
    'desktop:reload-blocked',
    'desktop:shortcut',
    'desktop:gamepad-guide',
  ])
    events.set(name, new Set<Callback>())
  events
    .get('desktop:drag')!
    .add((_, active: boolean) => window.dispatchEvent(new CustomEvent('nmodm-drag', { detail: active })))
  events
    .get('desktop:drop-error')!
    .add((_, error: string) => window.dispatchEvent(new CustomEvent('nmodm-drop-error', { detail: error })))
  events.get('desktop:shortcut')!.add(() => window.dispatchEvent(new Event('nmodm-shortcut')))
  events.get('desktop:gamepad-guide')!.add(() => window.dispatchEvent(new Event('nmodm-gamepad-guide')))
  events.get('desktop:busy-close')!.add(() => window.dispatchEvent(new Event('nmodm-busy-close')))
  events.get('desktop:reload-blocked')!.add(() => {
    refresh.resume()
    blockedReload()
  })
  events.get('desktop:drop')!.add((_, paths: string[]) => {
    window.dispatchEvent(new CustomEvent('nmodm-drop', { detail: paths }))
  })
  // The listener belongs to this document only. Commands and replies still
  // go through Tauri. Restrict unsolicited notifications to known event names.
  type WebView = { addEventListener(type: 'message', receive: (event: MessageEvent) => void): void }
  const webview = (window as Window & { chrome?: { webview?: WebView } }).chrome?.webview
  if (!webview) throw Error('WebView2 messaging unavailable / 无法连接桌面通知')
  webview.addEventListener('message', ({ data }) => {
    if (data?.nmodm !== 1 || typeof data.event !== 'string' || !Array.isArray(data.payload)) return
    for (const callback of events.get(data.event) ?? []) callback(null, ...data.payload)
  })
  // A browser reload would discard drafts, progress listeners and job tokens.
  // Also check in the native navigation handler for context-menu reloads.
  type Navigation = { addEventListener(type: 'navigate', receive: (event: ReloadNavigation) => void): void }
  const navigation = (window as Window & { navigation?: Navigation }).navigation
  navigation?.addEventListener('navigate', refresh.navigate)
  window.addEventListener('beforeunload', refresh.leave)
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) refresh.resume()
  })
  for (const event of ['pointerdown', 'beforeinput', 'input', 'pagehide'])
    window.addEventListener(event, refresh.cancel, true)
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'F5' && !(event.ctrlKey && event.key.toLowerCase() === 'r')) return refresh.cancel()
      event.preventDefault()
      if (event.repeat) return
      refresh.request()
    },
    true,
  )
  const desktop: Transport = {
    invoke: async (channel, ...args) => nativeResponse(channel, args, await invoke('desktop', { channel, args })),
    send: (channel, ...args) => {
      if (channel === 'window:guard') guarded = Boolean(args[0])
      void invoke('window_control', { channel, args }).catch((error) => console.warn('Window operation failed', error))
    },
    on: (name, fn) => {
      events.get(name)?.add(fn)
    },
    off: (name, fn) => {
      events.get(name)?.delete(fn)
    },
  }
  const api: ElectronAPI = createDesktopBridge(desktop, () => '')
  api.reviewBackup = (name, revision, target) => request<string>('misc:review-backup', name, revision, target)
  Object.defineProperty(window, 'electronAPI', { value: Object.freeze(api), configurable: false })
  document.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || !(event.target instanceof Element)) return
    if (!event.target.closest('.titlebar-drag') || event.target.closest('.titlebar-no-drag,button,input,a')) return
    event.preventDefault()
    if (event.detail === 2) api.maximize()
    else
      void getCurrentWindow()
        .startDragging()
        .catch(() => {})
  })
}
