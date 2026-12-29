import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { DownloadProgress } from '../types'
import { Button } from './UI'
import StatusMessage from './StatusMessage'

type Action = 'refresh' | 'download' | 'apply' | 'remove' | 'repair' | 'restore'
type Result = { success: boolean; message?: string; error?: string }
type Snapshot = {
  info: Awaited<ReturnType<Window['electronAPI']['getGameInfo']>>
  bundle: Awaited<ReturnType<Window['electronAPI']['getOnlineFixStatus']>>
  applied: Awaited<ReturnType<Window['electronAPI']['getCrackStatus']>>
}

export default function OnlineFixPanel({ blocked = false, onBusyChange, onNavigate }: {
  blocked?: boolean
  onBusyChange: (value: boolean) => void
  onNavigate?: (tab: string) => void
}) {
  const { t } = useTranslation('lan_gaming_page', { keyPrefix: 'onlinefix' })
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [task, setTask] = useState<Action | null>('refresh')
  const [message, setMessage] = useState('')
  const [tone, setTone] = useState<'neutral' | 'success' | 'error'>('neutral')
  const [progress, setProgress] = useState<DownloadProgress | null>(null)
  const [canceling, setCanceling] = useState(false)
  const active = useRef<Action | null>(null)
  const mounted = useRef(true)
  const cancelRequested = useRef(false)
  const locked = blocked || !!task

  const readStatus = async () => {
    try {
      const [info, bundle, applied] = await Promise.all([
        window.electronAPI.getGameInfo(), window.electronAPI.getOnlineFixStatus(), window.electronAPI.getCrackStatus(),
      ])
      if (mounted.current) setSnapshot({ info, bundle, applied })
    } catch (error) {
      if (mounted.current) setSnapshot(null)
      throw error
    }
  }

  const run = async (action: Action, work: () => Promise<Result | void>) => {
    if (active.current) return
    active.current = action
    setTask(action); setMessage(''); setTone('neutral')
    if (action === 'download') { setProgress(null); cancelRequested.current = false }
    try {
      const result = await work()
      if (!mounted.current) return
      if (result) {
        const canceled = action === 'download' && !result.success && cancelRequested.current
        setTone(canceled ? 'neutral' : result.success ? 'success' : 'error')
        setMessage(canceled ? t('canceled') : result.error || result.message || t(result.success ? 'done' : 'failed'))
        await readStatus()
      }
    } catch (error) {
      if (mounted.current) { setTone('error'); setMessage(error instanceof Error ? error.message : String(error)) }
    } finally {
      active.current = null
      if (mounted.current) { setTask(null); setCanceling(false) }
    }
  }

  const cancel = async () => {
    setCanceling(true); cancelRequested.current = true
    try {
      const result = await window.electronAPI.cancelDownload('onlinefix')
      if (!result.success) throw new Error(result.error || t('cancel_failed'))
    } catch (error) {
      cancelRequested.current = false
      if (mounted.current) { setTone('error'); setMessage(error instanceof Error ? error.message : String(error)) }
    } finally { if (mounted.current) setCanceling(false) }
  }

  useEffect(() => {
    mounted.current = true
    void run('refresh', readStatus)
    const unsubscribe = window.electronAPI.onDownloadProgress(data => {
      if (data.taskId === 'onlinefix' && active.current === 'download') setProgress(data)
    })
    return () => { mounted.current = false; unsubscribe() }
  }, [])
  useEffect(() => { onBusyChange(!!task); return () => onBusyChange(false) }, [task, onBusyChange])

  const percent = Math.max(0, Math.min(100, progress?.percent || 0))
  const validPath = snapshot?.info.gamePathValid === true
  return <section aria-label="OnlineFix" className="feature-card p-4 space-y-3">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h3 className="text-sm font-semibold text-blue">OnlineFix</h3><p className="mt-1 text-xs text-subtext1">{t('hint')}</p></div>
      <Button disabled={locked} onClick={() => void run('refresh', readStatus)}>{t('refresh')}</Button>
    </div>
    <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs">
      <div><span className="text-subtext1">{t('package')} · </span><span className={snapshot?.bundle.available ? 'text-green' : 'text-subtext0'}>{t(!snapshot ? 'unknown' : snapshot.bundle.source === 'bundled' ? 'bundled' : snapshot.bundle.available ? 'ready' : 'not_downloaded')}</span></div>
      <div><span className="text-subtext1">{t('game')} · </span><span className={snapshot?.applied.applied ? 'text-green' : 'text-subtext0'}>{t(!snapshot ? 'unknown' : snapshot.applied.applied ? 'applied' : 'not_applied')}</span></div>
    </div>
    {snapshot && !validPath && <div className="flex flex-wrap items-center gap-3 text-xs text-yellow"><span>{t('path_required')}</span><Button disabled={locked} onClick={() => onNavigate?.('config')} small>{t('settings')}</Button></div>}
    <div className="flex flex-wrap gap-2">
      <Button disabled={locked || !validPath || snapshot?.applied.applied} onClick={() => void run('apply', window.electronAPI.applyCrack)} variant="primary">{t('apply')}</Button>
      <Button disabled={locked || !validPath || !snapshot?.applied.files.length} onClick={() => void run('remove', window.electronAPI.removeCrack)}>{t('remove')}</Button>
      <Button disabled={locked} onClick={() => void run('repair', window.electronAPI.repairOnlineFixFiles)}>{t('repair')}</Button>
    </div>
    {task === 'download' && <div className="space-y-2">
      <div className="flex items-center gap-3">
        <div role="progressbar" aria-label={t('download')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress && progress.percent >= 0 ? percent : undefined} className="h-1.5 flex-1 overflow-hidden rounded-full bg-black/25"><div className="h-full bg-blue transition-[width]" style={{ width: `${percent}%` }} /></div>
        {progress?.status === 'downloading' && <Button disabled={canceling} onClick={() => void cancel()}>{t('cancel')}</Button>}
      </div>
      <p className="text-xs text-subtext1">{progress?.status === 'completed' ? t('installing') : progress && progress.percent >= 0 ? `${percent}% · ${progress.speed}` : t('downloading')}</p>
    </div>}
    <StatusMessage message={message || (task && task !== 'refresh' && task !== 'download' ? t('working') : '')} tone={tone} />
    <details className="border-t border-white/[0.06] pt-3 text-xs">
      <summary className="cursor-pointer text-subtext1">{t('details')}</summary>
      <div className="mt-3 space-y-3">
        <Button disabled={locked} onClick={() => void run('download', window.electronAPI.downloadOnlineFix)}>{t('redownload')}</Button>
        {snapshot && !snapshot.bundle.available && <p className="break-all text-subtext0">{t('missing', { files: snapshot.bundle.missing.join(', ') })}</p>}
        <p className="text-subtext1">{t('restore_hint')}</p>
        <Button disabled={locked || !validPath || snapshot?.bundle.missing.includes('steam_api64.dll')} onClick={() => void run('restore', window.electronAPI.restoreSteamApiDll)}>{t('restore')}</Button>
      </div>
    </details>
  </section>
}
