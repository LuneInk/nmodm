import type { ChildProcess } from 'child_process'
interface Launch { executable: string; args: string[]; cwd: string }
interface Actions { prepare(game: string): Promise<Launch>; spawn(launch: Launch): ChildProcess; waitReady(child: ChildProcess, launch: Launch): Promise<void>; stop(child: ChildProcess): Promise<void>; setActive(active: boolean): Promise<void> }
type Result = { success: boolean; error?: string }
export class EslSession {
  private child: ChildProcess | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private blocked = 0
  private starting = 0
  private ready = false
  constructor(private actions: Actions) {}
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work)
    this.queue = result.catch(() => {})
    return result
  }
  running() { return !!this.child || this.starting > 0 }
  active() { return !!this.child && this.ready }
  blockStarts() { this.blocked++; return () => { this.blocked-- } }
  start(game: string): Promise<Result> {
    if (this.blocked) return Promise.resolve({ success: false, error: '正在退出，请稍后再启动联机' })
    this.starting++
    return this.serial(async () => {
      if (this.child) return this.ready ? { success: true } : { success: false, error: '请先关闭未就绪的联机客户端后重试' }
      try {
        const launch = await this.actions.prepare(game)
        const child = this.actions.spawn(launch)
        this.child = child
        child.once('exit', () => {
          if (this.child !== child) return
          this.child = null
          this.ready = false
          void this.serial(async () => { if (!this.child) await this.actions.setActive(false) }).catch(() => {})
        })
        await new Promise<void>((resolve, reject) => {
          child.once('spawn', resolve)
          child.once('error', reject)
          child.once('exit', () => reject(Error('联机客户端已退出')))
        })
        await this.actions.waitReady(child, launch)
        if (this.child !== child) throw Error('联机客户端已退出')
        await this.actions.setActive(true)
        this.ready = true
        return { success: true }
      } catch (error) {
        this.ready = false
        if (this.child?.pid) {
          try { await this.actions.stop(this.child) } catch { /* Retain ownership for a later stop attempt. */ }
        } else this.child = null
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }).finally(() => { this.starting-- })
  }
  stop(): Promise<Result> {
    return this.serial(async () => {
      try {
        if (!this.child) return { success: true }
        await this.actions.stop(this.child)
        this.child = null
        this.ready = false
        await this.actions.setActive(false)
        return { success: true }
      } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) } }
    })
  }
}
