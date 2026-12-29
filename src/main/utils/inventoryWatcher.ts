import { watch, type FSWatcher } from 'node:fs'
import * as path from 'node:path'
import type { WebContents } from 'electron'
import { createModPathInspector } from './modPathAccess'
import {
  getCurrentMe3ConfigPath,
  getGameWorkspaceDir,
  getMe3ConfigTomlPath,
  getModsDir,
  getModsStatePath,
  hasManagedProfile,
} from './paths'
import { currentGameId } from './gameContext'
import { profileIndexPath } from './profilePaths'

type Subscriber = Pick<WebContents, 'on' | 'removeListener' | 'send' | 'isDestroyed'>
interface Subscription {
  token: string
  close: () => void
}
const subscriptions = new Map<Subscriber, Subscription>()
export function stopInventoryWatch(owner: Subscriber, token: unknown) {
  const active = subscriptions.get(owner)
  if (active && active.token === token) active.close()
}

// One renderer can watch only its active workspace. Never accept a renderer-supplied path.
// Watch parent directories, since saving a profile replaces the original file atomically.
export async function watchInventory(owner: Subscriber, token: unknown): Promise<boolean> {
  if (!owner || typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(token)) throw Error('Invalid inventory watch')
  if (owner.isDestroyed()) return false
  subscriptions.get(owner)?.close()
  const root = getModsDir(),
    profile = getMe3ConfigTomlPath()
  const files = [profile, profileIndexPath(getGameWorkspaceDir())]
  if (!hasManagedProfile()) {
    files.push(getModsStatePath())
    if (currentGameId() === 'nightreign') files.push(getCurrentMe3ConfigPath())
  }
  const directories = new Map<string, Set<string>>()
  for (const file of files) {
    const dir = path.dirname(file)
    if (!directories.has(dir)) directories.set(dir, new Set())
    directories.get(dir)!.add(path.basename(file).toLowerCase())
  }
  const handles: FSWatcher[] = []
  let timer: NodeJS.Timeout | undefined,
    contents = false,
    live = true
  function close() {
    if (!live) return
    live = false
    clearTimeout(timer)
    for (const handle of handles) handle.close()
    owner.removeListener('destroyed', close)
    owner.removeListener('did-start-loading', close)
    if (subscriptions.get(owner)?.close === close) subscriptions.delete(owner)
  }
  const changed = (force: boolean) => {
    if (!live) return
    contents = contents || force
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (!live || owner.isDestroyed()) return close()
      try {
        owner.send('inventory:change', token, contents)
      } catch {
        close()
      }
      contents = false
    }, 320)
  }
  subscriptions.set(owner, { token, close })
  owner.on('destroyed', close)
  owner.on('did-start-loading', close)
  try {
    const inspect = await createModPathInspector()
    async function register(dir: string, recursive: boolean, notify: (name: string) => void) {
      if (!live || !(await inspect(dir))?.isDirectory() || !live) return false
      const handle = watch(dir, { persistent: false, recursive }, (_event, name) =>
        notify((name || '').toLowerCase())
      )
      handle.on('error', () => {
        if (live) {
          changed(true)
          handle.close()
        }
      })
      handles.push(handle)
      return true
    }
    const deep = process.platform === 'win32' || process.platform === 'darwin'
    const armed = await register(root, deep, (name) => {
      if (!name || name === 'external_mods.json' || name === 'current.me3') return changed(!name)
      if (name.startsWith('.') || /^(?:list|\.nmodm)(?:[\\/]|$)/.test(name)) return
      changed(true)
    })
    for (const [dir, names] of directories) {
      if (path.resolve(dir) === path.resolve(root)) continue
      await register(dir, false, (name) => {
        if (!name || names.has(name)) changed(name === 'index.json')
      })
    }
    return armed && deep && live
  } catch {
    close()
    return false
  }
}
