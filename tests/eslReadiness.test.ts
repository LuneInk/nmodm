import { afterEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ registry: null as unknown }))
vi.mock('child_process', async () => {
  const { promisify } = await import('util')
  return { execFile: Object.assign(() => {}, { [promisify.custom]: async () => ({ stdout: JSON.stringify(state.registry) }) }) }
})
import { matchesEslEnvironment, waitForEslEnvironment } from '../src/main/utils/eslReadiness'
const directory = 'C:\\玩家 folder\\ESL'
const ready = { pid: 123, client: directory + '\\steamclient.dll', client64: directory + '\\steamclient64.dll', exe: directory + '\\steam.exe' }
afterEach(() => { vi.useRealTimers(); state.registry = null })
describe('ESL environment readiness', () => {
  it('matches the owned loader PID and all configured client paths, including Unicode paths', async () => {
    state.registry = ready
    expect(matchesEslEnvironment(ready, 123, directory)).toBe(true)
    await expect(waitForEslEnvironment({ pid: 123, exitCode: null, signalCode: null } as any, directory)).resolves.toBeUndefined()
  })
  it.each([{ pid: 999 }, { client64: 'C:\\Steam\\steamclient64.dll' }, { exe: 'C:\\Steam\\steam.exe' }])('does not mistake another or partially initialized environment for readiness: %j', changed => {
    expect(matchesEslEnvironment({ ...ready, ...changed }, 123, directory)).toBe(false)
  })
  it('times out while a loader stays alive without initializing its environment', async () => {
    vi.useFakeTimers()
    const pending = waitForEslEnvironment({ pid: 123, exitCode: null, signalCode: null } as any, directory)
    const check = expect(pending).rejects.toThrow('未确认联机环境初始化成功')
    await vi.advanceTimersByTimeAsync(7000)
    await check
  })
})
