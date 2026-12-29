import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RotateCcw, Save } from 'lucide-react'
import { Busy, Button, Modal, Notice, Segments, Toggle, readableError } from './UI'
import { useLeaveGuard, useOperation } from '../hooks/useManager'
import { splitFlags } from '../utils/presetDraft'
import type { NighterConfig } from '../types'

const flags = [
  ['--no-boot-boost', 'no_boot_boost_desc'],
  ['--show-logos', 'show_logos_desc'],
  ['--skip-steam-init', 'skip_steam_desc'],
  ['--online', 'online_desc'],
  ['--disable-arxan', 'disable_arxan_desc'],
  ['-d', 'diagnostics_desc'],
] as const
const normalize = (params: string[]) => params.map((p) => (p === '--diagnostics' ? '-d' : p))
export const nativeOptions = flags.filter(([flag]) => ['--no-boot-boost', '--show-logos', '-d'].includes(flag))
export const nativeParams = (values: string[]) => {
  const selected = new Set(normalize(values))
  return nativeOptions.map(([flag]) => flag).filter((flag) => selected.has(flag))
}
const defaults = {
  forceUnlockDeepNight: true,
  bypassOnlineCheck: false,
  forceDeepNight: { enable: false, level: 3 },
}
type Settings = Omit<NighterConfig, 'superNightLordList'>

// Existing Nighter lists can have repeated entries. Preserve their order and
// multiplicity and accept either comma on a Chinese keyboard.
export function parseNightLords(text: string): number[] | null {
  if (text.length > 16_384) return null
  if (!text.trim()) return []
  const entries = text.split(/[,，]/).map((part) => part.trim())
  if (entries.length > 4096 || entries.some((item) => !/^[0-6]$/.test(item))) return null
  return entries.map(Number)
}

export default function NightSettings({
  mode,
  onClose,
  onBusyChange,
}: {
  mode: 'params' | 'nighter'
  onClose: () => void
  onBusyChange: (v: boolean) => void
}) {
  const { t, i18n } = useTranslation('quick_launch_page')
  const native = import.meta.env.MODE === 'tauri' || (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)
  const local = (zh: string, en: string) => i18n.language.startsWith('en') ? en : zh
  const { busy, run } = useOperation(onBusyChange)
  const [text, setText] = useState('')
  const [initial, setInitial] = useState('')
  const [config, setConfig] = useState<Settings>(defaults)
  const [lords, setLords] = useState('')
  const [originalLords, setOriginalLords] = useState('')
  const [version, setVersion] = useState<string>()
  const [profile, setProfile] = useState<string>()
  const [reading, setReading] = useState(true),
    [error, setError] = useState(''),
    [installed, setInstalled] = useState(true)
  const [dirty, setDirty] = useState(false)
  const canLeave = useLeaveGuard(dirty)
  const isParams = mode === 'params'
  const lordIds = native && !isParams ? parseNightLords(lords) : undefined
  useEffect(() => {
    let alive = true
    async function read() {
      setError('')
      setReading(true)
      setInstalled(true)
      setVersion(undefined)
      setProfile(undefined)
      setDirty(false)
      const api = window.electronAPI
      if (isParams) {
        const result = await api.getLaunchParams()
        if (alive) {
          const value = (native ? nativeParams(result.params) : normalize(result.params)).join(' ')
          if (native && !result.version) throw Error(local('请刷新启动参数。', 'Refresh the launch options.'))
          setVersion(result.version)
          setInitial(value)
          setText(value)
        }
      } else {
        const state = await api.nighterIsInstalled()
        if (!alive) return
        if (state.error) throw Error(state.error)
        if (!state.installed) {
          if (alive) setInstalled(false)
          return
        }
        const result = await api.nighterLoadConfig()
        if (!alive) return
        if (!result.success || !result.config || (native && !result.version)) {
          throw Error(result.error || local('读取 Nighter 配置失败。', 'Could not read Nighter settings.'))
        }
        setProfile(result.profileName)
        setVersion(result.version)
        const { superNightLordList, ...options } = result.config
        const ids = superNightLordList.join(', ')
        setOriginalLords(ids)
        setLords(ids)
        setConfig(options)
      }
    }
    read()
      .catch((e) => {
        if (alive) setError(readableError(e))
      })
      .finally(() => {
        if (alive) setReading(false)
      })
    return () => {
      alive = false
    }
  }, [mode, native])
  const setParams = (value: string) => {
    const next = native ? nativeParams(splitFlags(value)).join(' ') : value
    setText(next)
    setDirty(next !== initial)
  }
  const updateLords = (value: string) => {
    setLords(value)
    setDirty(true)
  }
  const patch = (value: Partial<Settings>) => {
    setConfig({ ...config, ...value })
    setDirty(true)
  }
  const close = async () => {
    if (!busy && (await canLeave())) onClose()
  }
  const save = () =>
    void run(
      async () => {
        const api = window.electronAPI
        if (lordIds === null) throw Error(t('nighter_lords_invalid'))
        const settings = lordIds && lords !== originalLords ? { ...config, superNightLordList: lordIds } : config
        const result = isParams
          ? await api.saveLaunchParams(native ? nativeParams(splitFlags(text)) : normalize(splitFlags(text)), version)
          : await api.nighterSaveConfig(settings, version)
        if (!result.success) throw Error(result.error || t('save_failed'))
        onClose()
      },
      t(isParams ? 'params_saved' : 'nighter_config_saved')
    )
  const params = normalize(splitFlags(text))
  const disabled = reading || !installed || !!error || busy
  return (
    <Modal
      title={t(isParams ? 'params_dialog_title' : 'nighter_title')}
      open
      locked={busy}
      onClose={() => void close()}
      footer={
        <>
          <Button
            className="mr-auto"
            disabled={disabled}
            icon={RotateCcw}
            onClick={() => {
              if (isParams) return setParams(native ? '' : '--skip-steam-init --online')
              setLords(originalLords)
              patch(defaults)
            }}
          >
            {t('reset')}
          </Button>
          <Button disabled={busy} onClick={() => void close()}>
            {t('cancel')}
          </Button>
          <Button variant="primary" icon={Save} loading={busy} disabled={disabled || !dirty || lordIds === null} onClick={save}>
            {t('save')}
          </Button>
        </>
      }
    >
      {reading ? (
        <Busy />
      ) : error ? (
        <Notice tone="danger">{error}</Notice>
      ) : !installed ? (
        <Notice tone="warn">{t('nighter_warning')}</Notice>
      ) : isParams ? (
        <div className="ui-stack">
          <p className="ui-muted">{native
            ? [t('desk:pre.nativeDefaultsHint'), t('desk:pre.nativeResetHint')].join(' ')
            : t('desk:pre.defaultsHint')}</p>
          {(native ? nativeOptions : flags).map(([flag, key]) => (
            <div key={flag} className="ui-row">
              <span>{t(key)}</span>
              <code className="ml-auto ui-muted">{flag}</code>
              <Toggle
                label={t(key)}
                checked={params.includes(flag)}
                disabled={busy}
                onChange={(on) => setParams((on ? [...params, flag] : params.filter((p) => p !== flag)).join(' '))}
              />
            </div>
          ))}
          <label className="ui-field">
            <span>{t('current_params')}</span>
            <textarea
              className="ui-input font-mono"
              rows={2}
              disabled={busy}
              readOnly={native}
              value={text}
              spellCheck={false}
              onChange={(e) => setParams(e.target.value)}
            />
          </label>
        </div>
      ) : (
        <div className="ui-stack">
          {native && (
            <p className="ui-muted">{local('当前方案', 'Profile')} · {profile || t('desk:default')}</p>
          )}
          {(['forceUnlockDeepNight', 'bypassOnlineCheck', 'forceDeepNight'] as const).map((key) => {
            if (native && key === 'bypassOnlineCheck') return null
            const label = t(key === 'forceUnlockDeepNight' ? 'nighter_unlock' : key === 'forceDeepNight' ? 'nighter_enable_force' : 'nighter_bypass')
            return (
              <div key={key} className="ui-row">
                <span className="flex-1">{label}</span>
                <Toggle
                  label={label}
                  checked={key === 'forceDeepNight' ? config.forceDeepNight.enable : config[key]}
                  disabled={busy}
                  onChange={(on) =>
                    patch({ [key]: key === 'forceDeepNight' ? { ...config.forceDeepNight, enable: on } : on })
                  }
                />
              </div>
            )
          })}
          <div className="ui-row">
            <span className="flex-1">{t('nighter_level')}</span>
            <Segments
              label={t('nighter_level')}
              disabled={busy || !config.forceDeepNight.enable}
              value={String(config.forceDeepNight.level)}
              items={['1', '2', '3', '4', '5'].map((value) => ({ label: value, value }))}
              onChange={(value) => patch({ forceDeepNight: { ...config.forceDeepNight, level: Number(value) } })}
            />
          </div>
          {native && (
            <div className="ui-field">
              <label htmlFor="nighter-lords">{t('nighter_lords')}</label>
              <div className="ui-row">
                <input
                  className="ui-input flex-1 min-w-0"
                  id="nighter-lords"
                  aria-describedby="nighter-lords-note"
                  aria-invalid={lordIds === null}
                  disabled={busy}
                  spellCheck={false}
                  value={lords}
                  onChange={(event) => updateLords(event.target.value)}
                />
                <Button small disabled={busy} onClick={() => updateLords('0, 1, 2, 3, 4, 5, 6')}>
                  {t('nighter_lords_all')}
                </Button>
              </div>
              {lordIds === null ? (
                <span id="nighter-lords-note" className="text-xs text-red" role="alert">{t('nighter_lords_invalid')}</span>
              ) : (
                <span id="nighter-lords-note" className="ui-muted">{t('nighter_lords_hint')}</span>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}
