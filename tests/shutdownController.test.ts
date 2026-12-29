import { describe, it, expect, vi } from 'vitest'
import { createShutdownController } from '../src/main/utils/shutdownController'
const setup = () => {
  const deps = {
    running: vi.fn(async () => true), lan: vi.fn(async () => false), confirm: vi.fn(async (_text: string) => true),
    stop: vi.fn(async () => ({ success: true } as { success: boolean; error?: string })),
    report: vi.fn(), destroy: vi.fn(), quit: vi.fn(), release: vi.fn(),
    blockStarts: vi.fn(() => deps.release),
  }
  return { deps, controller: createShutdownController(deps), event: { preventDefault: vi.fn() } }
}
describe('窗口和应用退出', () => {
  it('异步查询前立即阻止默认关闭，等待停止确认后才退出', async () => {
    const { deps, controller, event } = setup()
    let finish!: (result: { success: boolean }) => void
    deps.stop.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const closing = controller.requestClose(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(deps.stop).toHaveBeenCalledOnce())
    expect(deps.destroy).not.toHaveBeenCalled()
    expect(controller.approved).toBe(false)
    finish({ success: true }); await closing
    expect(controller.approved).toBe(true)
    expect(deps.destroy).toHaveBeenCalledOnce(); expect(deps.quit).toHaveBeenCalledOnce()
    expect(deps.release).not.toHaveBeenCalled()
  })
  it('停止失败保留窗口，允许再次尝试', async () => {
    const { deps, controller, event } = setup()
    deps.stop.mockResolvedValueOnce({ success: false, error: 'Kill denied' })
    await controller.requestClose(event)
    expect(deps.report).toHaveBeenCalledWith('Kill denied')
    expect(deps.destroy).not.toHaveBeenCalled(); expect(controller.approved).toBe(false)
    expect(deps.release).toHaveBeenCalledOnce()
    await controller.requestClose(event)
    expect(controller.approved).toBe(true)
  })
  it('状态查询失败不关闭且不请求终止', async () => {
    const { deps, controller, event } = setup()
    deps.running.mockRejectedValue(Error('Query denied'))
    await controller.requestClose(event)
    expect(deps.report).toHaveBeenCalledWith('Query denied')
    expect(deps.stop).not.toHaveBeenCalled(); expect(deps.destroy).not.toHaveBeenCalled()
  })
  it('取消 LAN 确认不停止或关闭', async () => {
    const { deps, controller, event } = setup()
    deps.running.mockResolvedValue(false); deps.lan.mockResolvedValue(true); deps.confirm.mockResolvedValue(false)
    await controller.requestClose(event)
    expect(deps.confirm).toHaveBeenCalled(); expect(deps.stop).not.toHaveBeenCalled(); expect(deps.destroy).not.toHaveBeenCalled()
    expect(deps.release).toHaveBeenCalledOnce()
  })
  it('重复关闭请求不重复弹窗或终止', async () => {
    const { deps, controller, event } = setup()
    await Promise.all([controller.requestClose(event), controller.requestClose(event)])
    expect(deps.confirm).toHaveBeenCalledOnce(); expect(deps.stop).toHaveBeenCalledOnce()
  })
})
