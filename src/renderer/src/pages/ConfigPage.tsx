import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileSearch, FolderOpen, Info, RefreshCw, Save } from 'lucide-react'
import { Badge, Busy, Button, Heading, Notice, readableError, type Tone } from '../components/UI'
import { useLeaveGuard, useOperation } from '../hooks/useManager'

type InfoResult = Awaited<ReturnType<Window['electronAPI']['getGameInfo']>>
interface Props {
  gamePath: string | null
  onSavePath: (path: string) => Promise<boolean>
  onBusyChange?: (state: boolean) => void
}
function Value({ label, value, tone = 'normal' }: { label: string; value: string; tone?: Tone }) {
  return (
    <div className="config-fact ui-row">
      <span className="ui-muted">{label}</span>
      <span title={value} className={'can-copy ' + tone}>
        {value}
      </span>
    </div>
  )
}
export default function ConfigPage({ gamePath, onSavePath, onBusyChange }: Props) {
  const { t } = useTranslation('config_page')
  const { busy, run } = useOperation(onBusyChange)
  const [input, setInput] = useState(gamePath || '')
  const [data, setData] = useState<InfoResult | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const dirty = input.trim() !== (gamePath || '')
  useLeaveGuard(dirty)
  useEffect(() => {
    let live = true
    setError('')
    setData(null)
    window.electronAPI
      .getGameInfo()
      .then((value) => {
        if (live) setData(value)
      })
      .catch((e) => {
        if (live) setError(readableError(e))
      })
    return () => {
      live = false
    }
  }, [reload, gamePath])
  const browse = () =>
    void run(async () => {
      const value = await window.electronAPI.browseGamePath()
      if (value) setInput(value)
    })
  const save = () =>
    void run(async () => {
      if (!input.trim()) throw Error(t('error_empty'))
      if (!(await onSavePath(input.trim()))) throw Error(t('save_fail'))
    }, t('save_success'))
  const diag = data?.pathDiagnostics
  const warning = diag?.hasChinese || diag?.isDesktop || diag?.isCloudDrive
  const unknown = t('common:ui.unavailable')
  const check = (flag?: boolean) => (flag == null ? unknown : t(flag ? 'desk:yes' : 'desk:no'))
  return (
    <div className="ui-stack config-page">
      <Heading title={t('page_title')}>
        <Button icon={RefreshCw} disabled={busy} onClick={() => setReload((i) => i + 1)}>
          {t('refresh')}
        </Button>
      </Heading>
      <section className="ui-panel ui-section ui-stack">
        <div className="ui-row">
          <h2 className="ui-panel-title flex-1">{t('game_path_section')}</h2>
          {data && (
            <Badge tone={dirty || !data.gamePathValid ? 'warn' : 'success'}>
              {t(
                dirty
                  ? 'desk:dirty'
                  : data.gamePathValid
                    ? 'common:ui.valid_game_path'
                    : 'common:ui.game_path_missing_or_invalid'
              )}
            </Badge>
          )}
        </div>
        <form
          className="ui-row"
          onSubmit={(e) => {
            e.preventDefault()
            if (dirty) save()
          }}
        >
          <input
            className="ui-input flex-1"
            value={input}
            disabled={busy}
            aria-label={t('game_path_section')}
            placeholder={t('common:ui.select_the_nightreign_exe_game_executable')}
            onChange={(e) => setInput(e.target.value)}
          />
          <Button icon={FolderOpen} disabled={busy} onClick={browse}>
            {t('browse')}
          </Button>
          <Button icon={Save} disabled={busy || !dirty || !input.trim()} variant="primary" type="submit">
            {t('save_btn')}
          </Button>
        </form>
      </section>
      {error ? (
        <Notice tone="danger">{error}</Notice>
      ) : !data ? (
        <Busy />
      ) : !gamePath ? (
        <Notice>{t('common:ui.no_game_path_configured')}</Notice>
      ) : (
        <div className="config-grid">
          <section className="ui-panel ui-section ui-stack">
            <h2 className="ui-panel-title">
              <Info size={16} />
              {t('game_info_section')}
            </h2>
            <Value
              label={t('game_version')}
              value={data.gameVersion || unknown}
              tone={data.gameVersion ? 'success' : 'warn'}
            />
            <Value
              label={t('steam_api64')}
              value={
                data.steamApi64Size
                  ? t('common:ui.v0_bytes_v1_mb', {
                      v0: data.steamApi64Size,
                      v1: (data.steamApi64Size / 1048576).toFixed(2),
                    })
                  : t('common:ui.file_not_found')
              }
              tone={data.steamApi64Size ? 'success' : 'warn'}
            />
            <p className="ui-muted can-copy">{gamePath}</p>
          </section>
          <section className="ui-panel ui-section ui-stack">
            <h2 className="ui-panel-title">
              <FileSearch size={16} />
              {t('software_paths_section')}
              {diag && !warning && data.gamePathValid && (
                <Badge tone="success">{t('common:ui.no_issues_found')}</Badge>
              )}
            </h2>
            <Value
              label={t('common:ui.chinese_characters')}
              value={check(diag?.hasChinese)}
              tone={diag?.hasChinese ? 'warn' : 'normal'}
            />
            <Value
              label={t('common:ui.desktop_location')}
              value={check(diag?.isDesktop)}
              tone={diag?.isDesktop ? 'warn' : 'normal'}
            />
            <Value
              label={t('cloud')}
              value={diag?.isOneDriveDesktop ? 'OneDrive' : check(diag?.isCloudDrive)}
              tone={diag?.isCloudDrive ? 'warn' : 'normal'}
            />
            {data.gamePathValid && warning && <Notice tone="warn">{t('location_hint')}</Notice>}
          </section>
        </div>
      )}
    </div>
  )
}
