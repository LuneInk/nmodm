import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { Check, ChevronDown, ChevronUp, Square, TerminalSquare } from 'lucide-react'
import { Button, readableError } from './UI'
import { nativeDesktop } from '../platform'
import { gameName } from './GameSwitcher'
import { useTranslation } from 'react-i18next'
import type { GameId } from '../../../shared/games'
import type { LaunchLog, LaunchLogCursor } from '../../../shared/launchLogs'
import { monitorLaunchLog } from '../utils/launchLogMonitor'
import { logForClipboard } from '../../../shared/logPrivacy'

type View = { record: LaunchLog | null; cursor?: LaunchLogCursor; search: string }
const maxHeight = () =>
  Math.max(
    164,
    Math.min(window.innerHeight * 0.45 - 38, window.innerHeight <= 740 ? Infinity : window.innerHeight - 484),
  )
export default function LaunchLogPanel({
  gameId,
  page,
  onOverlay,
  onActivity,
}: {
  gameId: GameId
  page?: string
  onOverlay?: (value: boolean) => void
  onActivity?: (value: Pick<LaunchLog, 'gameId' | 'state'> | null) => void
}) {
  const { t } = useTranslation('common')
  const views = useRef<Partial<Record<GameId, View>>>({})
  const [, redraw] = useState(0)
  const view = (views.current[gameId] ||= { record: null, search: '' })
  const record = view.record
  const engine = record?.engine === 'yafsml' ? 'YAFSML' : record?.engine === 'me3' ? 'ME3' : ''
  const state = record?.state
  useEffect(() => {
    onActivity?.(state ? { gameId, state } : null)
  }, [gameId, state, onActivity])
  const [expanded, setExpanded] = useState(false)
  const [height, setHeight] = useState(220)
  const [short, setShort] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const overlay = short && expanded
  useEffect(() => {
    setExpanded(false)
  }, [gameId, page])
  useEffect(() => {
    onOverlay?.(overlay)
    if (!expanded) return
    const key = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        document.querySelector('[role="dialog"],[role="listbox"],[role="menu"]')
      )
        return
      event.preventDefault()
      setExpanded(false)
      trigger.current?.focus({ preventScroll: true })
    }
    if (overlay && !document.querySelector('[role="dialog"]')) trigger.current?.focus({ preventScroll: true })
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('keydown', key)
      onOverlay?.(false)
    }
  }, [overlay, expanded, onOverlay])
  const [resizing, setResizing] = useState(false)
  const [autoScroll, setAutoScroll] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const stopping = useRef(false)
  const [stop, setStop] = useState<{ runId: string; pending?: boolean; message?: string; error?: string }>()
  const feedback = stop && stop.runId === record?.runId ? stop : undefined
  const stopped = record?.state === 'exited' && record.stoppedByUser === true
  const canStop = nativeDesktop && !error && record?.gameId === gameId && record.state === 'running' && record.canStop === true
  const output = useRef<HTMLDivElement>(null)
  const drag = useRef<{ y: number; height: number; pointerId: number } | null>(null)
  const panel = useRef<HTMLDivElement>(null)
  const seen = useRef<Partial<Record<GameId, string>>>({})
  const monitor = useRef<ReturnType<typeof monitorLaunchLog> | null>(null)
  useEffect(() => {
    let alive = true
    setError('')
    setNotice('')
    const current = views.current[gameId]!
    const read = async () => {
      const cursor = current.cursor
      try {
        const result = await window.electronAPI.getLaunchLog(gameId, cursor)
        if (!alive || cursor !== current.cursor) return
        if (!result.success) throw new Error(result.error)
        current.record = result.data || null
        setError('')
        redraw((n) => n + 1)
        const next = current.record
        if (next && seen.current[gameId] !== next.runId && ['failed', 'running', 'preparing'].includes(next.state)) {
          seen.current[gameId] = next.runId
          setExpanded(true)
        }
      } catch (e) {
        if (alive) setError(readableError(e))
      }
    }
    const log = monitorLaunchLog(
      read,
      () => current.record?.state === 'preparing' || current.record?.state === 'running',
    )
    monitor.current = log
    const visibility = () => log.setHidden(document.hidden)
    visibility()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('refresh-launch-log', log.refresh)
    return () => {
      window.removeEventListener('refresh-launch-log', log.refresh)
      document.removeEventListener('visibilitychange', visibility)
      alive = false
      log.dispose()
      monitor.current = null
    }
  }, [gameId])
  useEffect(() => {
    monitor.current?.setOpen(expanded)
  }, [expanded, gameId])
  const lines = (record?.text || '')
    .split('\n')
    .filter((line) => line.toLowerCase().includes(view.search.toLowerCase()))
  const visible = lines.join('\n')
  useEffect(() => {
    if (autoScroll && expanded && output.current) output.current.scrollTop = output.current.scrollHeight
  }, [visible, autoScroll, expanded, gameId])
  const open = async (folder: boolean) => {
    try {
      const result = await window.electronAPI.openLaunchLog(gameId, folder)
      if (!result.success) throw new Error(result.error)
    } catch (e) {
      setNotice(readableError(e))
    }
  }
  const stopLoader = async () => {
    if (!canStop || !record || stopping.current || feedback?.message) return
    const { runId } = record
    const current = monitor.current
    stopping.current = true
    setStop({ runId, pending: true })
    try {
      // The host verifies this exact launch and shows a native confirmation.
      const result = await window.electronAPI.cleanupProcesses(gameId, runId)
      if (result.cancelled) setStop(undefined)
      else if (!result.success) throw Error(result.error || result.message || t('launchLog.stopFailed'))
      else setStop({ runId, message: result.message })
    } catch (e) {
      setStop({ runId, error: readableError(e) })
    } finally {
      stopping.current = false
      void current?.refresh()
    }
  }
  const resize = (value: number) => setHeight(Math.max(164, Math.min(maxHeight(), value)))
  useEffect(() => {
    const clamp = () => {
      setShort(window.innerHeight <= 740)
      setHeight((old) => Math.max(164, Math.min(maxHeight(), old)))
    }
    clamp()
    const show = () => setExpanded(true)
    window.addEventListener('resize', clamp)
    window.addEventListener('show-launch-log', show)
    return () => {
      window.removeEventListener('resize', clamp)
      window.removeEventListener('show-launch-log', show)
    }
  }, [])
  const finishResize = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null
    setResizing(false)
  }
  return (
    <>
      {overlay && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('desk:close')}
          className="console-backdrop"
          onClick={() => setExpanded(false)}
        />
      )}
      <section
        data-overlay={overlay}
        aria-label={t('launchLog.title')}
        data-expanded={expanded}
        className="runtime-console shrink-0"
      >
        {expanded && (
          <div
            role="separator"
            aria-label={t('launchLog.resize')}
            aria-orientation="horizontal"
            aria-valuenow={Math.round(height)}
            aria-valuemin={164}
            aria-valuemax={Math.round(maxHeight())}
            tabIndex={0}
            className="h-1.5 cursor-row-resize bg-white/5 hover:bg-blue/40 focus:bg-blue/40 outline-none touch-none"
            onPointerDown={(e) => {
              if (e.button !== 0 || drag.current) return
              e.preventDefault()
              e.currentTarget.focus()
              const visibleHeight = panel.current?.getBoundingClientRect().height ?? height
              drag.current = { y: e.clientY, height: visibleHeight, pointerId: e.pointerId }
              setHeight(visibleHeight)
              setResizing(true)
              e.currentTarget.setPointerCapture(e.pointerId)
            }}
            onPointerMove={(e) => {
              if (drag.current?.pointerId === e.pointerId) resize(drag.current.height + drag.current.y - e.clientY)
            }}
            onPointerUp={(e) => {
              finishResize(e)
              if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
            }}
            onPointerCancel={finishResize}
            onLostPointerCapture={finishResize}
            onKeyDown={(e) => {
              if (['ArrowUp', 'ArrowDown'].includes(e.key)) {
                e.preventDefault()
                resize(height + (e.key === 'ArrowUp' ? 24 : -24))
              }
            }}
          />
        )}
        <button
          ref={trigger}
          className="console-status"
          aria-expanded={expanded}
          aria-controls="runtime-console"
          onClick={() => setExpanded((v) => !v)}
        >
          <TerminalSquare size={15} />
          <span>{t('launchLog.title')}</span>
          <span className="console-sep" />
          <span className="truncate max-w-[300px]">{gameName(gameId)}</span>
          <span className="console-sep console-record-sep" />
          <span role="status" className={record?.state === 'failed' ? 'text-red' : 'text-subtext1'}>
            {engine && engine + ' · '}
            {t(stopped ? 'launchLog.stopped' : `launchLog.${record?.state || 'idle'}`)}
          </span>
          <span className="ml-auto">{expanded ? <ChevronDown size={15} /> : <ChevronUp size={15} />}</span>
        </button>
        <div
          ref={panel}
          id="runtime-console"
          aria-hidden={!expanded}
          {...(!expanded ? { inert: '' } : {})}
          data-resizing={resizing}
          style={{ height: expanded ? height : 0, maxHeight: 'calc(45vh - 38px)' }}
          className="runtime-console-body px-5 overflow-hidden"
        >
          <div className="console-content flex h-full min-h-0 flex-col gap-2 pt-2 pb-3 overflow-y-auto">
            {record && (
              <div className="text-xs text-subtext1 truncate shrink-0" title={record.profilePath}>
                {new Date(record.startedAt).toLocaleString()} · {t('launchLog.exitCode')}: {record.exitCode ?? '—'}
                {record.presetName && ` · ${record.presetName}`}
                {record.profilePath && ` · ${record.profilePath}`}
              </div>
            )}
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <input
                aria-label={t('launchLog.search')}
                placeholder={t('launchLog.search')}
                value={view.search}
                onChange={(e) => {
                  view.search = e.target.value
                  redraw((n) => n + 1)
                }}
                className="ui-input log-filter"
              />
              <Button
                small
                icon={autoScroll ? Check : undefined}
                aria-pressed={autoScroll}
                onClick={() => setAutoScroll((v) => !v)}
              >
                {t('launchLog.autoScroll')}
              </Button>
              <Button
                small
                disabled={!visible.trim()}
                onClick={() => {
                  void navigator.clipboard.writeText(logForClipboard(visible, t('launchLog.hidden'))).then(
                    () => setNotice(t('launchLog.copied')),
                    (e) => setNotice(readableError(e)),
                  )
                }}
              >
                {t('launchLog.copy')}
              </Button>
              <Button
                small
                disabled={!record || record.outputBytes === undefined}
                onClick={() => {
                  view.cursor = { runId: record!.runId, offset: record!.outputBytes! }
                  view.record = { ...record!, text: '', truncated: false }
                  setNotice(t('launchLog.cleared'))
                  redraw((n) => n + 1)
                }}
              >
                {t('launchLog.clear')}
              </Button>
              <Button small disabled={!record} onClick={() => void open(false)}>
                {t('launchLog.openFile')}
              </Button>
              <Button small disabled={!record} onClick={() => void open(true)}>
                {t('launchLog.openFolder')}
              </Button>
              {canStop && !feedback?.message && (
                <Button
                  small
                  icon={Square}
                  variant="danger"
                  loading={feedback?.pending}
                  title={t('launchLog.stopHint')}
                  onClick={() => void stopLoader()}
                >
                  {t('launchLog.stopLoader')}
                </Button>
              )}
            </div>
            <p className="text-[11px] text-subtext0">
              {t(record?.state === 'untracked' ? 'launchLog.untrackedHint' : 'launchLog.sources')}
              {canStop && ' ' + t('launchLog.stopHint')}
            </p>
            {feedback?.message && <p role="status" className="text-xs text-subtext1">{feedback.message}</p>}
            {feedback?.error && <p role="alert" className="text-xs text-red">{feedback.error}</p>}
            {(error || record?.error) && (
              <p role="alert" className="text-xs text-red break-all">
                {error || record?.error}
              </p>
            )}
            {notice && (
              <p role="status" className="text-xs text-subtext1">
                {notice}
              </p>
            )}
            {record?.truncated && <p className="text-xs text-yellow">{t('launchLog.tail')}</p>}
            <div
              ref={output}
              aria-label={t('launchLog.output')}
              tabIndex={0}
              onScroll={(e) => {
                const el = e.currentTarget
                if (el.scrollHeight - el.scrollTop - el.clientHeight > 24) setAutoScroll(false)
              }}
              className="console-output flex-1 overflow-auto rounded bg-base p-3 text-xs whitespace-pre-wrap break-all font-mono"
            >
              {visible.trim() ? (
                lines.map((line, index) => (
                  <div
                    key={index}
                    className={
                      /\b(error|failed|fatal|panic)\b/i.test(line)
                        ? 'text-red'
                        : /\b(warn|warning)\b/i.test(line)
                          ? 'text-yellow'
                          : line.startsWith('[Nmodm]')
                            ? 'text-[#92baff]'
                            : 'text-subtext0'
                    }
                  >
                    {line || '\u00a0'}
                  </div>
                ))
              ) : (
                <span className="text-subtext0">{t(view.search ? 'launchLog.noMatches' : 'launchLog.empty')}</span>
              )}
            </div>
          </div>
        </div>
      </section>
    </>
  )
}
