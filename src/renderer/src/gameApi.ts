import { GAME_METHOD_CHANNELS } from '../../shared/gameApi'
import type { GameId } from '../../shared/games'
import type { ElectronAPI } from './types'

/** Capture the page's game ID, including timers and asynchronous continuations. */
export function gameApi(id: GameId): ElectronAPI {
  const api = window.electronAPI
  const scoped = Object.fromEntries(Object.entries(GAME_METHOD_CHANNELS).map(([method, channel]) => [method, (...args: unknown[]) => api.invokeGame(id, channel, args)]))
  return { ...api, ...scoped, quickLaunch: () => api.invokeGame(id, 'game:launch', []) }
}
