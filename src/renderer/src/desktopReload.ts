// A read can land between the idle check and F5. Only wait for short,
// passive requests. Do not replay an old refresh after an edit or a job.
function passive(command: string, payload: Record<string, unknown>) {
  const { channel, args } = payload
  if (command === 'window_control') return channel === 'window:guard' && Array.isArray(args) && args[0] === false
  if (command !== 'desktop') return false
  if (channel === 'launch:log') return true
  return (
    channel === 'games:invoke' &&
    Array.isArray(args) &&
    args[1] === 'game:library' &&
    Array.isArray(args[2]) &&
    args[2][0] === 'downloads'
  )
}

export type ReloadNavigation = Pick<Event, 'cancelable' | 'preventDefault'> & {
  navigationType: string
  signal: AbortSignal
}

export function createDesktopReload(protectedNow: () => boolean, reload: () => void, blocked: () => void) {
  let work = 0
  let reads = 0
  let departing = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    clearTimeout(timer)
    timer = undefined
  }
  const resume = () => {
    departing = false
  }
  const leave = () => {
    cancel()
    departing = true
  }
  const request = () => {
    if (departing) return
    cancel()
    const deadline = performance.now() + 450
    const check = () => {
      timer = undefined
      if (work || protectedNow() || performance.now() >= deadline) blocked()
      else if (reads) timer = setTimeout(check, 16)
      else {
        leave()
        try {
          reload()
        } catch (error) {
          resume()
          throw error
        }
      }
    }
    check()
  }
  // Direct reloads (including the WebView menu) can bypass keydown. Cancel
  // synchronously, then reuse the same bounded wait as a keyboard refresh.
  function navigate(event: ReloadNavigation) {
    if (event.navigationType !== 'reload') return
    if (!departing && event.cancelable && (work || reads || protectedNow())) {
      event.preventDefault()
      request()
      return
    }
    leave()
    event.signal.addEventListener('abort', resume, { once: true })
  }
  async function track<T>(command: string, payload: Record<string, unknown>, invoke: () => Promise<T>) {
    // Tauri retries interrupted fetches using postMessage. Never start a
    // command whose reply would belong to a document that has already left.
    if (departing) return { success: false as const, error: 'Page is reloading / 页面正在刷新' }
    const read = passive(command, payload)
    if (read) reads++
    else {
      work++
      if (timer !== undefined) {
        cancel()
        blocked()
      }
    }
    try {
      return await invoke()
    } finally {
      if (read) reads--
      else work--
    }
  }
  return { cancel, request, track, navigate, leave, resume }
}
