import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { monitorLaunchLog } from '../src/renderer/src/utils/launchLogMonitor'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it('does not read idle logs every second and still reads when explicitly requested', async () => {
  const read = vi.fn(async () => {})
  const panel = monitorLaunchLog(read, () => false)
  panel.setHidden(false)
  await vi.advanceTimersByTimeAsync(20000)
  expect(read).toHaveBeenCalledTimes(1)
  await panel.refresh()
  panel.setOpen(true)
  await vi.advanceTimersByTimeAsync(2400)
  expect(read).toHaveBeenCalledTimes(5)
  panel.setOpen(false)
  await vi.advanceTimersByTimeAsync(20000)
  expect(read).toHaveBeenCalledTimes(5)
})

it('keeps the folded status bar live until the loader stops', async () => {
  let active = true
  const read = vi.fn(async () => {})
  const panel = monitorLaunchLog(read, () => active)
  panel.setOpen(true)
  panel.setOpen(false)
  await vi.advanceTimersByTimeAsync(2400)
  expect(read).toHaveBeenCalledTimes(3)
  active = false
  await vi.advanceTimersByTimeAsync(20000)
  expect(read).toHaveBeenCalledTimes(4)
})

it('pauses background reads and catches up when visibility returns', async () => {
  const read = vi.fn(async () => {})
  const panel = monitorLaunchLog(read, () => true)
  panel.setHidden(true)
  panel.setOpen(true)
  await panel.refresh()
  expect(read).not.toHaveBeenCalled()
  panel.setHidden(false)
  await vi.advanceTimersByTimeAsync(1200)
  expect(read).toHaveBeenCalledTimes(2)
  panel.setHidden(true)
  await vi.advanceTimersByTimeAsync(12000)
  expect(read).toHaveBeenCalledTimes(2)
  panel.setHidden(false)
  panel.dispose()
  await vi.advanceTimersByTimeAsync(12000)
  expect(read).toHaveBeenCalledTimes(3)
})

it('coalesces overlapping requests without losing the final read when the panel folds', async () => {
  let finish!: () => void
  const read = vi
    .fn(async () => {})
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
  const panel = monitorLaunchLog(read, () => false)
  const started = panel.refresh()
  panel.setOpen(true)
  await panel.refresh()
  await panel.refresh()
  panel.setOpen(false)
  expect(read).toHaveBeenCalledTimes(1)
  finish()
  await started
  await vi.advanceTimersByTimeAsync(12000)
  expect(read).toHaveBeenCalledTimes(2)
})

it('drops queued reads for a workspace that has been left', async () => {
  const read = vi.fn(async () => {})
  const panel = monitorLaunchLog(read, () => true)
  const started = panel.refresh()
  panel.setOpen(true)
  panel.dispose()
  await started
  await panel.refresh()
  await vi.advanceTimersByTimeAsync(12000)
  expect(read).toHaveBeenCalledTimes(1)
})
