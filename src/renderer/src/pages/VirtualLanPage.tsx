import { RefreshCw, Save, Eye, EyeOff, Dice5, BookOpen, FileText, Activity } from 'lucide-react'
import { Badge, Button, Heading, IconButton, Notice, Modal, Segments, Toggle, readableError, useUI } from '../components/UI'
import { useLeaveGuard } from '../hooks/useManager'
import { useCachedStatus } from '../hooks/useCachedStatus'
import uiI18n from '../i18n'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { EasyTierConfig, EasyTierPeer, EasyTierRoom, NetworkOptimizationStatus, NetworkResult } from '../types'

const DEFAULT_CONFIG: EasyTierConfig = {
  networkName: 'nmodm-room',
  machineId: '',
  networkSecret: '',
  useDhcp: true,
  peerIp: '',
  encryption: true,
  ipv6: true,
  latencyFirst: true,
  multiThread: true,
  winipBroadcast: true,
  autoMetric: true,
  kcpProxy: true,
  quicProxy: true,
  smoltcp: false,
  compression: false,
  tcpListen: false,
  publicServers: [],
}

const PUBLIC_SERVERS = [
  { id: 'gz1', nameKey: 'server_gz1', nameDefault: '广州 · 公益', host: 'tcp://gz.minebg.top:11010' },
  { id: 'sz1', nameKey: 'server_sz1', nameDefault: '深圳 · 公益', host: 'tcp://119.23.65.180:11010' },
  { id: 'sz2', nameKey: 'server_sz2', nameDefault: '深圳 · 阿里云', host: 'tcp://39.108.52.138:11010' },
  { id: 'sh1', nameKey: 'server_sh1', nameDefault: '上海 · 公益', host: 'tcp://sh.993555.xyz:11010' },
  { id: 'hk1', nameKey: 'server_hk1', nameDefault: '香港 · 公益', host: 'tcp://et-hk.clickor.click:11010' },
  { id: 'sy1', nameKey: 'server_sy1', nameDefault: '邵阳 · 电信', host: 'tcp://mc.yqst.top:11010' },
  { id: 'sh2', nameKey: 'server_sh2', nameDefault: '上海 · 电信', host: 'tcp://ramon2009.dpdns.org:11010' },
  { id: 'hk2', nameKey: 'server_hk2', nameDefault: '香港 · 雨云', host: 'tcp://96.9.229.212:11010' },
  { id: 'us1', nameKey: 'server_us1', nameDefault: '美国 · 盐湖城', host: 'tcp://38.147.105.194:11010' },
]

type TabId = 'rooms' | 'join' | 'info' | 'advanced' | 'servers'

function SectionTitle({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="space-y-1">
      <h3 className="text-sm font-semibold text-text tracking-tight">{title}</h3>
      {subtitle && <p className="text-xs text-subtext1">{subtitle}</p>}
    </div>
  )
}

function StatusBadge({ ok, okText, badText, neutral = false }: { ok: boolean; okText: string; badText: string; neutral?: boolean }) {
  const colorClass = neutral ? 'bg-yellow/10 text-yellow' : ok ? 'bg-green/10 text-green' : 'bg-red/10 text-red'
  const dotClass = neutral ? 'bg-yellow' : ok ? 'bg-green' : 'bg-red'
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${colorClass}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
      {ok ? okText : badText}
    </span>
  )
}

function InfoRow({ label, value, tone = 'default' }: { label: string; value: string; tone?: 'default' | 'success' | 'warning' | 'danger' }) {
  const toneClass = {
    default: 'text-text',
    success: 'text-green',
    warning: 'text-yellow',
    danger: 'text-red',
  }[tone]
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-white/[0.06] bg-black/15 px-3 py-2.5">
      <span className="text-xs text-subtext1">{label}</span>
      <span className={`max-w-[65%] min-w-0 [overflow-wrap:anywhere] text-right text-xs leading-relaxed ${toneClass}`}>{value}</span>
    </div>
  )
}

function EmptyBox({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 items-center justify-center rounded-xl border border-dashed border-white/[0.08] bg-black/10 px-4 py-6 text-center text-sm text-subtext1">
      {children}
    </div>
  )
}

type SystemSettings = {
  elevated: boolean
  optimized: boolean
  canApply: boolean
  canRestore: boolean
  adapterCount: number
  backup: 'none' | 'protected' | 'legacy' | 'unavailable'
  issue: string | null
  savedAt: string | null
  skipped: number
  missing: number
  changes: number
  partial: boolean
  unrecorded: boolean
  legacyRoot: boolean
  legacyTcp: { autoTuning: string; congestionProvider: string; ecn: string; rss: string } | null
  preview: { name: string; current: string; target: string }[]
}

type SystemAction = 'check' | 'apply' | 'restore'

function PerformanceSettings({ locked, running, setBusy }: {
  locked: boolean
  running: boolean | null
  setBusy: (busy: boolean) => void
}) {
  const { t } = useTranslation('virtual_lan_page')
  const [status, setStatus] = useState<SystemSettings | null>(null)
  const [details, setDetails] = useState(false)
  const [issue, setIssue] = useState('')
  const [result, setResult] = useState<{ tone: 'success' | 'warn' | 'danger' | 'info'; text: string } | null>(null)
  const pending = useRef(false)
  const blocked = locked || running !== false
  const canApply = !blocked && status?.elevated && !status.issue && status.canApply === true
  const canRestore = !blocked && status?.elevated && !status.issue && status.canRestore === true

  // The native host reviews a fresh snapshot and asks for consent. No automatic check on mount.
  const run = async (action: SystemAction) => {
    if (pending.current || locked || (action === 'apply' && !canApply) || (action === 'restore' && !canRestore)) return
    pending.current = true
    setBusy(true)
    setIssue('')
    setResult(null)
    setStatus(null)
    let completed = false
    try {
      if (action !== 'check') {
        const outcome: NetworkResult & { cancelled?: boolean; partial?: boolean; retained?: boolean } =
          action === 'apply' ? await window.electronAPI.optimizeNetwork() : await window.electronAPI.restoreNetwork()
        if (outcome.cancelled) setResult({ tone: 'info', text: t('system.cancelled') })
        else if (!outcome.success) setResult({ tone: 'danger', text: readableError(outcome.error || t('system.failed')) })
        else if (outcome.partial) setResult({ tone: 'warn', text: t('system.partial') })
        else if (action === 'restore' && outcome.retained) setResult({ tone: 'warn', text: t('system.retained') })
        else setResult({ tone: 'success', text: t(action === 'apply' ? 'system.applied' : 'system.restored') })
        completed = true
      }
      const response = await window.electronAPI.getNetworkStatus()
      const next = response.status as (NetworkOptimizationStatus & SystemSettings) | undefined
      if (!response.success || !next || !Array.isArray(next.preview) || typeof next.elevated !== 'boolean') {
        setIssue(readableError(response.error || t('status_query_failed')))
      } else {
        setStatus(next)
      }
    } catch {
      setIssue(t(action === 'check' || completed ? 'status_query_failed' : 'system.unknown'))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  const display = (value: string) =>
    value === 'mixed' ? t('system.mixed') : value === 'unset' ? t('system.unset') : value
  const tcp = status?.legacyTcp
  return (
    <section className="glass-card min-w-0 space-y-3 p-4">
      <SectionTitle title={t('system.title')} subtitle={t('system.scope')} />
      <div className="flex flex-wrap gap-2">
        <Button icon={Activity} small disabled={locked} onClick={() => void run('check')}>{t('system.check')}</Button>
        {status && <Button small disabled={locked} onClick={() => setDetails(true)}>{t('detail_status')}</Button>}
      </div>
      {issue && <Notice tone="danger">{issue}</Notice>}
      {result && <Notice tone={result.tone}>{result.text}</Notice>}
      {status && (
        <>
          <div className="space-y-1 text-xs text-subtext1" role="status">
            <p>{t(status.optimized ? 'system.matches' : 'system.differs', { count: status.adapterCount })}</p>
            <p>{t('system.backup.' + status.backup)}</p>
          </div>
          {!status.elevated && <Notice>{t('system.readOnly')}</Notice>}
          {status.issue && <Notice tone="warn">{status.issue}</Notice>}
          {status.elevated && running !== false && <Notice tone="warn">{t('system.stopFirst')}</Notice>}
          {status.partial && <Notice tone="warn">{t(tcp ? 'system.pendingTcp' : 'system.skipped')}</Notice>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button small disabled={!canApply} onClick={() => void run('apply')}>{t('system.apply')}</Button>
        <Button small disabled={!canRestore} onClick={() => void run('restore')}>
          {t(canRestore && !status?.changes ? 'system.finish' : 'system.restore')}
        </Button>
      </div>
      {status && details && (
        <Modal open wide title={t('system.title')} onClose={() => setDetails(false)}>
          <div className="ui-stack min-w-0 [overflow-wrap:anywhere]">
            <p className="text-xs text-subtext1">
              {status.issue ? status.issue : t(status.backup === 'none' ? 'system.previewApply' : 'system.previewRestore', { count: status.changes })}
            </p>
            {status.savedAt && <InfoRow label={t('system.saved')} value={new Date(status.savedAt).toLocaleString()} />}
            {status.preview.map(({ name, current, target }) => (
              <InfoRow key={name} label={name}
                value={target === 'unknown' ? display(current) : display(current) + ' → ' + display(target)} />
            ))}
            {!!(status.skipped || status.missing) && (
              <Notice tone="warn">{t('system.exclusions', { skipped: status.skipped, missing: status.missing })}</Notice>
            )}
            {status.legacyRoot && <Notice tone="warn">{t('system.legacyRoot')}</Notice>}
            {status.unrecorded && <Notice>{t('system.unrecorded')}</Notice>}
            {tcp && (
              <>
                <Notice tone="warn">{t('system.tcpHelp')}</Notice>
                <InfoRow label={t('system.tuning')} value={tcp.autoTuning} />
                <InfoRow label={t('system.provider')} value={tcp.congestionProvider} />
                <InfoRow label="ECN" value={tcp.ecn} />
                <InfoRow label="RSS" value={tcp.rss} />
              </>
            )}
            {status.partial && <Notice>{t('system.keep')}</Notice>}
            <p className="text-xs text-subtext1">{t('system.excluded')}</p>
          </div>
        </Modal>
      )}
    </section>
  )
}

export default function VirtualLanPage({onBusyChange,onNavigate}:{onBusyChange?:(value:boolean)=>void;onNavigate?:(tab:string)=>void}={}) {
  const { t } = useTranslation('virtual_lan_page')
  const native = import.meta.env.MODE === 'tauri' || (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)
  const [running, setRunning] = useState<boolean | null>(null)
  const [statusError, setStatusError] = useState('')
  const [logs, setLogs] = useState<string[]>([])
  const [activeTab, setActiveTab] = useState<TabId>('rooms')
  const [installStatus, setInstallStatus] = useCachedStatus<{ installed: boolean; version: string | null } | null>("VirtualLanPage.installStatus", null)
  const [config, setConfig] = useState<EasyTierConfig>(DEFAULT_CONFIG)
  const [peers, setPeers] = useState<EasyTierPeer[]>([])
  const [rooms, setRooms] = useState<EasyTierRoom[]>([])
  const [optimizing, setOptimizing] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [joining, setJoining] = useState(false)
  const [busy, setBusy] = useState(false)
  const [ipBroadcast, setIpBroadcast] = useCachedStatus("VirtualLanPage.ipBroadcast", false)
  const [optimized, setOptimized] = useCachedStatus("VirtualLanPage.optimized", false)
  const [showOptimizationDetail, setShowOptimizationDetail] = useState(false)
  const [optimizationDetail, setOptimizationDetail] = useState<Awaited<ReturnType<typeof window.electronAPI.getNetworkStatus>>['status'] | null>(null)
  const [configFileDialog, setConfigFileDialog] = useState<{ path: string; content: string } | null>(null)
  const [showParamsHelp, setShowParamsHelp] = useState(false)
  const [serverLatencies, setServerLatencies] = useState<Record<string, number | null>>({})

  const [measuring, setMeasuring] = useState('')
  const [installWarning, setInstallWarning] = useState('')
  const [configProblem, setConfigProblem] = useState('')
  const [roomsProblem, setRoomsProblem] = useState('')
  const [peersProblem, setPeersProblem] = useState('')
  const [manualInvite, setManualInvite] = useState('')
  const [joinRoomCode, setJoinRoomCode] = useState('')
  const [joinPlayerName, setJoinPlayerName] = useState('')
  const ui=useUI()
  const [base,setBase]=useState<EasyTierConfig|null>(null)
  const [ready,setReady]=useState(false)
  const changed=!!base&&JSON.stringify(base)!==JSON.stringify(config)
  const locked=busy||starting||stopping||joining||optimizing||!!measuring
  const editLocked=locked||!ready||(native&&running!==false)
  const discard=()=>!changed||ui.ask({title:t('desk:leave'),detail:t('desk:dirty'),danger:true,confirm:t('desk:discard')})
  useLeaveGuard(changed||!!joinRoomCode.trim()||!!joinPlayerName.trim())
  useEffect(()=>{onBusyChange?.(locked);return ()=>onBusyChange?.(false)},[locked,onBusyChange])
  const accept=(value:EasyTierConfig)=>{setBase(value);setConfig(value);setShowPassword(false)}

  const formatLogTime = () => new Date().toLocaleTimeString(undefined, { hour12: false })
  const appendLogs = (items: string[]) => setLogs((current) => [...current, ...items].slice(-160))
  const logInfo = (message: string) => appendLogs([`[${formatLogTime()}] ${message}`])
  const notify = (raw: string, tone: 'success' | 'warn' | 'danger') => {
    const message = readableError(raw)
    ui.toast(message, tone)
    const label = tone === 'success' ? 'OK' : tone === 'warn' ? 'WARN' : 'ERROR'
    appendLogs(['[' + formatLogTime() + '] [' + label + '] ' + message])
  }
  const logSuccess = (message: string) => notify(message, 'success')
  const logWarning = (message: string) => notify(message, 'warn')
  const logError = (message: string) => notify(message, 'danger')

  const acceptInstallation = (value: NonNullable<typeof installStatus>) => {
    setInstallStatus(value)
    const warning = 'error' in value ? value.error : null
    setInstallWarning(native && typeof warning === 'string' ? readableError(warning) : '')
  }

  const refreshRooms = async (silent = true) => {
    try {
      const result = await window.electronAPI.easytierListRooms()
      if (result.success) {
        setRooms(result.rooms)
        setRoomsProblem('')
      } else {
        const problem = readableError(result.error || t('refresh_rooms_failed', '刷新房间失败'))
        setRoomsProblem(problem)
        if (!silent) logError(problem)
      }
    } catch (e) {
      setRoomsProblem(t('refresh_rooms_failed'))
      if (!silent) logError(native ? t('refresh_rooms_failed') : `${t('refresh_rooms_failed', '刷新房间失败')}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const refreshPeers = async (silent = true) => {
    try {
      const result = await window.electronAPI.easytierGetPeers()
      if (result.success) {
        setPeers(result.peers)
        setPeersProblem('')
      } else {
        const problem = readableError(result.error || t('refresh_peers_failed', '刷新对端失败'))
        setPeers([])
        setPeersProblem(problem)
        if (!silent) logError(problem)
      }
    } catch (e) {
      setPeers([])
      setPeersProblem(t('refresh_peers_failed'))
      if (!silent) logError(native ? t('refresh_peers_failed') : `${t('refresh_peers_failed', '刷新对端失败')}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const refreshStatus = async (silent = true) => {
    try {
      const [status, install] = await Promise.all([
        window.electronAPI.getEasyTierStatus(),
        window.electronAPI.getEasyTierInstallStatus(),
      ])
      setRunning(status.running)
      setStatusError(status.error ? readableError(status.error) : '')
      if (status.running !== true) setPeers([])
      acceptInstallation(install)
      if (native && !silent && (!ready || configProblem)) {
        const loaded = await window.electronAPI.loadEasyTierConfig()
        if (!loaded.error) {
          accept({ ...DEFAULT_CONFIG, ...loaded.config })
          setConfigProblem('')
          setReady(true)
        } else {
          setConfigProblem(readableError(loaded.error))
          setReady(false)
        }
      }
      await Promise.all([refreshRooms(silent), status.running ? refreshPeers(silent) : Promise.resolve()])
    } catch (e) {
      setRunning(null)
      setStatusError(native ? t('refresh_status_failed') : e instanceof Error ? e.message : String(e))
      if (!silent) logError(native ? t('refresh_status_failed') : `${t('refresh_status_failed', '刷新状态失败')}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const checkServerLatencies = async () => {
    setServerLatencies(Object.fromEntries(PUBLIC_SERVERS.map((server) => [server.id, null])))
    const results = await Promise.all(PUBLIC_SERVERS.map(async (server) => {
      const result = await window.electronAPI.easytierPingServer(server.host)
      return [server.id, result.success ? result.latency : -1] as const
    }))
    setServerLatencies(Object.fromEntries(results))
  }

  const testRelay = async (server: (typeof PUBLIC_SERVERS)[number]) => {
    if (!native || locked || changed || !base?.publicServers.includes(server.id)) return
    setMeasuring(server.id)
    try {
      const result = await window.electronAPI.easytierPingServer(server.host)
      setServerLatencies((values) => ({ ...values, [server.id]: result.success ? result.latency : -1 }))
    } catch {
      logWarning(t('latency_failed'))
    } finally {
      setMeasuring('')
    }
  }

  const getSortedPublicServers = () => [...PUBLIC_SERVERS].sort((a, b) => {
    const aLatency = serverLatencies[a.id]
    const bLatency = serverLatencies[b.id]
    const score = (latency: number | null | undefined) => {
      if (latency === -1) return Number.POSITIVE_INFINITY
      if (latency == null) return Number.MAX_SAFE_INTEGER
      return latency
    }
    return score(aLatency) - score(bLatency)
  })

  useEffect(() => {
    let mounted = true

    const initialize = async () => {
      logInfo(uiI18n.t('common:ui.checking_easytier_installation'))
      const [status, install] = await Promise.all([
        window.electronAPI.getEasyTierStatus(),
        window.electronAPI.getEasyTierInstallStatus(),
      ])
      if (!mounted) return
      setRunning(status.running)
      setStatusError(status.error ? readableError(status.error) : '')
      if (status.running !== true) setPeers([])
      acceptInstallation(install)

      if (!native) {
        logInfo(uiI18n.t('common:ui.checking_network_tools'))
        const network = await window.electronAPI.getNetworkStatus()
        if (!mounted) return
        if (network.success && network.status) {
          setIpBroadcast(network.status.ipBroadcast)
          setOptimized(network.status.metricOptimized)
          logInfo(uiI18n.t('common:ui.network_tools_checked'))
        } else {
          logError(uiI18n.t('common:ui.network_tools_v0', { v0: network.error || uiI18n.t('common:ui.tools_missing_or_damaged') }))
        }
      }

      logInfo(uiI18n.t('common:ui.loading_configuration'))
      const configResult = await window.electronAPI.loadEasyTierConfig()
      if (!mounted) return
      const loadedConfig = configResult.config && Object.keys(configResult.config).length > 0
        ? { ...DEFAULT_CONFIG, ...configResult.config }
        : DEFAULT_CONFIG
      accept(loadedConfig)
      setReady(!native || !configResult.error)
      setConfigProblem(native && configResult.error ? readableError(configResult.error) : '')
      if (configResult.error) logWarning(native ? t('load_config_failed') : uiI18n.t('common:ui.configuration_loading_issue_v0', { v0: configResult.error }))
      else logInfo(uiI18n.t('common:ui.configuration_loaded'))

      logInfo(uiI18n.t('common:ui.checking_current_room'))
      await refreshRooms(true)
      if (loadedConfig.networkName?.trim()) {
        if (!native) logInfo(uiI18n.t('common:ui.current_room_v0', { v0: loadedConfig.networkName }))
      } else {
        logInfo(uiI18n.t('common:ui.create_or_load_a_room_first'))
      }
      if (status.running) await refreshPeers(true)
    }

    initialize().catch((e) => {
      if (!mounted) return
      const message = native ? t('load_config_failed') : e instanceof Error ? e.message : String(e)
      setRunning(null); setStatusError(message)
      logError(uiI18n.t('common:ui.page_initialization_failed_v0', { v0: message }))
    })

    let checking=false
    const timer = window.setInterval(async()=>{
      if(document.hidden||checking)return
      checking=true
      try {
        if (!native) await refreshStatus(true)
        else {
          const status = await window.electronAPI.getEasyTierStatus()
          if (!mounted) return
          setRunning(status.running)
          setStatusError(status.error ? readableError(status.error) : '')
          if (!status.running) setPeers([])
          else await refreshPeers(true)
        }
      } catch {
        if (mounted) {
          setRunning(null)
          setStatusError(t('refresh_status_failed'))
          setPeers([])
        }
      } finally {
        checking = false
      }
    },5000)
    const logUnsub = window.electronAPI.onEasyTierLog((line) => setLogs((items) => [
      ...items.slice(-150),
      native ? t('native.exited') : readableError(line),
    ]))
    const statusUnsub = window.electronAPI.onEasyTierStatusChanged((isRunning) => { setRunning(isRunning); setStatusError(''); if (!isRunning) setPeers([]) })
    return () => { mounted = false; window.clearInterval(timer); logUnsub(); statusUnsub() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!native && activeTab === 'servers') void checkServerLatencies()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab])

  const updateConfig = <K extends keyof EasyTierConfig>(key: K, value: EasyTierConfig[K]) => {
    setConfig((c) => ({ ...c, [key]: value }))
  }

  const start = async () => {
    if (editLocked) return
    if (native && !config.encryption) {
      setActiveTab('advanced')
      logWarning(t('native.encryptedOnly'))
      return
    }
    if (!config.networkSecret.trim()) {
      logError(t('enter_network_secret', '请输入网络密钥'))
      return
    }
    if (!installStatus?.installed) {
      logError(t('easytier_not_installed_download', 'EasyTier 未安装，请先下载'))
      return
    }

    setStarting(true)
    try {
      const saved = await window.electronAPI.saveEasyTierConfig(config)
      if (!saved.success) {
        logError(saved.error || uiI18n.t('common:ui.failed_to_save_configuration'))
        return
      }
      setBase(config)
      const result = await window.electronAPI.startEasyTier({
        roomName: config.networkName,
        nodeIp: config.useDhcp ? 'dhcp' : config.peerIp,
        networkSecret: config.networkSecret,
      })
      if (result.success) logSuccess(result.message || t('started', '启动成功'))
      else logError(result.error || result.message || t('start_easytier_failed', '启动 EasyTier 失败'))
      if (result.success) {
        await refreshStatus(false)
      }
    } catch (e) {
      logError(native ? t('start_easytier_failed') : `${t('start_easytier_failed', '启动 EasyTier 失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setStarting(false)
    }
  }

  const stop = async () => {
    setStopping(true)
    try {
      const result = await window.electronAPI.stopEasyTier()
      if (result.success) logSuccess(result.message || t('stopped', '已停止'))
      else logError(result.error || result.message || t('stop_easytier_failed', '停止 EasyTier 失败'))
      if (result.success) {
        setRunning(false)
        setStatusError('')
        setPeers([])
      }
    } catch (e) {
      logError(native ? t('stop_easytier_failed') : `${t('stop_easytier_failed', '停止 EasyTier 失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setStopping(false)
    }
  }

  const joinRoom = async () => {
    if (!joinRoomCode.trim() || !joinPlayerName.trim()) {
      logError(t('enter_room_and_player', '请输入房间码和玩家名'))
      return
    }
    if (editLocked || !await discard()) return
    const allowStart = installStatus?.installed === true
    if (native && !await ui.ask({
      title: t('join_room_title'),
      detail: t(allowStart ? 'native.joinDetail' : 'native.importDetail'),
      confirm: t(allowStart ? 'join_btn' : 'native.importOnly'),
    })) return
    setJoining(true)
    try {
      const result = native
        ? await window.electronAPI.easytierJoinRoom(joinRoomCode.trim(), joinPlayerName.trim(), allowStart)
        : await window.electronAPI.easytierJoinRoom(joinRoomCode.trim(), joinPlayerName.trim())
      // Joining can save the effective room settings even if starting its process fails.
      const saved = await window.electronAPI.loadEasyTierConfig()
      if (native && saved.error) {
        setConfigProblem(readableError(saved.error))
        setReady(false)
      } else if (saved.config) {
        const fresh = { ...DEFAULT_CONFIG, ...saved.config }
        if (result.success || JSON.stringify(fresh) !== JSON.stringify(base)) accept(fresh)
      }
      if (result.success) {
        const message = 'message' in result ? result.message : null
        logSuccess(typeof message === 'string' ? message : t('room_joined', '房间已加入并保存，可在房间信息中启动。'))
        await refreshStatus(true)
        setActiveTab('info')
        setJoinRoomCode('')
        setJoinPlayerName('')
      } else {
        logError(result.error || t('join_failed', '加入失败'))
      }
    } catch (e) {
      logError(native ? t('join_room_failed') : `${t('join_room_failed', '加入房间失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setJoining(false)
    }
  }

  const randomMachineId = () => {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
    let id = ''
    for (let i = 0; i < 8; i++) id += chars[Math.floor(Math.random() * chars.length)]
    updateConfig('machineId', id)
  }

  const randomPlayerName = () => {
    setJoinPlayerName(`Player${Math.floor(1000 + Math.random() * 9000)}`)
  }

  const createRoom = async () => {
    if (!config.networkName.trim()) {
      logError(t('enter_room_name', '请输入房间名称'))
      return
    }
    if (!config.machineId.trim()) {
      logError(t('enter_player_name', '请输入玩家名称'))
      return
    }
    if (!config.networkSecret.trim()) {
      logError(t('enter_network_secret', '请输入网络密钥'))
      return
    }

    if (editLocked) return
    if (native && !config.encryption) {
      setActiveTab('advanced')
      logWarning(t('native.encryptedOnly'))
      return
    }
    setBusy(true)
    try {
      const result = await window.electronAPI.saveEasyTierConfig(config)
      if (result.success) {setBase(config);logSuccess(t('room_config_saved', '房间配置已保存，可启动网络进入房间'));await refreshRooms(true)}
      else logError(result.error || t('save_config_failed', '保存配置失败'))
    } catch (e) {
      logError(native ? t('save_config_failed') : `${t('save_config_failed', '保存配置失败')}: ${e instanceof Error ? e.message : String(e)}`)
    }finally {setBusy(false)}
  }

  const togglePublicServer = (serverId: string) => {
    const current = config.publicServers
    updateConfig('publicServers', current.includes(serverId) ? current.filter((s) => s !== serverId) : [...current, serverId])
  }

  const getSelectedPublicServerHosts = () => {
    const selectedHosts = config.publicServers
      .map((id) => PUBLIC_SERVERS.find((server) => server.id === id)?.host)
      .filter((host): host is string => Boolean(host))
    const all = [...(config.customPeers || []), ...selectedHosts]
    return all.length ? [...new Set(all)] : ['tcp://public.easytier.top:11010']
  }

  const refreshOptimizationStatus = async () => {
    setOptimizing(true)
    try {
      const result = await window.electronAPI.getNetworkStatus()
      if (result.success && result.status) {
        setIpBroadcast(result.status.ipBroadcast)
        setOptimized(result.status.metricOptimized)
        logSuccess(t('status_refreshed', '状态已刷新'))
      } else {
        logError(`${t('status_query_failed', '状态查询失败')}: ${result.error || t('unknown_error', '未知错误')}`)
      }
    } catch (e) {
      logError(native ? t('status_query_failed') : `${t('status_query_failed', '状态查询失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setOptimizing(false)
    }
  }

  const showOptimizationDetails = async () => {
    setOptimizing(true)
    try {
      const result = await window.electronAPI.getNetworkStatus()
      if (result.success && result.status) {
        setOptimizationDetail(result.status)
        setShowOptimizationDetail(true)
      } else {
        logError(`${t('status_query_failed', '状态查询失败')}: ${result.error || t('unknown_error', '未知错误')}`)
      }
    } catch (e) {
      logError(native ? t('status_query_failed') : `${t('status_query_failed', '状态查询失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setOptimizing(false)
    }
  }

  const loadRoom = async (room: EasyTierRoom) => {
    if (editLocked || !await discard()) return
    const settings = native && room.settings && typeof room.settings === 'object'
      ? room.settings as Partial<EasyTierConfig> : {}
    setShowPassword(false)
    setConfig((current) => ({
      ...current, ...settings, networkName: room.networkName || room.name || current.networkName,
      networkSecret: room.networkSecret || '',
    }))
    setActiveTab('info')
  }

  const shareRoom = async (roomName: string) => {
    if (locked || !await ui.ask({
      title: t('share'), detail: t('native.shareDetail'), confirm: t('native.copyInvite'),
    })) return
    setBusy(true)
    try {
      const result = await window.electronAPI.easytierShareRoom(roomName)
      if (result.success && result.code) {
        try {
          await navigator.clipboard.writeText(result.code)
          logSuccess(t('share_code_copied', '房间码已复制到剪贴板'))
        } catch {
          setManualInvite(result.code)
        }
      } else {
        logError(result.error || t('share_room_failed', '分享房间失败'))
      }
    } catch (e) {
      logError(native ? t('share_room_failed') : `${t('share_room_failed', '分享房间失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const deleteRoom = async (roomName: string) => {
    if (editLocked || (native && changed)) return
    if (!await ui.ask({
      title: t('desk:net.delete'), detail: native ? roomName + '\n\n' + t('native.deleteDetail') : roomName,
      confirm: t('desk:delete'), danger: true,
    })) return
    setBusy(true)
    try {
      const result = await window.electronAPI.easytierDeleteRoom(roomName)
      if (result.success) {
        if (native && base?.networkName === roomName) accept({ ...base, networkName: '', networkSecret: '' })
        logSuccess(t('room_deleted', '房间已删除'))
      } else logError(result.error || t('delete_failed', '删除失败'))
      await refreshRooms(true)
    } catch (e) {
      logError(native ? t('delete_failed') : `${t('delete_failed', '删除失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const applyOptimization = async () => {
    if(!await ui.ask({title:t('apply_optimization'),detail:t('desk:net.modify'),confirm:t('apply_optimization')}))return
    setOptimizing(true)
    try {
      const result = await window.electronAPI.optimizeNetwork()
      if (result.success) { logSuccess(t('optimize_applied', '网络优化已应用，建议重启生效')) } else { logError(result.error || t('optimize_failed', '优化失败')) }
    } catch (e) {
      logError(native ? t('optimize_failed') : `${t('optimize_failed', '优化失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setOptimizing(false)
    }
  }

  const restoreOptimization = async () => {
    if(!await ui.ask({title:t('restore_network'),detail:t('desk:net.modify'),confirm:t('restore_network')}))return
    setOptimizing(true)
    try {
      const result = await window.electronAPI.restoreNetwork()
      if (result.success) { logSuccess(t('optimize_restored', '网络参数已恢复')) } else { logError(result.error || t('restore_failed', '恢复失败')) }
    } catch (e) {
      logError(native ? t('restore_failed') : `${t('restore_failed', '恢复失败')}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setOptimizing(false)
    }
  }

  const clearLogs = () => setLogs([])

  const tabs: { id: TabId; label: string }[] = [
    { id: 'rooms', label: t('tab_rooms', '房间列表') },
    { id: 'join', label: t('tab_join', '加入房间') },
    { id: 'info', label: t('tab_info', '房间信息') },
    { id: 'advanced', label: t('tab_advanced', '高级设置') },
    { id: 'servers', label: t('tab_servers', '公益服务器') },
  ]

  const renderAdvancedToggle = (key: keyof EasyTierConfig, label: string) => (
    <label className="flex cursor-pointer items-center gap-3 text-sm text-text">
      <Toggle label={label} checked={!!config[key]} disabled={editLocked || (native && key === 'encryption' && config.encryption)} onChange={value=>updateConfig(key,value)}/>
      <span>{label}</span>
    </label>
  )

  const showConfigFile = async () => {
    try {
      const result = await window.electronAPI.getEasyTierConfigFile(config)
      if (result.success && result.path && result.content != null) {
        setConfigFileDialog({ path: result.path, content: result.content })
      } else {
        logError(result.error || t('config_gen_failed', '配置文件生成失败'))
      }
    } catch (e) {
      logError(native ? t('config_gen_failed') : `${t('config_gen_failed', '配置文件生成失败')}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const showAdvancedParamHelp = () => setShowParamsHelp(true)

  return (
    <div className="w-full space-y-4 network-page">
      <Heading title={t('page_title')} details={changed&&<Badge tone="warn">{t('desk:dirty')}</Badge>}>
        <Button icon={RefreshCw} disabled={locked} onClick={() => void refreshStatus(false)}>{t('refresh')}</Button>
        {changed&&<Button disabled={editLocked} icon={Save} variant="primary" onClick={()=>void createRoom()}>{t('desk:save')}</Button>}
      </Heading>

      <div className="network-columns">
        <div className="min-w-0 space-y-4">


          <section className="glass-card p-4 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <SectionTitle title={t('network_control', '网络控制')} />
              <StatusBadge ok={running === true} okText={native ? t('native.running') : t('connected', '已连接')} badText={running === null ? t('status_unknown', '状态未知') : native ? t('native.stopped') : t('not_connected', '未连接')} neutral={running !== true} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <InfoRow label="EasyTier" value={!installStatus?t('desk:loading'):installStatus.installed?t('installed'):t('not_installed')} tone={installStatus?.installed?'success':'default'}/>
              <InfoRow label={t('version_label')} value={installStatus?.version||'—'}/>
            </div>
            <div className="text-xs text-subtext1 break-all">{t('current_network', '当前网络')}: <span className="text-text font-semibold">{config.networkName || '—'}</span></div>
            {installWarning && <Notice tone="warn">{installWarning}</Notice>}
            {configProblem && <Notice tone="danger">{configProblem}</Notice>}
            {native && running === true && <Notice>{t('native.runningHint')}</Notice>}
            {native && !config.encryption && <Notice tone="warn">{t('native.encryptedOnly')}</Notice>}
            {statusError && <Notice tone="danger">{t("refresh_status_failed") + " · " + statusError}</Notice>}
            <div className="grid grid-cols-2 gap-2">
              {installStatus?.installed?<Button variant="primary" loading={starting} onClick={start} disabled={!ready||running!==false||locked}>{t('start_btn')}</Button>:
                  <Button variant="primary" disabled={!installStatus||locked} onClick={()=>onNavigate?.('me3')}>{t('desk:net.install')}</Button>}
              <Button onClick={stop} variant={running?'danger':'subtle'} disabled={running!==true||locked} loading={stopping}>{t('stop_btn')}</Button>
            </div>
          </section>

          <section className="glass-card flex min-h-0 flex-1 flex-col space-y-4 p-4">
            <Segments<TabId> tabs label={t('page_title')} value={activeTab} items={tabs.map(({id,label})=>({value:id,label}))} onChange={setActiveTab} disabled={locked}/>

            {activeTab === 'rooms' && (
              <div className="flex min-h-0 flex-1 flex-col space-y-3">
                <div className="rounded-xl border border-white/[0.06] bg-black/10 p-3">
                  {roomsProblem ? <Notice tone="warn">{roomsProblem}</Notice> : rooms.length === 0 ? (
                    <EmptyBox>
                      <div>
                        <div className="text-text font-medium">{t('no_saved_rooms', '暂无保存的房间')}</div>
                        <div className="mt-1 text-xs">{t('no_saved_rooms_hint', '可在“房间信息”中填写配置，或通过房间码加入。')}</div>
                      </div>
                    </EmptyBox>
                  ) : (
                    <div className="space-y-2">
                      {rooms.map((room, idx) => (
                        <div key={idx} className="rounded-lg border border-white/[0.06] bg-black/15 p-3 flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-text">{room.name || room.networkName || t('unnamed_room', '未命名房间')}</div>
                            <div className="truncate text-[11px] text-subtext1 font-mono">{room.networkName || '-'}</div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button disabled={editLocked} onClick={() => void loadRoom(room)} small>
                              {t('load', '加载')}
                            </Button>
                            <Button onClick={() => shareRoom(room.networkName || room.name || '')} disabled={locked} small>{t('share', '分享')}</Button>
                            <Button onClick={() => deleteRoom(room.networkName || room.name || '')} disabled={editLocked || (native && changed)} variant="danger">{t('delete', '删除')}</Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex justify-start">
                  <Button onClick={() => refreshRooms(false)}>{t('refresh_list', '刷新列表')}</Button>
                </div>
              </div>
            )}

            {activeTab === 'join' && (
              <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-3">
                  <SectionTitle title={t('join_room_title', '通过房间码加入')} subtitle={t('join_room_subtitle', '填写房间码和玩家名后加入远端房间')} />
                  <div className="space-y-2">
                    <label className="text-xs font-semibold text-text">{t('room_code', '房间码')}</label>
                    <input disabled={locked} type="password" autoComplete="off" maxLength={8192} aria-label={t('room_code')} value={joinRoomCode} onChange={(e) => setJoinRoomCode(e.target.value)} placeholder="ESR://…" className="ui-input w-full font-mono" />
                  </div>
                  <div className="space-y-2">
                    <label className="text-xs font-semibold text-text">{t('player_name', '玩家名')}</label>
                    <div className="grid grid-cols-[1fr_auto] gap-2">
                      <input disabled={locked} aria-label={t('player_name')} value={joinPlayerName} onChange={(e) => setJoinPlayerName(e.target.value)} placeholder="Player" className="ui-input w-full" />
                      <Button disabled={locked} onClick={randomPlayerName}>{t('random', '随机')}</Button>
                    </div>
                  </div>
                  {native && <p className="text-xs text-subtext1">{t('native.inviteHint')}</p>}
                  <Button onClick={joinRoom} disabled={editLocked || !joinRoomCode.trim() || !joinPlayerName.trim()} variant="primary">
                    {joining ? t('joining', '加入中...') : native && !installStatus?.installed ? t('native.importOnly') : t('join_btn', '加入房间')}
                  </Button>
                </div>
                <InfoRow label={t('current_network', '当前网络')} value={config.networkName || '-'} />
              </div>
            )}

            {activeTab === 'info' && (
              <div className="rounded-xl border border-white/[0.08] bg-black/10 p-4">
                <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] p-4">
                  <div className="mb-4 flex items-center justify-between gap-3 border-b border-white/[0.06] pb-3">
                    <div className="flex items-center gap-2">
                      <span className="h-2 w-2 rounded-full bg-blue" />
                      <span className="text-xs font-semibold text-subtext0">{t('network_config', '网络配置')}</span>
                    </div>
                    <span className="text-[11px] text-subtext1">{t('network_config_hint', '创建房间前确认网络名、玩家名和密钥')}</span>
                  </div>
                  <div className="space-y-3">
                    <div className="grid grid-cols-[minmax(70px,100px)_minmax(0,1fr)] items-center gap-3">
                      <label className="text-sm text-text">{t('room_name', '房间名称')}:</label>
                      <input disabled={editLocked} aria-label={t('room_name')} value={config.networkName} onChange={(e) => updateConfig('networkName', e.target.value)} placeholder={t('enter_room_name', '输入房间名称')} className="ui-input w-full" />
                    </div>

                    <div className="grid grid-cols-[minmax(70px,100px)_minmax(0,1fr)_auto] items-center gap-3">
                      <label className="text-sm text-text">{t('player_name', '玩家名称')}:</label>
                      <input disabled={editLocked} aria-label={t('player_name')} value={config.machineId} onChange={(e) => updateConfig('machineId', e.target.value)} placeholder={t('enter_player_name_hint', '输入玩家名称（同一房间内不可重复）')} className="ui-input w-full" />
                      <IconButton icon={Dice5} label={t("desk:net.random")} disabled={editLocked} onClick={randomMachineId}/>
                    </div>

                    <div className="ml-[104px] rounded border border-yellow/30 bg-yellow/10 px-3 py-2 text-xs italic text-yellow">
                      {t('player_name_hint', '提醒：同一房间内玩家名称不可重复')}
                    </div>

                    <div className="grid grid-cols-[minmax(70px,100px)_minmax(0,1fr)_auto] items-center gap-3">
                      <label className="text-sm text-text">{t('room_password', '房间密码')}:</label>
                      <input disabled={editLocked} type={showPassword ? 'text' : 'password'} autoComplete="new-password" maxLength={256} aria-label={t('room_password')} value={config.networkSecret} onChange={(e) => updateConfig('networkSecret', e.target.value)} placeholder={t('enter_room_password', '输入房间密码')} className="ui-input w-full" />
                      <IconButton icon={showPassword?EyeOff:Eye} label={t(showPassword?"desk:net.hide":"desk:net.show")} disabled={editLocked} aria-pressed={showPassword} onClick={()=>setShowPassword(!showPassword)}/>
                    </div>

                    <div className="grid grid-cols-[minmax(70px,100px)_minmax(0,1fr)] items-center gap-3">
                      <label className="text-sm text-text">{t('local_ip', '本机IP')}:</label>
                      <div className="flex flex-wrap items-center gap-3">
                        <label className="flex items-center gap-2 text-sm text-text">
                          <Toggle label={t('auto_dhcp')} checked={config.useDhcp} onChange={value=>updateConfig('useDhcp',value)} disabled={editLocked}/>
                          {t('auto_dhcp', '自动分配(DHCP)')}
                        </label>
                        <input disabled={editLocked||config.useDhcp} aria-label={t('local_ip')} value={config.peerIp} onChange={(e) => updateConfig('peerIp', e.target.value)} placeholder={t('dhcp_placeholder', '将自动分配IP地址')} className="input-field w-[224px] px-3 py-2.5 text-sm disabled:opacity-50" />
                      </div>
                    </div>

                    <div className="grid grid-cols-[minmax(70px,100px)_minmax(0,1fr)] items-center gap-3">
                      <label className="text-sm text-text">{t('public_server', '公共服务器')}:</label>
                      <input readOnly aria-label={t('public_server')} value={getSelectedPublicServerHosts().join(', ') || 'tcp://public.easytier.top:11010'} className="input-field min-w-0 w-full px-3 py-2.5 font-mono text-sm text-subtext0" />
                    </div>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-green/20 bg-green/5 px-4 py-3">
                  <div className="flex items-center gap-2 text-xs text-subtext0">
                    <span className="h-2 w-2 rounded-full bg-green" />
                    <span>{native ? t('native.storageHint') : t('beginner_tip', '小白用户：高级设置和公益服务器保持默认就行')}</span>
                  </div>
                  <Button icon={Save} variant="primary" disabled={editLocked} onClick={createRoom}>{t('create_room')}</Button>
                </div>
              </div>
            )}

            {activeTab === 'advanced' && (
              <div className="rounded-xl border border-white/[0.08] bg-black/10 p-4">
                <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] p-4">
                  <div className="mb-4 flex items-center justify-between gap-3 border-b border-white/[0.06] pb-3">
                    <div className="flex items-center gap-2">
                      <span className="h-2 w-2 rounded-full bg-blue" />
                      <span className="text-xs font-semibold text-subtext0">{t('advanced_title', '高级设置')}</span>
                    </div>
                    <span className="text-[11px] text-subtext1">{t('advanced_title_hint', '保持默认即可，启动异常时再调整')}</span>
                  </div>

                  <div className="grid grid-cols-1 gap-x-16 gap-y-4 md:grid-cols-2">
                    {renderAdvancedToggle('encryption', t('enable_encryption', '启用加密'))}
                    {renderAdvancedToggle('ipv6', t('enable_ipv6', '启用IPv6'))}
                    {renderAdvancedToggle('latencyFirst', t('latency_first', '延迟优先'))}
                    {renderAdvancedToggle('multiThread', t('multi_thread', '使用多线程运行'))}
                  </div>

                  <div className="my-4 rounded-lg border border-yellow/20 bg-yellow/5 px-3 py-2 text-xs text-yellow">
                    {t('advanced_hint', '提醒：若启动失败可尝试取消勾选「启用IPv6」，其他选项尽量不要动')}
                  </div>

                  <div className="space-y-4">
                    {native ? <Notice>{t('native.systemHint')}</Notice> : (
                      <>
                        <div className="flex items-center gap-2 pt-1 text-xs font-semibold text-green">
                          <span className="h-px flex-1 bg-green/20" />
                          <span>{t('game_network_optimization', '游戏联机优化')}</span>
                          <span className="h-px flex-1 bg-green/20" />
                        </div>
                        <div className="grid grid-cols-1 gap-x-16 gap-y-4 md:grid-cols-2">
                          {renderAdvancedToggle('winipBroadcast', t('enable_winip_broadcast', '启用WinIPBroadcast'))}
                          {renderAdvancedToggle('autoMetric', t('auto_metric_network', '自动优化网卡跃点'))}
                        </div>
                      </>
                    )}

                    <div className="flex items-center gap-2 pt-2 text-xs font-semibold text-yellow">
                      <span className="h-px flex-1 bg-yellow/20" />
                      <span>{t('easytier_acceleration', 'EasyTier 网络加速')}</span>
                      <span className="h-px flex-1 bg-yellow/20" />
                    </div>
                    <div className="grid grid-cols-1 gap-x-16 gap-y-4 md:grid-cols-2">
                      {renderAdvancedToggle('kcpProxy', t('enable_kcp_proxy', '启用KCP代理'))}
                      {renderAdvancedToggle('quicProxy', t('enable_quic_proxy', '启用QUIC代理'))}
                      {renderAdvancedToggle('smoltcp', t('enable_smoltcp', '启用用户态网络栈'))}
                      {renderAdvancedToggle('compression', t('enable_compression', '启用压缩算法'))}
                      {renderAdvancedToggle('tcpListen', t('listen_tcp', '监听TCP'))}
                      <Button icon={BookOpen} onClick={showAdvancedParamHelp}>
                        {t('parameter_detail', '参数详解')}
                      </Button>
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-1 gap-x-16 gap-y-2 md:grid-cols-2">
                    <div className="flex flex-wrap gap-2">
                      {!native && <Button icon={Activity} onClick={showOptimizationDetails}>{t('view_status', '查看状态')}</Button>}
                      <Button icon={FileText} onClick={showConfigFile} variant="primary">{t('config_file', '配置文件')}</Button>
                    </div>
                    <div />
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'servers' && (
              <div className="flex min-h-0 flex-1 flex-col space-y-3">
                {native && <Notice>{t('native.relayHint')}</Notice>}
                <div className="rounded-xl border border-white/[0.06] bg-black/10 p-2">
                  <div className="overflow-hidden rounded-lg border border-white/[0.06] bg-black/15">
                    {getSortedPublicServers().map((server, index) => {
                      const latency = serverLatencies[server.id]
                      const selected = config.publicServers.includes(server.id)
                      const latencyTone = latency === -1
                        ? 'border-red/25 bg-red/10 text-red'
                        : latency == null
                          ? 'border-white/[0.08] bg-white/[0.04] text-subtext1'
                          : latency < 100
                            ? 'border-green/25 bg-green/10 text-green'
                            : 'border-yellow/25 bg-yellow/10 text-yellow'
                      return (
                        <div
                          key={server.id}
                          className={`flex min-h-[58px] cursor-pointer items-center justify-between gap-4 px-3 py-2.5 transition-colors ${index > 0 ? 'border-t border-white/[0.05]' : ''} ${selected ? 'bg-blue/10' : 'hover:bg-white/[0.03]'}`}
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            <Toggle checked={selected} disabled={editLocked} label={t(server.nameKey,server.nameDefault)} onChange={()=>togglePublicServer(server.id)}/>
                            <div className="min-w-0">
                              <div className="truncate text-sm font-semibold text-text">{t(server.nameKey, server.nameDefault)}</div>
                              <div className="truncate font-mono text-[11px] text-subtext1">
                                {server.host}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {native && selected && (
                              <Button
                                small
                                loading={measuring === server.id}
                                disabled={locked || changed || !base?.publicServers.includes(server.id)}
                                onClick={() => void testRelay(server)}
                              >
                                {t('native.testRelay')}
                              </Button>
                            )}
                            <span className={`w-[76px] shrink-0 rounded-md border px-2 py-1 text-center font-mono text-[11px] font-semibold ${latencyTone}`}>
                              {latency == null ? native ? '—' : t('latency_testing', '检测中') : latency === -1 ? t('latency_failed', '超时') : `${latency}ms`}
                            </span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}
          </section>


        </div>

        <aside className="min-w-0 space-y-4">


          <section className="glass-card flex min-h-0 flex-1 flex-col space-y-4 p-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <SectionTitle title={t('peers_title', '组队房间信息')} />
              <Button disabled={locked || (native && !running)} onClick={() => refreshPeers(false)}>{t('refresh', '刷新')}</Button>
            </div>
            {running && peersProblem ? <Notice tone="warn">{peersProblem}</Notice> : peers.length === 0 ? (
              <div className="min-h-0 flex-1">
                <EmptyBox>
                  <div>
                    <div className="text-text font-medium">{t('no_peers', '暂无对端连接')}</div>
                    <div className="mt-1 text-xs">{t('no_peers_hint', '启动网络并加入同一房间后会显示玩家。')}</div>
                  </div>
                </EmptyBox>
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-x-auto rounded-xl border border-white/[0.06] bg-black/10">
                <table className="w-full text-xs">
                  <thead className="bg-white/[0.04] text-subtext0">
                    <tr>
                      <th className="text-left px-3 py-2">{t('virtual_ip', '虚拟IP地址')}</th>
                      <th className="text-left px-3 py-2">{t('player_name', '玩家名称')}</th>
                      <th className="text-right px-3 py-2">{t('latency', '延迟')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {peers.map((peer, idx) => (
                      <tr key={idx} className="border-t border-white/[0.06]">
                        <td className="px-3 py-2 text-green font-mono">{peer.ip}</td>
                        <td className="px-3 py-2 text-text font-mono">{peer.hostname}</td>
                        <td className="px-3 py-2 text-right text-yellow font-mono">{peer.latency}ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {native ? <PerformanceSettings locked={locked} running={running} setBusy={setOptimizing} /> : (
            <section className="glass-card p-4 space-y-4">
              <h3 className="text-sm font-semibold text-text">{t('optimization_tools', '网络优化工具')}</h3>
              <div className="space-y-2">
                <InfoRow label={t('ip_broadcast', 'IP 广播')} value={ipBroadcast ? t('running', '运行中') : t('not_running', '未运行')} tone={ipBroadcast ? 'success' : 'danger'} />
                <InfoRow label={t('metric_optimization', '跃点优化')} value={optimized ? t('optimized', '已优化') : t('not_optimized', '未优化')} tone={optimized ? 'success' : 'danger'} />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button onClick={refreshOptimizationStatus} disabled={locked}>{optimizing ? t('processing', '处理中...') : t('refresh_status', '刷新状态')}</Button>
                <Button icon={Activity} onClick={showOptimizationDetails} disabled={locked}>{t('detail_status', '详细状态')}</Button>
              </div>
              <div className="grid grid-cols-2 gap-2 network-actions">
                <Button onClick={applyOptimization} disabled={locked} variant="primary">{t('apply_optimization', '应用优化')}</Button>
                <Button onClick={restoreOptimization} disabled={locked}>{t('restore_network', '恢复默认')}</Button>
              </div>
            </section>
          )}

          <section className="glass-card p-4 space-y-4">
            <h3 className="text-sm font-semibold text-text">{t('log_title', '运行日志')}</h3>
            <div className="flex flex-wrap items-center justify-between gap-4">

              <Button onClick={clearLogs}>{t('clear_log', '清除日志')}</Button>
            </div>
            <textarea
              readOnly
              value={logs.length ? logs.join('\n') : t('log_empty', '等待日志...')}
              aria-label={t('log_title', '运行日志')}
              className="w-full h-64 resize-y overflow-y-auto rounded-xl border border-white/[0.06] bg-black/20 p-3 text-xs font-mono whitespace-pre-wrap text-subtext0 outline-none"
            />
          </section>
        </aside>
      </div>

      {!native && showOptimizationDetail && optimizationDetail && (
        <Modal wide open title={t('network_interface_details')} locked={optimizing} onClose={()=>setShowOptimizationDetail(false)}>
            <div className="ui-stack">
              <div className="rounded-lg border border-white/[0.06] bg-black/10 p-3">
                <div className="mb-3 flex items-center justify-between gap-3">
                  <h4 className="text-xs font-semibold text-subtext1">{t('all_interfaces', '所有接口')}</h4>
                  <Button icon={Activity} onClick={showOptimizationDetails} disabled={locked} variant="primary" small>{t('refresh', '刷新')}</Button>
                </div>
                <div className="overflow-x-auto rounded-lg border border-white/[0.06]">
                  <table className="w-full min-w-[560px] text-xs">
                    <thead className="bg-white/[0.06] text-text">
                      <tr>
                        <th className="px-3 py-2 text-left">{t('interface_name', '接口名称')}</th>
                        <th className="px-3 py-2 text-left">{t('metric', '跃点')}</th>
                        <th className="px-3 py-2 text-left">MTU</th>
                        <th className="px-3 py-2 text-left">{t('state', '状态')}</th>
                        <th className="px-3 py-2 text-left">{t('type', '类型')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {optimizationDetail.interfaces.length ? optimizationDetail.interfaces.map((item) => (
                        <tr key={`${item.name}-${item.metric}-${item.mtu}`} className="border-t border-white/[0.06]">
                          <td className="px-3 py-2 text-text">{item.name}</td>
                          <td className="px-3 py-2 font-mono text-yellow">{item.metric}</td>
                          <td className="px-3 py-2 font-mono text-text">{item.mtu}</td>
                          <td className="px-3 py-2 text-text">{item.state}</td>
                          <td className="px-3 py-2 text-text">{item.type}</td>
                        </tr>
                      )) : (
                        <tr>
                          <td colSpan={5} className="px-3 py-6 text-center text-subtext1">{t('cannot_get_network_interfaces', '无法获取网络接口信息')}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
              <div className="rounded-lg border border-white/[0.06] bg-black/10 p-3">
                <h4 className="mb-2 text-xs font-semibold text-subtext1">{t('optimization_status', '优化状态')}</h4>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <InfoRow label={t('ip_broadcast', 'IP 广播')} value={optimizationDetail.ipBroadcast ? t('running', '运行中') : t('not_running', '未运行')} tone={optimizationDetail.ipBroadcast ? 'success' : 'danger'} />
                  <InfoRow label={t('metric_optimization', '跃点优化')} value={optimizationDetail.metricOptimized ? t('optimized', '已优化') : t('not_optimized', '未优化')} tone={optimizationDetail.metricOptimized ? 'success' : 'danger'} />
                </div>
              </div>
            </div>
        </Modal>
      )}

      {manualInvite && (
        <Modal open title={t('native.copyInvite')} onClose={() => setManualInvite('')}>
          <div className="ui-stack">
            <Notice tone="warn">{t('native.copyManually')}</Notice>
            <textarea
              aria-label={t('room_code')}
              value={manualInvite}
              readOnly
              autoFocus
              spellCheck={false}
              rows={5}
              onFocus={(event) => event.currentTarget.select()}
              className="ui-input font-mono can-copy"
            />
            <Button className="self-end" onClick={() => setManualInvite('')}>{t('desk:close')}</Button>
          </div>
        </Modal>
      )}

      {configFileDialog && (
        <Modal wide open title={t('config_file_title')} onClose={()=>setConfigFileDialog(null)}>
            <div className="ui-stack">
              <div className="break-all rounded-lg border border-white/[0.06] bg-black/10 p-3 font-mono text-[11px] text-subtext0">
                {native ? t('native.previewHint') : configFileDialog.path}
              </div>
              <textarea aria-label={t('config_file_title')} readOnly value={configFileDialog.content} className="ui-input code-view h-[42vh] resize-none"/>
              {!native && <div className="text-xs italic text-yellow">{t('config_file_hint', '这是当前配置生成的 TOML 文件内容，启动 EasyTier 时会使用该配置。')}</div>}
            </div>
        </Modal>
      )}

      {showParamsHelp && (
        <Modal wide open title={t('params_help_title')} onClose={()=>setShowParamsHelp(false)}>
            <div className="ui-stack">
              <InfoRow label={uiI18n.t('common:ui.kcp_proxy')} value={uiI18n.t('common:ui.improves_udp_forwarding_on_unreliable_networks_enabled_by_default')} />
              <InfoRow label={uiI18n.t('common:ui.quic_proxy')} value={uiI18n.t('common:ui.uses_a_quic_transport_proxy_enabled_by_default')} />
              <InfoRow label={uiI18n.t('common:ui.prefer_low_latency')} value={uiI18n.t('common:ui.prefers_low_latency_routes_enabled_by_default')} />
              <InfoRow label={uiI18n.t('common:ui.multiple_threads')} value={uiI18n.t('common:ui.runs_easytier_on_multiple_threads_enabled_by_default')} />
              <InfoRow label={uiI18n.t('common:ui.encryption')} value={uiI18n.t('common:ui.encrypts_network_traffic_enabled_by_default')} />
              <InfoRow label="IPv6" value={uiI18n.t('common:ui.try_disabling_this_if_startup_fails_otherwise_keep_the_default')} />
              <InfoRow label={uiI18n.t('common:ui.user_space_network_stack')} value={uiI18n.t('common:ui.compatibility_option_leave_disabled_for_normal_connections')} />
              <InfoRow label={uiI18n.t('common:ui.compression')} value={uiI18n.t('common:ui.may_reduce_bandwidth_use_at_the_cost_of_cpu_usage')} />
              <InfoRow label={uiI18n.t('common:ui.listen_on_tcp')} value={uiI18n.t('common:ui.uses_a_tcp_listening_port_usually_leave_disabled')} />
            </div>
        </Modal>
      )}
    </div>
  )
}
