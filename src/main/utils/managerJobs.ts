import { AsyncLocalStorage } from 'node:async_hooks'
import type { GameId } from '../../shared/games'
import type { JobPhase, JobView } from '../../shared/managerJobs'
import { currentGameId } from './gameContext'

interface Job {
  game: GameId
  token: string
  controller: AbortController
  view: JobView
  owner: unknown
  answer?: (index: number) => void
}
const running = new Map<GameId, Job>()
const context = new AsyncLocalStorage<Job>()
let serial = 0
export const currentJob = () => context.getStore()
export async function runJob<T>(token: unknown, owner: unknown, work: () => Promise<T>) {
  const game = currentGameId()
  if (typeof token !== 'string' || !/^[\w-]{8,72}$/.test(token) || running.has(game))
    throw Error('Invalid or busy task')
  const job: Job = {
    game,
    token,
    owner,
    controller: new AbortController(),
    view: { phase: 'prepare', name: '', done: 0, total: 0, cancellable: true },
  }
  running.set(game, job)
  try {
    return await context.run(job, work)
  } finally {
    job.answer?.(-1)
    running.delete(game)
  }
}
/** Bypass the serial operation queue only for control of an already-owned task. */
export function controlJob(
  game: GameId,
  token: unknown,
  owner: unknown,
  action: unknown,
  id?: unknown,
  value?: unknown
) {
  const job = running.get(game)
  if (!job || job.token !== token || owner !== job.owner) return null
  if (action === 'cancel' && job.view.cancellable) {
    job.controller.abort(Error('Cancelled / 已取消'))
    job.answer?.(-1)
  } else if (action === 'answer') {
    const q = job.view.question
    if (
      !q ||
      q.id !== id ||
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < -1 ||
      value >= q.choices.length
    )
      throw Error('Expired choice')
    job.answer?.(value)
  }
  return { ...job.view }
}
export function progress(phase: JobPhase, name = '', done = 0, total = 0) {
  const job = currentJob()
  if (!job) return
  job.controller.signal.throwIfAborted()
  job.view = { phase, name, done, total, cancellable: phase !== 'commit' }
}
export function askJob(title: string, detail: string, choices: string[], dangerous = false): Promise<number> {
  const job = currentJob()
  if (!job || job.answer || !choices.length || choices.length > 200) throw Error('Invalid task question')
  job.controller.signal.throwIfAborted()
  job.view.question = { id: ++serial, title, detail, choices, dangerous }
  return new Promise((resolve) => {
    const timer = setTimeout(() => job.answer?.(-1), 10 * 60 * 1000)
    job.answer = (index) => {
      clearTimeout(timer)
      delete job.answer
      delete job.view.question
      resolve(index)
    }
  })
}
