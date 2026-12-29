import * as fs from 'fs-extra'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'child_process'
import { gameDefinition, GameId } from '../../shared/games'
import type { LaunchLog, LaunchLogCursor } from '../../shared/launchLogs'
import { writeFileAtomically } from './configFiles'

export interface LaunchCommand { executable: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv; presetName?: string }
type Session = Omit<LaunchLog, 'text' | 'truncated'> & { logName: string; pending: Promise<void> }
const active = (session: Pick<LaunchLog, 'state'>) => session.state === 'running' || session.state === 'preparing'

/** Child stdout/stderr go directly to a file, so closing the manager cannot break a pipe used by ME3. */
export class LaunchLogManager {
  private sessions = new Map<GameId, Session>()
  constructor(private root: string, private spawnProcess: typeof spawn = spawn) {}
  private directory(id: GameId) { return path.join(this.root, 'Logs', 'launch', gameDefinition(id).id) }
  private persist(session: Session): Promise<void> {
    const { pending: _pending, ...data } = session
    session.pending = session.pending.then(() => writeFileAtomically(path.join(this.directory(session.gameId), 'latest.json'), JSON.stringify(data, null, 2)))
    return session.pending
  }
  private finish(session: Session, code: number | null, error: string | null): Promise<void> {
    if (!active(session)) return session.pending
    session.state = error || code !== 0 ? 'failed' : 'exited'
    session.exitCode = code; session.error = error; session.endedAt = new Date().toISOString()
    session.pending = session.pending.then(() => fs.appendFile(session.logPath, `\n[Nmodm] ${session.state}; exit=${code ?? 'unknown'}${error ? `; ${error}` : ''}\n`))
    return this.persist(session)
  }
  async start(id: GameId, prepare: () => Promise<LaunchCommand>): Promise<void> {
    gameDefinition(id)
    const previous = this.sessions.get(id)
    if (previous && active(previous)) throw new Error('ME3 is still running for this game; check its log before launching again')
    const runId = randomUUID(), startedAt = new Date().toISOString()
    const logName = `${startedAt.replace(/[:.]/g, '-')}-${runId}.log`
    const session: Session = { runId, gameId: id, startedAt, endedAt: null, state: 'preparing', exitCode: null, error: null, logName, logPath: path.join(this.directory(id), logName), pending: Promise.resolve() }
    this.sessions.set(id, session)
    try {
      // Reserve this run before waiting, but let the previous index write finish first.
      if (previous) await previous.pending.catch(() => {})
      await fs.ensureDir(this.directory(id))
      await fs.writeFile(session.logPath, `[Nmodm] ${startedAt} ${id}\n[Nmodm] Preparing launch\n`, { flag: 'wx' })
      await this.persist(session)
      const command = await prepare()
      session.presetName = command.presetName
      const profileIndex = command.args.indexOf('-p')
      session.profilePath = profileIndex >= 0 ? command.args[profileIndex + 1] : undefined
      await fs.appendFile(session.logPath, `[Nmodm] executable=${command.executable}\n[Nmodm] args=${JSON.stringify(command.args)}\n[Nmodm] cwd=${command.cwd}\n\n`)
      const fd = fs.openSync(session.logPath, 'a')
      try {
        const child = this.spawnProcess(command.executable, command.args, {
          cwd: command.cwd, env: { ...(command.env || process.env), NO_COLOR: '1' },
          shell: false, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
        })
        child.once('close', (code, signal) => { void this.finish(session, code, signal ? `ME3 terminated (${signal})` : code !== 0 ? `ME3 exited with code ${code ?? 'unknown'}` : null).catch(error => { session.error = String(error) }) })
        await new Promise<void>((resolve, reject) => {
          child.once('error', error => { void this.finish(session, null, error.message).catch(() => {}); reject(error) })
          child.once('spawn', () => {
            child.unref()
            if (session.state === 'preparing') {
              session.state = 'running'
              void this.persist(session).then(resolve, reject)
            } else resolve()
          })
        })
      } finally { fs.closeSync(fd) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try { await this.finish(session, null, message) } catch { session.state = 'failed'; session.error = message }
      throw error
    }
  }
  async read(id: GameId, cursor?: LaunchLogCursor): Promise<LaunchLog | null> {
    gameDefinition(id)
    if (cursor && (typeof cursor.runId !== 'string' || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0)) throw new Error('Invalid log cursor')
    let session = this.sessions.get(id)
    if (session) await session.pending
    else {
      let saved: any
      try { saved = await fs.readJson(path.join(this.directory(id), 'latest.json')) }
      catch (error: any) { if (error.code === 'ENOENT') return null; throw error }
      if (saved?.gameId !== id || typeof saved.logName !== 'string' || !/^\d{4}-[\dT-]+Z-[a-f0-9-]{36}\.log$/.test(saved.logName) || !['preparing', 'running', 'failed', 'exited'].includes(saved.state)) throw new Error('Invalid launch log index; original file preserved')
      session = { ...saved, logPath: path.join(this.directory(id), saved.logName), pending: Promise.resolve() }
      if (active(session!)) session!.state = 'untracked'
    }
    const record = session!
    let text = '', truncated = false, outputBytes = 0
    const handle = await fs.open(record.logPath, 'r')
    try {
      const stat = await fs.fstat(handle)
      const cleared = cursor?.runId === record.runId && cursor.offset <= stat.size ? cursor.offset : 0
      const start = Math.max(cleared, stat.size - 65536)
      const size = stat.size - start, buffer = Buffer.alloc(size)
      const result = await fs.read(handle, buffer, 0, size, start)
      outputBytes = start + result.bytesRead
      text = buffer.subarray(0, result.bytesRead).toString('utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      truncated = start > cleared
    } finally { await fs.close(handle) }
    const { pending: _pending, logName: _name, ...data } = record
    return { ...data, text, truncated, outputBytes }
  }
}
