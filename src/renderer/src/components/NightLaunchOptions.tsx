import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import { nativeParams } from '../components/NightSettings'
import { Button, Notice, Toggle, readableError, useUI } from '../components/UI'
import { useOperation, type PageProps } from '../hooks/useManager'

const switches = [
  ['showLogos', '--show-logos'],
  ['diagnostics', '-d'],
  ['noBootBoost', '--no-boot-boost'],
] as const

// Nightreign has two legacy mirrors. Use the snapshot from the displayed editor,
// never a fresh version captured after the user clicked a switch.
export default function NightLaunchOptions({
  onBusyChange,
  disabled,
  onSaved,
}: Partial<Pick<PageProps, 'onBusyChange'>> & { disabled?: boolean; onSaved?: () => void }) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const { run, busy } = useOperation(onBusyChange)
  const [data, setData] = useState<Awaited<ReturnType<Window['electronAPI']['getLaunchParams']>>>()
  const [problem, setProblem] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let active = true
    setProblem('')
    setData(undefined)
    void window.electronAPI
      .getLaunchParams()
      .then((value) => {
        if (!value.version) throw Error(t('failed'))
        if (active) setData(value)
      })
      .catch((error) => {
        if (active) setProblem(readableError(error))
      })
    return () => {
      active = false
    }
  }, [reload, t])
  const flags = nativeParams(data?.params ?? [])
  const change = (flag: string, enabled: boolean) =>
    run(async () => {
      if (!data?.version || disabled || problem) return
      if (
        (data.legacyOptions || data.params.some((value) => !nativeParams([value]).length)) &&
        !(await ui.ask({
          title: t('nav.legacyTitle'),
          detail: t('nav.legacyInfo'),
          danger: true,
          confirm: t('save'),
        }))
      )
        return
      const next = nativeParams(enabled ? [...flags, flag] : flags.filter((value) => value !== flag))
      try {
        const result = await window.electronAPI.saveLaunchParams(next, data.version)
        if (!result.success || !result.version) throw Error(result.error || t('failed'))
        setData({ params: next, version: result.version })
        onSaved?.()
        ui.toast(t('saved'))
      } catch (error) {
        setProblem(readableError(error))
      }
    })

  return (
    <>
      {switches.map(([key, flag]) => (
        <div key={flag} className="ui-option-line">
          <span>
            {t(key)} <code className="ui-muted text-xs">{flag}</code>
          </span>
          <Toggle
            label={t(key)}
            disabled={disabled || busy || !data || !!problem}
            checked={flags.includes(flag)}
            onChange={(next) => void change(flag, next)}
          />
        </div>
      ))}
      <p className="ui-muted">{t('nav.flagsHint')}</p>
      {problem && (
        <Notice
          tone="danger"
          action={
            <Button small disabled={busy || disabled} icon={RefreshCw} onClick={() => setReload((v) => v + 1)}>
              {t('refresh')}
            </Button>
          }
        >
          {problem}
        </Notice>
      )}
    </>
  )
}
