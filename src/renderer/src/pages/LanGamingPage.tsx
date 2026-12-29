import { Heading, Button, Badge, useUI } from '../components/UI'
import { useLeaveGuard } from '../hooks/useManager'
import { RefreshCw, Save, Play, FolderSearch, FileCheck2, LogOut, PackageOpen } from 'lucide-react'
import OnlineFixPanel from '../components/OnlineFixPanel'
import { useCachedStatus } from '../hooks/useCachedStatus'
import uiI18n from '../i18n'
import { useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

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

function InfoPanel({ children }: { children: ReactNode }) {
  return <div className="rounded-xl border border-white/[0.06] bg-black/15 p-4">{children}</div>
}

function HelpBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="h-[138px] overflow-x-hidden overflow-y-auto rounded-xl border border-white/[0.06] bg-black/15 p-4">
      <h4 className="mb-2 text-xs font-semibold text-yellow">{title}</h4>
      <div className="break-all text-xs leading-relaxed text-subtext0 whitespace-pre-line">{children}</div>
    </div>
  )
}

export default function LanGamingPage({ onBusyChange, onNavigate }: { onBusyChange?: (value: boolean) => void; onNavigate?: (tab: string) => void }) {
  const { t } = useTranslation('lan_gaming_page')
  const [name, setName] = useState('Player')
  const [steamId, setSteamId] = useState('76561197960287930')
  const ui=useUI()
  const setStatus=(message:string,ok=false)=>ui.toast(message,ok?'success':'danger')
  const [busy, setBusy] = useState(false)
  const [onlineFixBusy, setOnlineFixBusy] = useState(false)
  const [base, setBase]=useState<{name:string;steamId:string}|null>(null)
  const locked = busy || onlineFixBusy
  const dirty=!!base&&(name!==base.name||steamId!==base.steamId)
  useLeaveGuard(dirty)
  useEffect(() => { onBusyChange?.(locked); return () => onBusyChange?.(false) }, [locked, onBusyChange])
  const [eslDeployed, setEslDeployed] = useCachedStatus("LanGamingPage.eslDeployed", false)
  const [, setDllInjected] = useState(false)
  const [isLanMode, setIsLanMode] = useState(false)
  const [deployProgress, setDeployProgress] = useState(0)

  const refreshStatus = async () => {
    setBusy(true)
    try {
      const [esl, dll] = await Promise.all([
        window.electronAPI.eslGetStatus(),
        window.electronAPI.eslCheckDll(),
      ])
      setEslDeployed(esl.deployed)
      setDeployProgress(esl.progress || 0)
      setDllInjected(dll.injected)
      setIsLanMode(Boolean(dll.lanModeActive || dll.injected))
    } catch (e) {
      setStatus(uiI18n.t('common:ui.failed_to_refresh_status_v0', { v0: getErrorMessage(e) }))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    window.electronAPI.eslReadConfig()
      .then((config) => {
        setBase({name:config.name,steamId:config.steamId})
        setName(config.name)
        setSteamId(config.steamId)
      })
      .catch((e) => setStatus(uiI18n.t('common:ui.failed_to_read_configuration_v0', { v0: getErrorMessage(e) })))
    refreshStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const deploy = async () => {
    setBusy(true)
    setDeployProgress(0)
    try {
      const result = await window.electronAPI.eslDeploy()
      if (result.success) {
        setEslDeployed(true)
        setDeployProgress(100)
      }
      setStatus(result.success ? t('deploy_done', 'ESL 环境部署完成') : (result.error || uiI18n.t('common:ui.deployment_failed')), result.success)
      await refreshStatus()
    } catch (e) {
      setStatus(uiI18n.t('common:ui.deployment_failed_v0', { v0: getErrorMessage(e) }))
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    if (!name.trim() || !steamId.trim()) { setStatus(t('config_empty', '玩家名和 Steam ID 不能为空')); return }
    if (!/^76\d{15}$/.test(steamId.trim())) { setStatus(t('error.steamid_invalid', 'Steam ID 格式错误，应为 76 开头的 17 位数字')); return }
    setBusy(true)
    try {
      const result = await window.electronAPI.eslWriteConfig({ name:name.trim(), steamId:steamId.trim() })
      if(result.success){setName(name.trim());setSteamId(steamId.trim());setBase({name:name.trim(),steamId:steamId.trim()})}
      setStatus(result.success ? t('config_saved', '配置已保存') : (result.error || uiI18n.t('common:ui.save_failed')), result.success)
    } catch (e) {
      setStatus(uiI18n.t('common:ui.save_failed_v0', { v0: getErrorMessage(e) }))
    } finally {
      setBusy(false)
    }
  }

  const launch = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.eslLaunchLoader()
      if (result.success) setIsLanMode(true)
      setStatus(result.success ? t('launched', '局域网客户端已启动') : (result.error || uiI18n.t('common:ui.launch_failed')), result.success)
      await refreshStatus()
    } catch (e) {
      setStatus(uiI18n.t('common:ui.launch_failed_v0', { v0: getErrorMessage(e) }))
    } finally {
      setBusy(false)
    }
  }

  const exitLan = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.eslExitLan()
      if (result.success) {
        setDllInjected(false)
        setIsLanMode(false)
      }
      setStatus(result.message || result.error || '', result.success)
      await refreshStatus()
    } catch (e) {
      setStatus(uiI18n.t('common:ui.exit_failed_v0', { v0: getErrorMessage(e) }))
    } finally {
      setBusy(false)
    }
  }

  const checkDll = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.eslCheckDll()
      setDllInjected(result.injected)
      setIsLanMode(Boolean(result.lanModeActive || result.injected))
      setStatus(result.message || result.error || '', !result.error)
    } catch (e) {
      setStatus(uiI18n.t('common:ui.dll_check_failed_v0', { v0: getErrorMessage(e) }))
    } finally {
      setBusy(false)
    }
  }

  const locateSave = async () => {
    setBusy(true)
    try {
      const result = await window.electronAPI.eslLocateSave()
      if (result.success && result.steamId) {
        setSteamId(result.steamId)
        setStatus(t('save_located', { steamId: result.steamId }),true)
      } else {
        setStatus(result.error || uiI18n.t('common:ui.unable_to_detect_steam_id'))
      }
    } catch (e) {
      setStatus(uiI18n.t('common:ui.failed_to_locate_saves_v0', { v0: getErrorMessage(e) }))
    } finally {
      setBusy(false)
    }
  }

  const readyToLaunch = !!base && !dirty && eslDeployed && Boolean(name.trim()) && /^76\d{15}$/.test(steamId.trim())

  return (
    <div className="w-full space-y-4">
      <Heading title={t('page_title')} details={dirty&&<Badge tone="warn">{uiI18n.t('desk:dirty')}</Badge>}>
        <Button icon={RefreshCw} disabled={locked} onClick={refreshStatus}>{uiI18n.t('desk:refresh')}</Button>
      </Heading>

      <OnlineFixPanel blocked={busy} onBusyChange={setOnlineFixBusy} onNavigate={onNavigate} />

      <section className="feature-card p-4 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <SectionTitle title={t('section.esl_status', 'ESL 工具状态')} />
          <div className="flex flex-wrap justify-end gap-2">
            <StatusBadge ok={eslDeployed} okText={uiI18n.t('common:ui.esl_ready')} badText={uiI18n.t('common:ui.esl_missing')} />
            <StatusBadge ok={isLanMode} okText={uiI18n.t('common:ui.lan_enabled')} badText={uiI18n.t('common:ui.lan_disabled')} neutral={!isLanMode && eslDeployed} />
          </div>
        </div>

        <InfoPanel>
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="flex-1">
              <div className={`text-sm font-semibold ${eslDeployed ? 'text-green' : 'text-red'}`}>
                {eslDeployed ? uiI18n.t('common:ui.esl_is_deployed_configure_your_player_information_next') : uiI18n.t('common:ui.esl_is_missing_download_or_deploy_it_first')}
              </div>
              <p className="page-subtitle">{uiI18n.t('common:ui.deploy_esl_first_then_save_your_steam_id_and_player_name')}</p>
              {(busy || deployProgress > 0) && (
                <div className="mt-3 space-y-1.5">
                  <div className="h-2 overflow-hidden rounded-full bg-black/25">
                    <div className="h-full rounded-full bg-blue transition-[width]" style={{ width: `${deployProgress}%` }} />
                  </div>
                  <div className="text-[11px] text-subtext1">{uiI18n.t('common:ui.esl_deployment')}{deployProgress}%</div>
                </div>
              )}
            </div>
            <Button icon={PackageOpen} onClick={deploy} disabled={locked || eslDeployed} variant="primary">
              {busy ? t('deploying', '处理中...') : eslDeployed ? uiI18n.t('common:ui.deployed') : t('deploy_btn', '部署 ESL 环境')}
            </Button>
          </div>
        </InfoPanel>
      </section>

      <div className="grid min-h-0 flex-1 grid-cols-2 gap-4">
        <section className="glass-card flex min-h-0 flex-col space-y-4 p-4">
          <SectionTitle title={t('section.lan_config', '局域网配置')} />

          <div className="space-y-4">
            <div className="space-y-2">
              <label className="text-xs font-semibold text-text">{t('label.steamid', 'Steam ID')}</label>
              <div className="grid grid-cols-[1fr_auto] gap-2">
                <input value={steamId} disabled={locked} aria-label="Steam ID" onChange={(e) => setSteamId(e.target.value)} className="ui-input w-full font-mono" placeholder={t('placeholder.steamid', '例如: 76561198368389836')} />
                <Button icon={FolderSearch} onClick={locateSave} disabled={locked} title={t('tooltip.locate_save', '定位存档文件夹')}>{uiI18n.t('common:ui.locate')}</Button>
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-semibold text-text">{t('label.player_name', '玩家名称')}</label>
              <input value={name} disabled={locked} aria-label={t('label.player_name')} onChange={(e) => setName(e.target.value)} className="ui-input w-full" placeholder={t('placeholder.player_name', '输入虚拟 Steam 玩家名称')} />
            </div>

            <Button icon={Save} onClick={save} disabled={locked || !base} variant="primary" className="w-full">
              {t('button.save_config', '保存配置')}
            </Button>
          </div>
        </section>

        <section className="glass-card flex min-h-0 flex-col space-y-4 p-4">
          <div className="flex items-start justify-between gap-4">
            <SectionTitle title={t('section.launch', '进入局域网联机模式')} />
            <StatusBadge ok={readyToLaunch} okText={uiI18n.t('common:ui.ready')} badText={uiI18n.t('common:ui.setup_required')} neutral={!readyToLaunch} />
          </div>

          <InfoPanel>
            <div className="space-y-2 text-xs text-subtext0">
              <div className="flex justify-between gap-4"><span>{uiI18n.t('common:ui.esl_environment')}</span><span className={eslDeployed ? 'text-green' : 'text-red'}>{eslDeployed ? uiI18n.t('common:ui.deployed') : uiI18n.t('common:ui.not_deployed')}</span></div>
              <div className="flex justify-between gap-4"><span>Steam ID</span><span className={/^76\d{15}$/.test(steamId.trim()) ? 'text-green' : 'text-red'}>{/^76\d{15}$/.test(steamId.trim()) ? uiI18n.t('common:ui.valid_format') : uiI18n.t('common:ui.invalid_format')}</span></div>
              <div className="flex justify-between gap-4"><span>{uiI18n.t('common:ui.player_name')}</span><span style={{overflowWrap:"anywhere",userSelect:"text"}} className={name.trim() ? 'text-green' : 'text-red'}>{name.trim() ? name.trim() : uiI18n.t('common:ui.not_entered')}</span></div>
              <div className="flex justify-between gap-4"><span>{uiI18n.t('common:ui.lan_mode')}</span><span className={isLanMode ? 'text-green' : 'text-subtext1'}>{isLanMode ? uiI18n.t('common:ui.enabled') : uiI18n.t('common:ui.disabled')}</span></div>
            </div>
          </InfoPanel>

          {isLanMode ? (
            <div className="grid grid-cols-2 gap-2">
              <Button icon={LogOut} onClick={exitLan} disabled={locked} variant="danger">
                {t('button.exit_lan', '安全退出局域网联机')}
              </Button>
              <Button icon={FileCheck2} onClick={checkDll} disabled={locked}>
                {t('button.check_dll', '检查 DLL')}
              </Button>
            </div>
          ) : (
            <>{dirty&&<p className="ui-muted">{uiI18n.t('desk:net.saveFirst')}</p>}
            <Button icon={Play} onClick={launch} disabled={locked || !readyToLaunch} variant="primary" className="w-full">
              {t('button.launch_lan', '进入局域网联机模式')}
            </Button></>
          )}
        </section>
      </div>

      <section className="glass-card p-4 space-y-4">
        <SectionTitle title={t('section.help', '使用说明')} subtitle={uiI18n.t('common:ui.find_your_steam_id_and_set_up_lan_play')} />
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <HelpBlock title={t('help.steamid_title', 'Steam ID 获取方法')}>
            {`${t('help.steamid_method_1', '1. Steam 个人主页链接：')}\n${t('help.steamid_method_1_example', 'https://steamcommunity.com/profiles/76561198368389836/')}\n${t('help.steamid_method_1_note', '其中 76561198368389836 就是 Steam ID')}\n\n${t('help.steamid_method_2', '2. 本地存档文件夹：')}\n${t('help.steamid_method_2_example', 'C:\\Users\\用户名\\AppData\\Roaming\\Nightreign\\76561198368389836')}\n${t('help.steamid_method_2_note', '文件夹名称就是 Steam ID')}`}
          </HelpBlock>
          <HelpBlock title={t('help.usage_title', '使用步骤')}>
            {`${t('help.usage_step_1', '1. 首次启动会自动解压 ESL 工具')}\n${t('help.usage_step_2', '2. 配置 Steam ID 和玩家名称')}\n${t('help.usage_step_3', '3. 点击保存配置')}\n${t('help.usage_step_4', '4. 点击启动局域网联机')}\n${t('help.usage_step_5', '5. 程序会重新启动进入联机模式')}`}
          </HelpBlock>
          <HelpBlock title={t('help.notes_title', '注意事项')}>
            {`${t('help.notes_1', '玩家名称可随意更改')}\n${t('help.notes_2', 'Steam ID 需保证唯一性')}\n${t('help.notes_3', '确保所有玩家在同一网络环境')}\n${t('help.exit_note')}`}
          </HelpBlock>
        </div>
      </section>
    </div>
  )
}
