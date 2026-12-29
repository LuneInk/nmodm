import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowRight, GitFork, ListChecks, Network, RefreshCw, Split } from 'lucide-react'
import type { DiagnosticReport, DiagnosticsPanelProps } from '../../../../shared/diagnostics'
import { Busy, Button, Heading, Notice, Segments, readableError } from '../UI'
import { NightDiagnostics } from '../NightGameInfo'
import { Preflight } from './Preflight'
import { DependencyGraph } from './DependencyGraph'
import { Manifests } from './Manifests'
import { Troubleshoot } from './Troubleshoot'
import type { Translate } from './helpers'
import './diagnostics.css'

export type { DiagnosticsPanelProps } from '../../../../shared/diagnostics'
type View = 'check' | 'graph' | 'manifest' | 'trial'
export interface OperationProps {
  t: Translate
  busy: boolean
  run: (job: () => Promise<void>) => Promise<void>
  invoke: DiagnosticsPanelProps['invoke']
  onCheck?: () => void
}

export default function DiagnosticsPanel(props: DiagnosticsPanelProps) {
  // No data, file input, progress or in-flight result can leak across profiles.
  return <Session key={props.gameId + ':' + props.profileId} {...props} />
}

function Session({
  gameId,
  profileId,
  profileName,
  initialKind,
  invoke,
  onFix,
  onTrial,
  onBusyChange,
}: DiagnosticsPanelProps) {
  const { i18n } = useTranslation()
  const english = i18n.language?.startsWith('en')
  const t: Translate = (zh, en) => (english ? en : zh)
  const [view, setView] = useState<View>(initialKind ? 'graph' : 'check')
  const [report, setReport] = useState<DiagnosticReport | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [scan, setScan] = useState(0)
  const live = useRef(true)
  const lock = useRef(false)
  const blocksNavigation = useRef(false)
  const handler = useRef({ invoke, onBusyChange })
  handler.current = { invoke, onBusyChange }

  const run = useCallback(async (job: () => Promise<void>, exclusive = true) => {
    if (!live.current || lock.current) return
    lock.current = true
    setError('')
    setBusy(true)
    try {
      blocksNavigation.current = exclusive
      if (exclusive) handler.current.onBusyChange?.(true)
      await job()
    } catch (e) {
      if (live.current) setError(readableError(e))
    } finally {
      lock.current = false
      if (live.current) {
        setBusy(false)
        if (exclusive) handler.current.onBusyChange?.(false)
      }
    }
  }, [])
  const refresh = useCallback(
    () =>
      run(async () => {
        setReport(null)
        const next = (await handler.current.invoke('preflight')) as DiagnosticReport
        if (!Array.isArray(next?.issues) || !Array.isArray(next.graph?.nodes) || typeof next.ok !== 'boolean')
          throw Error('Invalid diagnostic response / 诊断返回的数据无效')
        if (live.current) {
          setReport(next)
          setScan((n) => n + 1)
        }
      }, false), // Preflight is read-only. Esc may discard the result even while it runs.
    [run],
  )

  useEffect(() => {
    let cancelled = false
    live.current = true
    queueMicrotask(() => {
      if (!cancelled) void refresh()
    })
    return () => {
      cancelled = true
      live.current = false
      if (lock.current && blocksNavigation.current) handler.current.onBusyChange?.(false)
    }
  }, [refresh])

  const common = {
    t,
    busy,
    run,
    invoke,
    onCheck: () => {
      setView('check')
      setError('')
    },
  }
  return (
    <section className="diag" aria-busy={busy}>
      <Heading title={t('启动诊断', 'Diagnostics')}>
        {profileName && (
          <span className="diag-profile" title={profileName}>
            {profileName}
          </span>
        )}
        <Button
          disabled={busy}
          icon={RefreshCw}
          onClick={() => {
            setView('check')
            void refresh()
          }}
        >
          {t('重新预检', 'Run checks')}
        </Button>
      </Heading>
      {report && (
        <Segments<View>
          tabs
          value={view}
          label={t('诊断工具', 'Diagnostic tools')}
          disabled={busy}
          onChange={(next) => {
            setView(next)
            setError('')
          }}
          items={[
            { value: 'check', label: t('启动预检', 'Preflight'), icon: ListChecks },
            { value: 'manifest', label: t('联机核对', 'Multiplayer'), icon: Network },
            { value: 'graph', label: t('依赖关系', 'Dependencies'), icon: GitFork },
            { value: 'trial', label: t('二分排障', 'Bisection'), icon: Split },
          ]}
        />
      )}
      {error && (
        <Notice
          tone="danger"
          action={
            !report &&
            onFix && (
              <Button small icon={ArrowRight} onClick={() => onFix('profiles')}>
                {t('查看方案', 'Open profiles')}
              </Button>
            )
          }
        >
          {error}
        </Notice>
      )}
      {!report && !error && <Busy />}
      {report && (
        <div key={scan} className="diag-body">
          {view === 'check' && <Preflight report={report} t={t} onFix={onFix} />}
          {view === 'check' && gameId === 'nightreign' && <NightDiagnostics />}
          {view === 'graph' && (
            <DependencyGraph
              t={t}
              initialKind={initialKind}
              graph={report.graph}
              externalPack={report.externalPack}
              opaque={report.externalPack && !report.save}
            />
          )}
          <div hidden={view !== 'manifest'}>
            <Manifests {...common} report={report} />
          </div>
          <div hidden={view !== 'trial'}>
            <Troubleshoot {...common} report={report} gameId={gameId} profileId={profileId} onTrial={onTrial} />
          </div>
        </div>
      )}
    </section>
  )
}
