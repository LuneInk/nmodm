import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'

const state = vi.hoisted(() => ({ queries: [] as Array<string | Error>, commands: [] as string[], killError: false }))
vi.mock('child_process', async () => {
  const { promisify } = await import('node:util')
  return { exec: Object.assign(vi.fn(), { [promisify.custom]: async (cmd: string) => {
    state.commands.push(cmd)
    if (cmd.startsWith('tasklist')) {
      const result = state.queries.shift()
      if (result instanceof Error) throw result
      if (result === undefined) throw Error('Unexpected extra query')
      return { stdout: result, stderr: '' }
    }
    if (cmd.startsWith('taskkill')) {
      if (state.killError) throw Error('Access is denied')
      return { stdout: '', stderr: '' }
    }
    throw Error('Unexpected process command')
  } }) }
})
import { cleanupGameProcesses, getRunningGameProcesses } from '../src/main/utils/processCleaner'
const none = '"other.exe","99","Console","1","1 K"'
const target = '"easytier-core.exe","123","Console","1","1 K"'
beforeEach(() => {
  state.commands = []; state.queries = []; state.killError = false
  const timer = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms: number, ...args: any[]) => timer(fn, ms === 2000 || ms === 250 ? 0 : ms, ...args)) as typeof setTimeout)
})
afterEach(() => vi.restoreAllMocks())
describe('首页进程清理', () => {
  it('查询失败返回失败，不报告没有运行进程', async () => {
    state.queries = [Error('tasklist denied')]
    expect(await cleanupGameProcesses()).toMatchObject({ success: false, killed: [], error: expect.stringContaining('denied') })
    expect(state.commands.filter(c => c.startsWith('taskkill'))).toEqual([])
  })
  it('独立查询接口保留错误', async () => {
    state.queries = [Error('tasklist denied')]
    await expect(getRunningGameProcesses()).rejects.toThrow('denied')
  })
  it('查询成功但没有目标才返回无进程', async () => {
    state.queries = [none, none, none]
    expect(await cleanupGameProcesses()).toMatchObject({ success: true, killed: [] })
    expect(state.commands.filter(c => c.startsWith('taskkill'))).toEqual([])
  })
  it('权限拒绝且仍存活，整体返回失败', async () => {
    state.queries = [target, target, target]; state.killError = true
    expect(await cleanupGameProcesses()).toMatchObject({ success: false, killed: [], details: expect.arrayContaining([expect.objectContaining({ status: 'access_denied' })]) })
  })
  it('强杀命令成功但目标仍存活不能报告成功', async () => {
    state.queries = [target, target, target]
    expect(await cleanupGameProcesses()).toMatchObject({ success: false, killed: [] })
  })
  it('确认退出后报告成功，并按初始 PID 清理', async () => {
    state.queries = [target, none, none]
    expect(await cleanupGameProcesses()).toMatchObject({ success: true, killed: ['easytier-core.exe'] })
    expect(state.commands.filter(c => c.startsWith('taskkill'))).toEqual(['taskkill /PID 123 /T'])
  })
  it('强杀后查询失败不推定成功', async () => {
    state.queries = [target, target, Error('final query denied')]
    expect(await cleanupGameProcesses()).toMatchObject({ success: false, killed: [], error: expect.stringContaining('denied') })
  })
  it('部分退出保留成功明细，同时反馈失败目标', async () => {
    const second = '"me3.exe","124","Console","1","1 K"'
    state.queries = [target + '\n' + second, second, second]
    const result = await cleanupGameProcesses()
    expect(result.success).toBe(false)
    expect(result.killed).toEqual(['easytier-core.exe'])
    expect(result.error).toContain('me3.exe')
  })
})
