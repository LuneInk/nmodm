import type { Item } from '../hooks/useInventory'
import type { ModFolder } from './modList'

const pathKey = (value: string) => value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
export const presentationScope = (game: string, root: string) => JSON.stringify([game, pathKey(root)])
export function displayKey(item: Item) {
  const kind = 'source' in item ? 'package' : 'native'
  const path = 'source' in item ? item.source : item.path
  return JSON.stringify([kind, !!item.isExternal, pathKey(path)])
}

// A display name is UI metadata only. Dependency IDs, launch manifests and
// installation paths never contain these values.
const volatile = new Map<string, string>()
function load(key: string) {
  if (volatile.has(key)) return volatile.get(key)
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function save(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
    volatile.delete(key)
    return true
  } catch {
    // Retain this session's choices even when WebView storage is disabled.
    volatile.set(key, value)
    return false
  }
}
export function readAliases(scope: string): Map<string, string> {
  try {
    const rows = JSON.parse(load('nmodm.aliases.' + scope) || '[]')
    return new Map<string, string>(
      rows.filter(
        (entry: unknown) =>
          Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string' && entry[1].length <= 80,
      ),
    )
  } catch {
    return new Map()
  }
}
export function writeAlias(scope: string, item: Item, text: string) {
  const map = readAliases(scope)
  const key = displayKey(item)
  const label = text.trim().slice(0, 80)
  if (label) map.set(key, label)
  else map.delete(key)
  save('nmodm.aliases.' + scope, map.size ? JSON.stringify([...map]) : '')
}

const selectionKey = (scope: string, profile: string, key: string) =>
  'nmodm.group.' + JSON.stringify([scope, profile, key])

export function groupSelection(scope: string, profile: string) {
  const groupKey = (key: string) => selectionKey(scope, profile, key)
  const forget = (key: string) => save(groupKey(key), '')
  function read(key: string): Set<string> | undefined {
    try {
      const data = JSON.parse(load(groupKey(key)) || 'null')
      if (Array.isArray(data) && data.every((v) => typeof v === 'string')) return new Set(data)
    } catch {
      /* discard invalid local UI state */
    }
  }
  // Turning off a partial group preserves only its currently enabled children.
  // Even if all remembered children have disappeared, never enable new ones.
  function plan({ key, entries }: ModFolder) {
    const active = entries.filter((entry) => entry.enabled)
    const snapshot = read(key)
    const remember = () => {
      if (active.length) save(groupKey(key), JSON.stringify(active.filter((entry) => !entry.missing).map(displayKey)))
      else forget(key)
    }
    const enabled = new Set<Item>()
    if (!active.length) {
      for (const entry of entries) {
        if (!entry.missing && (!snapshot || snapshot.has(displayKey(entry)))) enabled.add(entry)
      }
    }
    return { enabled, remember }
  }
  function toggle(group: ModFolder) {
    const { enabled, remember } = plan(group)
    remember()
    return enabled
  }
  return { read, forget, toggle, plan }
}

// Only rename local entries in this exact root. External links, unrelated
// prefix matches and the other games' display preferences stay untouched.
function rebaseDisplayKey(key: string, oldRoot: string, newRoot: string): string | undefined {
  try {
    const row: unknown = JSON.parse(key)
    if (!Array.isArray(row) || row.length !== 3) return
    const [kind, external, path] = row
    if ((kind !== 'package' && kind !== 'native') || external !== false || typeof path !== 'string') return
    const rel = pathKey(path).replace(/^(?:\.\/)+/, '')
    if (rel !== oldRoot && !rel.startsWith(oldRoot + '/')) return
    if (rel.split('/').includes('..')) return
    return JSON.stringify([kind, false, newRoot + rel.slice(oldRoot.length)])
  } catch {
    return
  }
}

export function renamePresentation(scope: string, profiles: string[], before: string, after: string) {
  const from = pathKey(before)
  const to = pathKey(after)
  if (!from || !to || from === to || /[\\/]/.test(before + after)) return true
  const aliases = readAliases(scope)
  const size = aliases.size
  const moved = new Map<string, string>()
  for (const [key, label] of aliases) {
    const updated = rebaseDisplayKey(key, from, to)
    if (updated) moved.set(updated, label)
    // A previously uninstalled destination must not donate its old alias.
    if (updated || rebaseDisplayKey(key, to, to)) aliases.delete(key)
  }
  for (const [key, label] of moved) aliases.set(key, label)
  let stored = true
  if (moved.size || size !== aliases.size)
    stored = save('nmodm.aliases.' + scope, aliases.size ? JSON.stringify([...aliases]) : '')
  for (const profile of new Set(profiles)) {
    const session = groupSelection(scope, profile)
    const oldKey = 'dir:' + from
    const newKey = 'dir:' + to
    const snapshot = session.read(oldKey)
    if (!snapshot && !session.read(newKey)) continue
    if (snapshot) {
      // [] is intentional. An empty selection must not turn on every DLL.
      const next = Array.from(snapshot, (key) => rebaseDisplayKey(key, from, to)).filter(Boolean)
      const key = selectionKey(scope, profile, newKey)
      const value = JSON.stringify(next)
      const persisted = save(key, value)
      stored = session.forget(oldKey) && stored
      // A full quota may have been relieved by freeing the old key.
      if (!persisted) stored = save(key, value) && stored
    } else {
      stored = session.forget(newKey) && stored
    }
  }
  return stored
}

// Group choices belong to a profile, even when the source and its new
// independent copy share the same Mod folder. Aliases are already shared.
export function copyGroupSelections(scope: string, from: string, to: string) {
  if (!from || !to || from === to) return true
  const keys = new Set(volatile.keys())
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key) keys.add(key)
    }
  } catch {
    // Session-only entries are still available.
  }
  const prefix = 'nmodm.group.'
  let stored = true
  const source = groupSelection(scope, from)
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue
    try {
      const tuple: unknown = JSON.parse(key.slice(prefix.length))
      if (!Array.isArray(tuple) || tuple[0] !== scope || tuple[1] !== from) continue
      const folder = tuple[2]
      if (typeof folder !== 'string' || !folder.startsWith('dir:')) continue
      const snapshot = source.read(folder)
      if (!snapshot) continue
      const root = folder.slice(4)
      const valid = [...snapshot].filter((entry) => rebaseDisplayKey(entry, root, root))
      stored = save(selectionKey(scope, to, folder), JSON.stringify(valid)) && stored
    } catch {
      // Ignore malformed local keys without affecting the copy transaction.
    }
  }
  return stored
}
