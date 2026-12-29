import { createContext, lazy, Suspense, useCallback, useContext, useRef, useState, type ReactNode } from 'react'
import { useDesktopLayout } from './useDesktopLayout'
import { useTranslation } from 'react-i18next'
import { LoaderCircle } from 'lucide-react'
import { prettySize } from '../components/library/model'
import type { GameId } from '../../../shared/games'
import type { DependencyNode } from '../../../shared/diagnostics'
import { isJobCancellation, type JobView, type InstallDecision } from '../../../shared/managerJobs'
import { Button, Modal, useUI } from '../components/UI'

export const invoke = async <T,>(game: GameId, channel: string, ...args: unknown[]): Promise<T> => {
  const response = await window.electronAPI.invokeGame(game, channel, args)
  if (!response?.success) throw Error(response?.error || response?.message || 'Operation failed')
  return response.data
}
export const manager = <T,>(game: GameId, ...args: unknown[]) => invoke<T>(game, 'game:manager', ...args)
export const library = <T,>(game: GameId, ...args: unknown[]) => invoke<T>(game, 'game:library', ...args)
export type ProfileLink = {
  profileId: string
  tab?: 'options' | 'required'
  requirement?: { id: string; hint: string }
}
export type ModFilterLink = 'activePackages' | 'activeNatives' | 'missing' | 'updates'
export type SettingsSection = 'appearance' | 'general' | 'game' | 'engines' | 'updates' | 'help'
export type ResourceLink = { resource: 'backups' | 'downloads'; name?: string }
export type PageLink =
  | ProfileLink
  | ResourceLink
  | { section: SettingsSection }
  | { modFilter: ModFilterLink }
  | { installed: string }
  | { graphKind: DependencyNode['kind'] }
  | { focusEngine: true }
  | { source: 'local' | 'nexus' | 'community'; refresh?: boolean }
  | { gameSetup: true }
  | { presetId: string }
  | { dropFiles: string[] }
export type PageProps = {
  dropFiles?: string[]
  presetId?: string
  focusEngine?: boolean
  settingsSection?: SettingsSection
  resourceLink?: ResourceLink
  installed?: string
  modFilter?: ModFilterLink
  graphKind?: DependencyNode['kind']
  profileLink?: ProfileLink
  gameId: GameId
  onBusyChange: (value: boolean) => void
  onNavigate: (tab: string, link?: PageLink) => void
}

export function useOperation(onBusyChange?: (state: boolean) => void) {
  const [busy, setBusy] = useState(false)
  const locked = useRef(false)
  const ui = useUI()
  const run = async <T,>(action: () => Promise<T>, done?: string): Promise<T | undefined> => {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    onBusyChange?.(true)
    try {
      const value = await action()
      if (done && value !== null && value !== false) ui.toast(done)
      return value
    } catch (error) {
      ui.fail(error)
    } finally {
      locked.current = false
      setBusy(false)
      onBusyChange?.(false)
    }
  }
  return { run, busy }
}

export type LeaveGuard = () => Promise<boolean>
const GuardContext = createContext<{ register: (guard: LeaveGuard) => () => void }>({ register: () => () => {} })
export const LeaveProvider = GuardContext.Provider
export function useLeaveGuard(dirty: boolean, custom?: LeaveGuard) {
  const { register } = useContext(GuardContext)
  const ui = useUI()
  const { t } = useTranslation('desk')
  const guard = useRef<LeaveGuard>()
  guard.current =
    custom || (() => ui.ask({ title: t('leave'), detail: t('dirty'), danger: true, confirm: t('discard') }))
  useDesktopLayout(() => {
    if (dirty) return register(() => guard.current!())
  }, [dirty, register])
  return async () => !dirty || guard.current!()
}

const InstallReview = lazy(() => import('../components/vault/InstallReview'))

type JobFn = <T>(id: GameId, ...args: unknown[]) => Promise<T | null>
const TaskContext = createContext<JobFn>(async () => null)
export const useJob = () => useContext(TaskContext)
export function TaskProvider({ children, onBusy }: { children: ReactNode; onBusy: (busy: boolean) => void }) {
  const { t } = useTranslation('desk')
  const [task, setTask] = useState<JobView | null>(null)
  const current = useRef<{ token: string; game: GameId; prompting: boolean } | null>(null)
  const [waiting, setWaiting] = useState(false)
  const control = async (action: string, ...args: unknown[]) => {
    const active = current.current
    if (!active) return
    const data = await invoke<JobView | null>(active.game, 'game:job', action, active.token, ...args)
    if (active === current.current && data) {
      // A question is immutable until answered or cancelled. Avoid polling a
      // potentially large DLL list and overwriting the next prompt on reply.
      active.prompting = !!data.question
      setTask(data)
    }
  }
  const run = useCallback<JobFn>(
    async <T,>(game: GameId, ...args: unknown[]) => {
      if (current.current) throw Error('Task in progress')
      const token = crypto.randomUUID()
      const active = { game, token, prompting: false }
      current.current = active
      onBusy(true)
      setWaiting(false)
      let timer = 0
      const poll = async () => {
        if (current.current !== active) return
        try {
          if (!active.prompting) await control('poll')
        } catch {
          /* the initiating IPC reports errors */
        }
        if (current.current === active) timer = window.setTimeout(poll, 150)
      }
      timer = window.setTimeout(poll, 140)
      try {
        return await invoke<T | null>(game, 'game:job', 'run', token, ...args)
      } catch (error) {
        if (isJobCancellation(error)) return null
        throw error
      } finally {
        clearTimeout(timer)
        if (current.current === active) {
          current.current = null
          setTask(null)
          onBusy(false)
        }
      }
    },
    [onBusy],
  )
  const ui = useUI()
  const q = task?.question
  const questionKey = current.current?.token + '/' + q?.id
  const reply = (answer: number, decision?: InstallDecision, onError = ui.fail) => {
    if (waiting) return
    setWaiting(true)
    void control(answer < 0 ? 'cancel' : 'answer', q?.id, answer, ...(decision ? [decision] : []))
      .catch(onError)
      .finally(() => setWaiting(false))
  }
  const percent = task?.total ? Math.min(100, Math.floor((100 * task.done) / task.total)) : 0
  return (
    <TaskContext.Provider value={run}>
      {children}
      {q?.install ? (
        <Suspense fallback={null}>
          <InstallReview key={questionKey} preview={q.install} busy={waiting} reply={reply} />
        </Suspense>
      ) : (
        <Modal
          layer="task"
          title={q?.title || t('job.' + (task?.phase || 'prepare'))}
          open={!!task}
          onClose={() => reply(-1)}
          locked={waiting || !task?.cancellable}
          footer={
            <>
              <Button disabled={waiting || !task?.cancellable} onClick={() => reply(-1)}>
                {t('cancel')}
              </Button>
              {q?.choices.length === 1 && (
                <Button variant={q.dangerous ? 'danger' : 'primary'} disabled={waiting} onClick={() => reply(0)}>
                  {q.choices[0]}
                </Button>
              )}
            </>
          }
        >
          {q ? (
            <div className="ui-stack">
              <p className="ui-description">{q.detail}</p>
              {q.choices.length > 1 &&
                q.choices.map((text, index) => (
                  <Button
                    variant={index === 0 && !q.dangerous ? 'primary' : 'subtle'}
                    className="choice-button"
                    key={index}
                    disabled={waiting}
                    onClick={() => reply(index)}
                  >
                    {text}
                  </Button>
                ))}
            </div>
          ) : (
            <div className="ui-stack">
              <div className="ui-row">
                <LoaderCircle size={17} className="spin text-blue" />
                <span className="truncate">{task?.name || t('loading')}</span>
                {!!task?.total && <strong className="ml-auto">{percent}%</strong>}
              </div>
              <progress
                className="ui-progress"
                aria-label={t('job.' + (task?.phase || 'prepare'))}
                value={task?.total ? percent : undefined}
                max={100}
              />
              {task && task.total > 0 && ['copy', 'extract', 'download'].includes(task.phase) && (
                <span className="ui-muted transfer-size tabular-nums">
                  {prettySize(task.done)} / {prettySize(task.total)}
                </span>
              )}
            </div>
          )}
        </Modal>
      )}
    </TaskContext.Provider>
  )
}
