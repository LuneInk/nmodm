interface ShutdownActions {
  blockStarts(): () => void
  running(): Promise<boolean>
  lan(): Promise<boolean>
  confirm(message: string): Promise<boolean>
  stop(): Promise<{ success: boolean; error?: string; message?: string }>
  report(message: string): void
  destroy(): void
  quit(): void
}

/** Both window-close and before-quit must wait for the same decision. */
export function createShutdownController(actions: ShutdownActions) {
  let approved = false
  let pending = false
  return {
    get approved() { return approved },
    async requestClose(event: { preventDefault(): void }): Promise<void> {
      if (approved) return
      event.preventDefault()
      if (pending) return
      pending = true
      const release = actions.blockStarts()
      try {
        const [running, lan] = await Promise.all([actions.running(), actions.lan()])
        if (running || lan) {
          const text = [running ? 'EasyTier 虚拟网络正在运行，关闭会断开连接。' : '', lan ? '当前处于局域网联机模式，关闭可能影响游戏。' : '', '确定要关闭吗？'].filter(Boolean).join('\n\n')
          if (!(await actions.confirm(text))) return
        }
        // Recheck/stop even if the initial query found no process: a queued start
        // can finish while the user is answering the confirmation dialog.
        const result = await actions.stop()
        if (!result.success) throw new Error(result.error || result.message || 'EasyTier 停止失败')
        approved = true
        actions.destroy()
        actions.quit()
      } catch (error) {
        actions.report(error instanceof Error ? error.message : String(error))
      } finally { if (!approved) release(); pending = false }
    },
  }
}
