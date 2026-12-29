import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOpen, RefreshCw, RotateCcw } from 'lucide-react'
import type { ManagerPreferences } from '../../../../shared/managerSettings'
import { manager, useOperation, type PageProps } from '../../hooks/useManager'
import { nativeDesktop } from '../../platform'
import NightLaunchOptions from '../NightLaunchOptions'
import { Busy, Button, IconButton, Notice, Toggle, readableError, useUI } from '../UI'

export default function LaunchPreferences({
  gameId,
  disabled,
  configPaused,
  onBusyChange,
  onChanged,
}: Pick<PageProps, 'gameId' | 'onBusyChange'> & { disabled: boolean; configPaused?: boolean; onChanged: () => void }) {
  const { t } = useTranslation('desk')
  const { run, busy } = useOperation(onBusyChange)
  const ui = useUI()
  const [error, setError] = useState('')
  const [request, reload] = useState(0)
  const [launch, setLaunch] = useState<ManagerPreferences['launch']>()
  const [mirror, setMirror] = useState(0)
  const locked = busy || disabled
  useEffect(() => {
    let current = true
    setError('')
    setLaunch(undefined)
    void manager<ManagerPreferences>(gameId, 'settings')
      .then((prefs) => {
        if (current) setLaunch(prefs.launch)
      })
      .catch((e) => {
        if (current) setError(readableError(e))
      })
    return () => {
      current = false
    }
  }, [gameId, request])
  const save = (...args: unknown[]) =>
    run(async () => {
      const next = await manager<ManagerPreferences | null>(gameId, ...args)
      if (!next) return
      setLaunch(next.launch)
      setMirror((value) => value + 1)
      onChanged()
      ui.toast(t('saved'))
    })
  if (error)
    return (
      <Notice
        tone="danger"
        action={
          <Button small icon={RefreshCw} onClick={() => reload(request + 1)}>
            {t('retry')}
          </Button>
        }
      >
        {error}
      </Notice>
    )
  if (!launch) return <Busy />
  const label = t('prefs.config')
  return (
    <div className="launch-preferences">
      <label className="ui-field">
        <span>{label}</span>
        <span className="ui-row">
          <input
            className="ui-input"
            readOnly
            aria-label={label}
            value={launch.config || ''}
            title={launch.config || ''}
            placeholder={t('defaultDir')}
          />
          <IconButton
            label={t('browse') + ' · ' + label}
            small
            icon={FolderOpen}
            disabled={locked}
            onClick={() => void save('settings-browse', 'config')}
          />
          <IconButton
            label={t('reset') + ' · ' + label}
            small
            icon={RotateCcw}
            disabled={locked || !launch.config}
            onClick={() => void save('preferences', 'launch', { config: null })}
          />
        </span>
      </label>
      {configPaused && launch.config && <p className="ui-muted">{t('prefs.configPaused')}</p>}
      {nativeDesktop && gameId === 'nightreign' ? (
        <NightLaunchOptions key={mirror} disabled={locked} onBusyChange={onBusyChange} onSaved={onChanged} />
      ) : (
        <>
          {(['showLogos', 'diagnostics', 'noBootBoost'] as const).map((key) => (
            <div key={key} className="ui-option-line">
              <span>{t(key)}</span>
              <Toggle
                label={t(key)}
                disabled={locked}
                checked={launch[key]}
                onChange={(value) => void save('preferences', 'launch', { [key]: value })}
              />
            </div>
          ))}
          <p className="ui-muted">{t('nav.flagsHint')}</p>
        </>
      )}
    </div>
  )
}
