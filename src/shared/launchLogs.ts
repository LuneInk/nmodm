import type { GameId } from './games'
export type LaunchState = 'preparing' | 'running' | 'exited' | 'failed' | 'untracked'
export interface LaunchLogCursor {
  runId: string
  offset: number
}
export interface LaunchLog {
  canStop?: boolean
  stoppedByUser?: boolean
  engine?: 'me3' | 'yafsml'
  outputBytes?: number
  profilePath?: string
  presetName?: string
  runId: string
  gameId: GameId
  state: LaunchState
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  error: string | null
  logPath: string
  text: string
  truncated: boolean
}
