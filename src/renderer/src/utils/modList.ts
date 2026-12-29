import type { Inventory, InventoryRows, Item } from '../hooks/useInventory'

// A managed folder is the unit of replacement. The renderer only offers a
// candidate. Rust checks the actual catalog again before changing any files.
export function installationRoot(item: Item): string | undefined {
  if (item.isExternal) return
  const raw = 'source' in item ? item.source : item.path
  const parts = raw.split(/[\\/]/)
  if (parts.some((part) => !part || part.startsWith('.') || part.includes(':'))) return
  if (!('source' in item) && parts.length < 2) return
  if (parts[0].toLowerCase() === 'list') return
  return parts[0]
}

type RuleSelection = Pick<Inventory, 'packages' | 'regulationSources'>

// A deep watcher can deliver a second scan of exactly the same entries.
// Compare the actual choices and their priority, not array identities.
export function sameRuleSelection(before: RuleSelection, next: RuleSelection): boolean {
  const a = before.regulationSources ?? []
  const b = next.regulationSources ?? []
  if (a.length !== b.length || a.some((path, index) => path !== b[index])) return false
  if (before.packages === next.packages) return true
  return (
    before.packages.length === next.packages.length &&
    before.packages.every((row, index) => {
      const other = next.packages[index]
      return (
        row.id === other.id &&
        row.source === other.source &&
        row.enabled === other.enabled &&
        !!row.missing === !!other.missing &&
        !!row.isExternal === !!other.isExternal
      )
    })
  )
}

// Check both manual and bulk changes across the whole folder, including
// hidden search results, and leave unrelated pre-existing choices alone.
export function addedRuleConflict(
  sources: string[] | null | undefined,
  before: InventoryRows['packages'],
  after: InventoryRows['packages'],
): string | undefined {
  if (!sources || sources.length < 2) return
  const normalize = (path: string) =>
    path
      .replace(/\\/g, '/')
      .replace(/^(?:\.\/)+/, '')
      .toLowerCase()
  const rules = new Set(sources.map(normalize))
  const enabled = new Set(before.filter((p) => p.enabled && !p.isExternal).map((p) => normalize(p.source)))
  const seen = new Map<string, boolean>()
  for (const item of after) {
    if (item.isExternal || item.missing || !item.enabled) continue
    const path = normalize(item.source)
    if (!rules.has(path)) continue
    const root = path.split('/')[0]
    const changed = !enabled.has(path)
    if (seen.has(root) && (changed || seen.get(root))) return item.source.replace(/^(?:\.[\\/])+/, '').split(/[\\/]/)[0]
    seen.set(root, changed)
  }
}

const target = (item: Item) => ('source' in item ? item.id : item.path.split(/[\\/]/).pop()!).toLowerCase()

export function canDetach(item: Item, list: Item[]) {
  if (
    item.isExternal ||
    item.enabled ||
    item.missing ||
    item.comment ||
    item.loadBefore?.length ||
    item.loadAfter?.length
  )
    return true
  if (
    'path' in item &&
    (item.optional || item.loadEarly || item.initializer || item.finalizer || item.initializerDelayMs)
  )
    return true
  if ('source' in item && item.id !== item.source) return true
  const id = target(item)
  return list.some((row) =>
    [row.loadBefore, row.loadAfter].some((rules) => rules?.some((rule) => rule.id.toLowerCase() === id)),
  )
}

// Only the exact row that the user reviewed can be detached. A watcher can
// replace the inventory while the confirmation dialog is open.
export function detachItem(rows: InventoryRows, item: Item): Partial<InventoryRows> | undefined {
  const group = 'source' in item ? 'packages' : 'natives'
  const list: Item[] = rows[group]
  if (!list.includes(item)) return
  const id = target(item)
  const clean = (rules: Item['loadBefore']) => {
    const next = rules?.filter((rule) => rule.id.toLowerCase() !== id)
    return next?.length ? next : undefined
  }
  return {
    [group]: list
      .filter((row) => row !== item)
      .map((row) => ({
        ...row,
        loadBefore: clean(row.loadBefore),
        loadAfter: clean(row.loadAfter),
      })),
  }
}

export const listSizes = [0, 20, 50, 100] as const
// Keep the first paint bounded on large collections. An explicit zero still means "show all".
const defaultSize = 100
export type ListView = { folders: boolean; size: number }

export function listPreferences(): ListView {
  try {
    const value = JSON.parse(window.localStorage.getItem('nmodm.list') || '{}')
    return { folders: value?.folders !== false, size: listSizes.includes(value?.size) ? value.size : defaultSize }
  } catch {
    return { folders: true, size: defaultSize }
  }
}

export type ModFolder = { key: string; name: string; entries: Item[] }

// Packages and DLLs have independent priorities. Group only the displayed
// rows and never project this presentation order back onto either array.
export function groupInstallations(items: Item[]): ModFolder[] {
  const result = new Map<string, ModFolder>()
  for (const item of items) {
    const file = 'source' in item ? item.source : item.path
    const root = file.replace(/^(?:\.[\\/])+/, '').split(/[\\/]/)[0]
    const isolated = item.isExternal || !root || root === '..' || /^[a-z]:/i.test(file)
    const key = isolated ? 'item:' + ('source' in item ? 'pkg' : 'dll') + ':' + file : 'dir:' + root.toLowerCase()
    const folder = result.get(key) || { key, name: root, entries: [] as Item[] }
    folder.entries.push(item)
    result.set(key, folder)
  }
  return Array.from(result.values())
}

export function windowItems(items: Item[], view: ListView, index: number) {
  const folders = view.folders ? groupInstallations(items) : []
  const count = view.folders ? folders.length : items.length
  const pages = view.size ? Math.max(1, Math.ceil(count / view.size)) : 1
  const page = Math.min(Math.max(0, index), pages - 1)
  const start = page * view.size
  const end = view.size ? start + view.size : count
  const groups = folders.slice(start, end)
  return {
    page,
    pages,
    count,
    groups,
    items: view.folders ? groups.flatMap((group) => group.entries) : items.slice(start, end),
  }
}

const separateSaves = /^(?:ersc|ds3sc|nrsc|(?:nightreign|eldenring|armoredcore6)_alt_saves)\.dll$/i
export function usesGameSaves(
  savefile: string | undefined,
  natives: { path?: string; enabled: boolean; missing?: boolean }[],
) {
  if (savefile?.trim()) return false
  return !natives.some((n) => n.enabled && !n.missing && separateSaves.test(n.path?.split(/[\\/]/).pop() || ''))
}
