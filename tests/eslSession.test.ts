import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'events'
import { EslSession } from '../src/main/utils/eslSession'

function fixture(fail = false, ready = true) {
  const children: any[] = [], states: boolean[] = [], requests: unknown[] = []
  const session = new EslSession({
    prepare: async game => ({ executable: 'C:\\fixture\\ESL\\steam.exe', cwd: 'C:\\fixture\\ESL', args: [], game }),
    spawn: request => {
      requests.push(request)
      const child = Object.assign(new EventEmitter(), { pid: 1234, exitCode: null, signalCode: null })
      children.push(child)
      queueMicrotask(() => child.emit(fail ? 'error' : 'spawn', Error('fixture spawn failure')))
      return child as any
    },
    stop: async child => { child.emit('exit', 0); child.emit('close', 0) },
    setActive: async value => { states.push(value) },
    waitReady: async () => { if (!ready) throw Error('environment initialization failed') },
  })
  return { session, children, states, requests }
}
describe('managed ESL loader lifecycle', () => {
  it('deduplicates simultaneous starts and owns the background loader until stopped', async () => {
    const f = fixture()
    expect(await Promise.all([f.session.start('game.exe'), f.session.start('game.exe')])).toEqual([{ success: true }, { success: true }])
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0]).toMatchObject({ executable: 'C:\\fixture\\ESL\\steam.exe', args: [] })
    expect(f.session.running()).toBe(true)
    expect(await f.session.stop()).toEqual({ success: true })
    expect(f.session.running()).toBe(false)
    expect(f.states.at(-1)).toBe(false)
  })
  it('does not mark LAN active when the loader cannot spawn', async () => {
    const f = fixture(true)
    expect((await f.session.start('game.exe')).success).toBe(false)
    expect(f.session.running()).toBe(false)
    expect(f.states).not.toContain(true)
  })
  it('requires initialized environment before reporting active even when the process spawned', async () => {
    const f = fixture(false, false)
    expect((await f.session.start('game.exe')).success).toBe(false)
    expect(f.requests).toHaveLength(1)
    expect(f.states).not.toContain(true)
    expect(f.session.running()).toBe(false)
  })
  it('clears active state when the user closes the loader window', async () => {
    const f = fixture()
    expect((await f.session.start('game.exe')).success).toBe(true)
    f.children[0].emit('exit', 0)
    await vi.waitFor(() => expect(f.states.at(-1)).toBe(false))
    expect(f.session.running()).toBe(false)
  })
  it('rejects new starts while shutdown owns the session', async () => {
    const f = fixture()
    const release = f.session.blockStarts()
    expect((await f.session.start('game.exe')).success).toBe(false)
    expect(f.requests).toHaveLength(0)
    release()
    expect((await f.session.start('game.exe')).success).toBe(true)
    await f.session.stop()
  })
})
