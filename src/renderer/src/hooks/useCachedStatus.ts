import { useEffect, useState } from 'react'

// Presentation snapshots only: callers still refresh from IPC on every mount.
// Keys must identify the same context for the lifetime of the mounted component.
const snapshots = new Map<string, unknown>()

export function useCachedStatus<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => snapshots.has(key) ? snapshots.get(key) as T : initial)
  useEffect(() => { snapshots.set(key, value) }, [key, value])
  return [value, setValue] as const
}
