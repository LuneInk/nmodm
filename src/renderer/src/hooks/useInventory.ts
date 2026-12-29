import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProfileCatalog } from '../../../shared/profiles'
import type { GameId } from '../../../shared/games'
import type { ModItem, NativeItem, ModConflictScanResult } from '../types'
import { gameApi } from '../gameApi'
import { readableError, useUI } from '../components/UI'
import { manager, useLeaveGuard } from './useManager'

export type InventoryRows = { packages: ModItem[]; natives: NativeItem[] }
export type Inventory = InventoryRows & {
  reconciled?: boolean
  skippedFolders?: string[]
  scanLimitAt?: string
  regulationSources?: string[] | null
  stamp: string
  revision: string
  modsPath: string
  profilePath: string
  packPath?: string | null
  catalog: ProfileCatalog
}
type Saved = Pick<Inventory, 'revision' | 'stamp' | 'reconciled' | 'regulationSources'>
export type Item = ModItem | NativeItem
export const itemPath = (item: Item) => ('source' in item ? item.source : item.path)
export const itemName = (item: Item) => ('source' in item ? item.id : item.path.split(/[\\/]/).pop()!)
export const itemKey = (item: Item) => ('source' in item ? 'p:' + item.id : 'n:') + ':' + itemPath(item)

export function useInventory(gameId: GameId, visible = true) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const [rows, setRows] = useState<Inventory | null>(null)
  const [reading, setReading] = useState(true)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState('')
  const [conflicts, setConflicts] = useState<ModConflictScanResult | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState('')
  const [snapshot, setSnapshot] = useState(0)
  // Only a re-read, not every note keystroke or enable toggle, changes the file catalog.
  const [catalogRevision, setCatalogRevision] = useState(0)
  const generation = useRef(0)
  const current = useRef<Inventory | null>(null)
  const changed = useRef(false)
  const writing = useRef<Promise<boolean> | null>(null)
  const timer = useRef<number>()
  const active = useRef(true)
  const fetching = useRef(false)
  const retryWatch = useRef<(catchUp: boolean) => Promise<void> | undefined>()
  const reload = useCallback(
    async (discard = false, background = false, onLoaded?: (data: Inventory) => void) => {
      if ((changed.current && !discard) || writing.current || fetching.current) return
      const token = ++generation.current
      clearTimeout(timer.current)
      if (discard && changed.current) {
        // Refresh and navigation both honor an explicit discard even if the
        // next read fails (a disconnected drive or an unreadable profile).
        changed.current = false
        current.current = null
        setRows(null)
        setDirty(false)
      }
      if (!background) {
        fetching.current = true
        setReading(true)
      }
      try {
        // The first install can create the previously missing Mods directory.
        // Watch before reading it so a second full scan is normally unnecessary.
        const reconnect = retryWatch.current?.(false)
        if (reconnect) {
          await reconnect
          if (!active.current || token !== generation.current) return
        }
        const result = await manager<Inventory>(gameId, 'inventory')
        if (!active.current || token !== generation.current) return
        current.current = result
        changed.current = false
        setRows(result)
        setDirty(false)
        setError('')
        setSnapshot((n) => n + 1)
        setCatalogRevision((n) => n + 1)
        onLoaded?.(result)
      } catch (e) {
        if (!active.current || token !== generation.current) return
        if (!background && !changed.current) {
          // A tool may have changed the active profile or moved its Mods directory.
          // A failed resume must never expose the previous target for editing.
          current.current = null
          setRows(null)
        }
        if (!changed.current || discard) setError(readableError(e))
      } finally {
        if (!background && token === generation.current) {
          fetching.current = false
          if (active.current) setReading(false)
        }
      }
    },
    [gameId],
  )
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      generation.current++
      fetching.current = false
      clearTimeout(timer.current)
    }
  }, [gameId])
  // Keep the rendered list under tools, but invalidate even an in-flight read.
  // A return link and the launch dock may act only on the fresh profile snapshot.
  useEffect(() => {
    if (!visible) {
      generation.current++
      fetching.current = false
      setReading(true)
      return
    }
    void reload()
  }, [visible, reload])
  useEffect(() => {
    if (!visible || !rows?.modsPath) return
    const token = crypto.randomUUID()
    let alive = true,
      checking = false,
      deep = false,
      armed = false,
      connecting = false
    let pending: number | undefined
    const schedule = (force = false) => {
      deep = deep || force
      clearTimeout(pending)
      if (alive && !document.hidden) pending = window.setTimeout(check, 125)
    }
    const check = async () => {
      const state = current.current
      if (!alive || document.hidden || !state) return
      if (checking || fetching.current || changed.current || writing.current) {
        if (alive && (!changed.current || writing.current || timer.current)) {
          clearTimeout(pending)
          pending = window.setTimeout(check, 900)
        }
        return
      }
      checking = true
      const force = deep
      deep = false
      try {
        const stamp = force ? null : await manager<string>(gameId, 'inventory-stamp')
        if (alive && state === current.current && state.stamp !== stamp) await reload(false, true)
      } catch (e) {
        if (alive) setError(readableError(e))
      } finally {
        checking = false
      }
    }
    const onChange = window.electronAPI.onInventoryChange
    const off = onChange?.((key, force) => {
      if (key === token) schedule(force)
    })
    const stop = () => manager(gameId, 'unwatch-inventory', token).catch(() => {})
    // If the folder appeared during the scan or while polling, catch up on
    // nested edits that the lightweight stamp cannot detect.
    const connect = (catchUp = false) => {
      if (!off || !alive || armed || connecting) return
      connecting = true
      return manager<boolean>(gameId, 'watch-inventory', token)
        .then((result) => {
          if (!alive) {
            void stop()
            return
          }
          armed = result
          schedule(catchUp && armed)
        })
        .catch(() => {
          /* polling is the fallback for unsupported filesystems */
        })
        .finally(() => {
          connecting = false
        })
    }
    retryWatch.current = connect
    connect()
    const focus = () => schedule()
    let last = Date.now()
    const fallback = window.setInterval(() => {
      if (!document.hidden && (!armed || Date.now() - last >= 90000)) {
        last = Date.now()
        connect(true)
        schedule()
      }
    }, 15000)
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', focus)
    return () => {
      alive = false
      retryWatch.current = undefined
      off?.()
      if (off) void stop()
      clearTimeout(pending)
      clearInterval(fallback)
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', focus)
    }
  }, [gameId, rows?.modsPath, rows?.profilePath, reload, visible])
  useEffect(() => {
    void retryWatch.current?.(true)
  }, [catalogRevision])
  // Render the actual file after the last committed revision. A scan for an old
  // revision is never displayed on top of edits from a newer one.
  useEffect(() => {
    if (!visible || reading || !rows || !snapshot || dirty) return
    let live = true
    const api = gameApi(gameId)
    setScanning(true)
    setScanError('')
    setConflicts(null)
    setPreview('')
    void api
      .getModsConfigPreview()
      .then((value) => {
        if (live) setPreview(value.content || '')
      })
      .catch((e) => {
        if (live) setPreview(readableError(e))
      })
    void api
      .scanModConflicts()
      .then((result) => {
        if (!result?.success || !result.result) throw Error(result?.error || 'Conflict scan failed')
        if (live) setConflicts(result.result)
      })
      .catch((e) => {
        if (live) setScanError(readableError(e))
      })
      .finally(() => {
        if (live) setScanning(false)
      })
    return () => {
      live = false
    }
  }, [snapshot, dirty, gameId, visible, reading])

  // One writer owns the revision. Coalesce edits arriving during IPC and save
  // those against the returned revision, never a stale copy of the first draft.
  const flush = useCallback((): Promise<boolean> => {
    clearTimeout(timer.current)
    timer.current = undefined
    if (writing.current) return writing.current
    if (!changed.current) return Promise.resolve(true)
    setSaving(true)
    setError('')
    const commit = async () => {
      try {
        while (changed.current && current.current) {
          const draft: Inventory = current.current
          const saved = await manager<Saved>(gameId, 'inventory-save', draft.revision, {
            packages: draft.packages,
            natives: draft.natives,
          })
          changed.current = current.current !== draft
          current.current = { ...current.current, ...saved }
        }
        if (active.current) {
          setRows(current.current)
          setDirty(false)
          setSnapshot((n) => n + 1)
        }
        return true
      } catch (e) {
        if (active.current) setError(readableError(e))
        return false
      } finally {
        writing.current = null
        if (active.current) setSaving(false)
      }
    }
    writing.current = commit()
    return writing.current
  }, [gameId])
  const change = (update: Partial<InventoryRows> | ((rows: Inventory) => Partial<InventoryRows> | undefined)) => {
    if (!active.current || !current.current || fetching.current) return false
    const patch = typeof update === 'function' ? update(current.current) : update
    if (!patch) return false
    ++generation.current
    current.current = { ...current.current, ...patch }
    changed.current = true
    setRows(current.current)
    setDirty(true)
    setError('')
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => void flush(), 450)
    return true
  }
  const discard = async () =>
    !changed.current || ui.ask({ title: t('leave'), detail: t('dirty'), confirm: t('discard'), danger: true })
  useLeaveGuard(dirty, async () => {
    if (await flush()) return true
    if (!(await discard())) return false
    await reload(true)
    return true
  })
  return {
    rows,
    snapshot,
    catalogRevision,
    dirty,
    reading,
    saving,
    error,
    change,
    flush,
    currentRevision: () => current.current?.revision,
    preview,
    conflicts,
    scanError,
    scanning,
    reload,
    refresh: async () => {
      if (writing.current) return
      // Do not let the debounce timer commit a draft while the user considers discarding it.
      const paused = timer.current !== undefined
      clearTimeout(timer.current)
      timer.current = undefined
      if (await discard()) await reload(true)
      else if (paused && active.current && changed.current) timer.current = window.setTimeout(() => void flush(), 450)
    },
  }
}
