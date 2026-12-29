import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createDesktopReload } from '../src/renderer/src/desktopReload'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

function testWindow() {
  const reload = vi.fn()
  const blocked = vi.fn()
  const protection = vi.fn(() => false)
  const gate = createDesktopReload(protection, reload, blocked)
  function hold(channel = 'launch:log', args: unknown[] = [], command = 'desktop') {
    let done!: () => void
    const promise = new Promise<void>((resolve) => {
      done = resolve
    })
    const tracked = gate.track(command, { channel, args }, () => promise)
    return async () => {
      done()
      await tracked
    }
  }
  return { ...gate, reload, blocked, protection, hold }
}

it('waits for all active log, download list and close-guard acknowledgements just once', async () => {
  const win = testWindow()
  const release = win.hold('window:guard', [false], 'window_control')
  const log = win.hold()
  const listing = win.hold('games:invoke', ['sekiro', 'game:library', ['downloads']])
  win.request()
  win.request()
  await log()
  await release()
  vi.advanceTimersByTime(48)
  expect(win.reload).not.toHaveBeenCalled()
  await listing()
  vi.advanceTimersByTime(500)
  expect(win.reload).toHaveBeenCalledTimes(1)
  expect(win.blocked).not.toHaveBeenCalled()
})

it('drops the deferred request if the user resumes editing', async () => {
  const win = testWindow()
  const log = win.hold()
  win.request()
  win.cancel()
  await log()
  vi.advanceTimersByTime(600)
  expect(win.reload).not.toHaveBeenCalled()
  expect(win.blocked).not.toHaveBeenCalled()
  win.request()
  expect(win.reload).toHaveBeenCalledTimes(1)
})

it('never reloads once an operation or a new draft intervenes, even briefly', async () => {
  const win = testWindow()
  const log = win.hold()
  win.request()
  const end = win.hold('games:invoke', ['sekiro', 'game:job', ['run']])
  await end()
  await log()
  vi.advanceTimersByTime(600)
  expect(win.blocked).toHaveBeenCalledTimes(1)
  expect(win.reload).not.toHaveBeenCalled()
})

it('refuses drafts, dialogs and active work even with passive reads in flight', async () => {
  const win = testWindow()
  const read = win.hold()
  win.protection.mockReturnValue(true)
  win.request()
  win.protection.mockReturnValue(false)
  const write = win.hold('games:invoke', ['sekiro', 'game:library', ['install']])
  win.request()
  await write()
  win.request()
  win.protection.mockReturnValue(true)
  await read()
  vi.advanceTimersByTime(32)
  expect(win.blocked).toHaveBeenCalledTimes(3)
  expect(win.reload).not.toHaveBeenCalled()
})

it('does not reload unexpectedly when a slow response eventually arrives', async () => {
  const win = testWindow()
  const log = win.hold()
  win.request()
  vi.advanceTimersByTime(500)
  expect(win.blocked).toHaveBeenCalledTimes(1)
  await log()
  vi.advanceTimersByTime(1000)
  expect(win.reload).not.toHaveBeenCalled()
})

it('releases both counters when commands fail', async () => {
  const win = testWindow()
  for (const channel of ['launch:log', 'games:invoke'])
    await expect(
      win.track('desktop', { channel }, async () => {
        throw Error('cancelled')
      }),
    ).rejects.toThrow('cancelled')
  win.request()
  expect(win.reload).toHaveBeenCalledTimes(1)
})

function nav(navigationType = 'reload', cancelable = true) {
  const controller = new AbortController()
  const event = { navigationType, cancelable, signal: controller.signal, preventDefault: vi.fn() }
  return { event, controller }
}

it('cancels direct navigation during a read, then starts one new reload', async () => {
  const win = testWindow()
  const read = win.hold()
  const { event } = nav()
  win.navigate(event)
  expect(event.preventDefault).toHaveBeenCalledTimes(1)
  expect(win.reload).not.toHaveBeenCalled()
  await read()
  vi.advanceTimersByTime(32)
  win.request()
  expect(win.reload).toHaveBeenCalledTimes(1)
  expect(win.blocked).not.toHaveBeenCalled()
})

it('keeps the current document usable when the menu tries to reload a draft', async () => {
  const win = testWindow()
  win.protection.mockReturnValue(true)
  const { event } = nav()
  win.navigate(event)
  expect(event.preventDefault).toHaveBeenCalledTimes(1)
  expect(win.blocked).toHaveBeenCalledTimes(1)
  expect(win.reload).not.toHaveBeenCalled()
  await expect(win.track('desktop', { channel: 'launch:log' }, async () => 7)).resolves.toBe(7)
})

it('does not send a late read or mutation from the outgoing document', async () => {
  const win = testWindow()
  const send = vi.fn(async () => 42)
  win.request()
  for (const channel of ['launch:log', 'games:invoke']) {
    await expect(win.track('desktop', { channel }, send)).resolves.toMatchObject({ success: false })
  }
  expect(send).not.toHaveBeenCalled()
  win.resume()
  await expect(win.track('desktop', {}, send)).resolves.toBe(42)
})

it('resumes after an aborted WebView navigation and ignores unrelated navigation', async () => {
  const win = testWindow()
  const send = vi.fn(async () => 42)
  const { event, controller } = nav()
  win.navigate(nav('push').event)
  await expect(win.track('desktop', {}, send)).resolves.toBe(42)
  win.navigate(event)
  expect(event.preventDefault).not.toHaveBeenCalled()
  await expect(win.track('desktop', {}, send)).resolves.toMatchObject({ success: false })
  controller.abort()
  await expect(win.track('desktop', {}, send)).resolves.toBe(42)
  expect(send).toHaveBeenCalledTimes(2)
})

it('resumes if a refresh fails synchronously', async () => {
  const win = testWindow()
  win.reload.mockImplementationOnce(() => {
    throw Error('denied')
  })
  expect(win.request).toThrow('denied')
  await expect(win.track('desktop', {}, async () => 7)).resolves.toBe(7)
})
