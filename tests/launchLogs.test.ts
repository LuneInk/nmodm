import { beforeEach, afterEach, expect, it } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { LaunchLogManager } from '../src/main/utils/launchLogs'

let root: string
let manager: LaunchLogManager
let child: EventEmitter & { unref(): void }
let output: number
let spawnError = false
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-logs-'))
  spawnError = false
  manager = new LaunchLogManager(root, ((_command: string, _args: string[], options: any) => {
    child = Object.assign(new EventEmitter(), { unref() {} })
    output = options.stdio[1]
    // Write through the same descriptor the actual child receives; never spawn fixture executables.
    fs.writeSync(options.stdio[1], 'ME3 output: 中文\n')
    queueMicrotask(() => child.emit(spawnError ? 'error' : 'spawn', new Error('ENOENT fixture')))
    return child
  }) as any)
})
afterEach(async () => { await fs.remove(root) })
const prepare = async () => ({ executable: 'me3.exe', args: ['launch', '--game', 'elden-ring'], cwd: root })
it('captures output and reports a nonzero exit after successful spawn', async () => {
  await manager.start('elden-ring', prepare)
  expect((await manager.read('elden-ring'))?.state).toBe('running')
  child.emit('close', 2, null)
  const result = await manager.read('elden-ring')
  expect(result).toMatchObject({ state: 'failed', exitCode: 2 })
  expect(result?.text).toContain('ME3 output: 中文')
  expect(output).toBeGreaterThanOrEqual(0)
})
it('never describes zero exit as confirmed game success', async () => {
  await manager.start('elden-ring', prepare)
  child.emit('close', 0, null)
  expect((await manager.read('elden-ring'))?.state).toBe('exited')
})
it('keeps preflight and asynchronous spawn errors in a readable log', async () => {
  await expect(manager.start('nightreign', async () => { throw new Error('Missing executable') })).rejects.toThrow('Missing executable')
  expect((await manager.read('nightreign'))?.text).toContain('Missing executable')
  spawnError = true
  await expect(manager.start('elden-ring', prepare)).rejects.toThrow('ENOENT fixture')
  expect((await manager.read('elden-ring'))?.state).toBe('failed')
})
it('rejects a duplicate active launch while keeping both games separate', async () => {
  await manager.start('elden-ring', prepare)
  await expect(manager.start('elden-ring', prepare)).rejects.toThrow()
  expect(await manager.read('nightreign')).toBeNull()
  expect((await manager.read('elden-ring'))?.state).toBe('running')
})
it('restores the last log after restart without inventing a live process', async () => {
  await manager.start('elden-ring', prepare)
  const restarted = new LaunchLogManager(root)
  expect((await restarted.read('elden-ring'))?.state).toBe('untracked')
  child.emit('close', 0, null)
  await manager.read('elden-ring')
  expect((await restarted.read('elden-ring'))?.state).toBe('exited')
})
it('bounds log preview and rejects forged persisted paths', async () => {
  await manager.start('elden-ring', prepare)
  const first = await manager.read('elden-ring')
  await fs.appendFile(first!.logPath, 'x'.repeat(100000))
  const large = await manager.read('elden-ring')
  expect(large?.truncated).toBe(true)
  expect(large!.text.length).toBeLessThanOrEqual(65536)
  await fs.writeJson(path.join(path.dirname(first!.logPath), 'latest.json'), { ...first, logName: '../outside.log' })
  await expect(new LaunchLogManager(root).read('elden-ring')).rejects.toThrow()
})

it('restores the newest run when launching again immediately after exit', async () => {
  await manager.start('elden-ring', prepare)
  const first = await manager.read('elden-ring')
  child.emit('close', 0, null)
  await manager.start('elden-ring', prepare)
  const second = await manager.read('elden-ring')
  expect(second?.runId).not.toBe(first?.runId)
  expect(await new LaunchLogManager(root).read('elden-ring')).toMatchObject({ runId: second?.runId, state: 'untracked' })
})


it('clears only viewed bytes while preserving disk output and subsequent runs', async () => {
  await manager.start('elden-ring', prepare)
  const first = (await manager.read('elden-ring'))!
  const cursor = { runId: first.runId, offset: first.outputBytes! }
  expect((await manager.read('elden-ring', cursor))?.text).toBe('')
  await fs.appendFile(first.logPath, 'new warning\n')
  expect((await manager.read('elden-ring', cursor))?.text).toBe('new warning\n')
  expect((await manager.read('elden-ring'))?.text).toContain('ME3 output')
  child.emit('close', 0, null)
  await manager.start('elden-ring', prepare)
  expect((await manager.read('elden-ring', cursor))?.text).toContain('ME3 output')
})

it('validates clear cursors and recovers from a truncated log', async () => {
  await manager.start('elden-ring', async () => ({ ...await prepare(), args: ['launch', '-p', 'sample.me3'], presetName: 'A+B' }))
  const first = (await manager.read('elden-ring'))!
  expect(first).toMatchObject({ profilePath: 'sample.me3', presetName: 'A+B' })
  await expect(manager.read('elden-ring', { runId: first.runId, offset: -1 })).rejects.toThrow('Invalid log cursor')
  await fs.writeFile(first.logPath, 'rotated output')
  expect((await manager.read('elden-ring', { runId: first.runId, offset: first.outputBytes! }))?.text).toBe('rotated output')
})
