import { AsyncLocalStorage } from 'node:async_hooks'
import { gameDefinition, GameId } from '../../shared/games'

const context = new AsyncLocalStorage<GameId>()
const operations = new Map<GameId, Promise<unknown>>()
/** Keep each scoped scan/edit/launch complete before starting another operation. */
export function serializeGameOperation<T>(id: GameId, work: () => Promise<T>): Promise<T> {
  const result = (operations.get(id) || Promise.resolve()).then(work)
  operations.set(id, result.catch(() => {}))
  return result
}
export const currentGameId = (): GameId => context.getStore() || 'nightreign'
/** An immutable request scope, never a mutable global selected game. */
export function runForGame<T>(id: unknown, work: () => T): T {
  return context.run(gameDefinition(id).id, work)
}
