/** Keep following a live session even if the console is folded. An idle
 * workspace only reads on demand, including when it becomes visible again. */
export function monitorLaunchLog(read: () => Promise<void>, active: () => boolean) {
  let disposed = false
  let open = false
  let hidden = false
  let reading = false
  let queued = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const refresh = async () => {
    clearTimeout(timer)
    if (disposed || hidden) return
    if (reading) {
      queued = true
      return
    }
    reading = true
    try {
      await read()
    } finally {
      reading = false
      const again = queued
      queued = false
      if (!disposed && !hidden) {
        if (again) void refresh()
        else if (open || active()) timer = setTimeout(refresh, 1200)
      }
    }
  }
  return {
    refresh,
    setOpen(value: boolean) {
      if (value === open) return
      open = value
      if (open) void refresh()
      else if (!active()) clearTimeout(timer)
    },
    setHidden(value: boolean) {
      hidden = value
      if (hidden) clearTimeout(timer)
      else void refresh()
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
    },
  }
}
