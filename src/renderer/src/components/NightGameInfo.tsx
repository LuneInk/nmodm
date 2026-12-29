import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileSearch, SlidersHorizontal } from 'lucide-react'
import { ScalingModal } from './ModInspector'
import { Badge, Button, Notice, readableError } from './UI'
import { useOperation, type PageProps } from '../hooks/useManager'

type GameInfo = Pick<
  Awaited<ReturnType<Window['electronAPI']['getGameInfo']>>,
  'gamePathValid' | 'gameVersion' | 'pathDiagnostics'
> & {
  legacyLoaders?: string[]
  loaderCheckIncomplete?: boolean
  nrscInstalled?: boolean
  nrscEditable?: boolean
  profileName?: string
}

type Scaling = { healthScaling: number; damageScaling: number; postureScaling: number }

function useNightGameInfo() {
  const { i18n } = useTranslation('desk')
  const local = (zh: string, en: string) => (i18n.language.startsWith('en') ? en : zh)
  const [info, setInfo] = useState<GameInfo>()
  const [problem, setProblem] = useState('')
  useEffect(() => {
    let active = true
    void window.electronAPI
      .getGameInfo()
      .then((game) => {
        if (active) setInfo(game)
      })
      .catch((error) => {
        if (active) setProblem(readableError(error))
      })
    return () => {
      active = false
    }
  }, [])
  return { info, problem, local }
}

export function NightDiagnostics() {
  const { info, problem, local } = useNightGameInfo()
  if (problem) return <Notice tone="warn">{problem}</Notice>
  if (!info) return null
  const diagnostics = info.pathDiagnostics
  const residues = info.legacyLoaders || []
  return (
    <section className="ui-panel ui-section ui-stack night-diagnostics">
      <div className="ui-row">
        <strong>nightreign.exe</strong>
        <Badge tone={info.gamePathValid ? 'success' : 'warn'}>
          {info.gamePathValid ? local('路径有效', 'Path verified') : local('需要设置', 'Setup required')}
        </Badge>
        {info.gamePathValid && (
          <span className="can-copy ui-muted">{info.gameVersion || local('无版本信息', 'Version unavailable')}</span>
        )}
      </div>
      {(diagnostics?.isDesktop || diagnostics?.isCloudDrive) && (
        <Notice tone="warn">
          {local(
            '桌面或同步目录中的文件可能被同步程序占用。启动前请确认文件已下载到本机。',
            'Desktop and cloud-sync files may be in use. Make sure the game is fully available locally.',
          )}
        </Notice>
      )}
      <h2 className="ui-panel-title">
        <FileSearch size={16} />
        {local('旧加载器检查', 'Legacy loader check')}
      </h2>
      <p className="ui-muted">
        {local(
          '只检查游戏程序旁的常见文件名。管理器不会改动游戏目录。',
          'Checks common file names beside the game executable. This page leaves the game folder unchanged.',
        )}
      </p>
      {!info?.gamePathValid ? (
        <span className="ui-muted">{local('设置游戏路径后即可检查。', 'Choose the game executable to check.')}</span>
      ) : residues.length ? (
        <>
          <Notice tone="warn">
            {local(
              '以下文件可能来自旧加载器或画质工具。请先核实来源，避免误删。',
              'These files can belong to older loaders or graphics tools. Check their origin before removing anything.',
            )}
          </Notice>
          <div className="ui-actions">
            {residues.map((name) => (
              <Badge key={name}>{name}</Badge>
            ))}
          </div>
        </>
      ) : (
        !info.loaderCheckIncomplete && (
          <p>{local('未发现常见旧加载器文件。', 'No common legacy loader files found.')}</p>
        )
      )}
      {info?.loaderCheckIncomplete && (
        <Notice tone="warn">{local('部分文件无法检查。', 'Some files could not be inspected.')}</Notice>
      )}
    </section>
  )
}

export function NightScaling({ onBusyChange, disabled }: Pick<PageProps, 'onBusyChange'> & { disabled: boolean }) {
  const { t } = useTranslation('desk')
  const { info, local } = useNightGameInfo()
  const { run, busy } = useOperation(onBusyChange)
  const [scale, setScale] = useState<{ settings: Scaling; version: string }>()
  if (!info?.nrscInstalled) return null
  const editScale = () =>
    void run(async () => {
      const result = await window.electronAPI.loadNrscSettings()
      if (!result.success || !result.settings || !result.version) throw Error(result.error || t('failed'))
      setScale({ settings: result.settings, version: result.version })
    })

  const saveScale = (settings: Scaling) =>
    void run(async () => {
      if (!scale) return false
      const result = await window.electronAPI.saveNrscSettings({ ...settings, version: scale.version })
      if (!result.success) throw Error(result.error || t('failed'))
      setScale(undefined)
    }, t('saved'))

  return (
    <>
      <div className="ui-option-line">
        <span title={info.profileName}>
          <SlidersHorizontal size={17} />
          {t('mod.coop')}
        </span>
        {info.nrscEditable ? (
          <Button small variant="ghost" disabled={busy || disabled} onClick={editScale}>
            {local('编辑倍率', 'Edit scaling')}
          </Button>
        ) : (
          <small className="ui-muted">
            {local('请检查游戏路径和 nrsc_settings.ini', 'Check the game path and nrsc_settings.ini')}
          </small>
        )}
      </div>
      {scale && (
        <ScalingModal values={scale.settings} save={saveScale} cancel={() => setScale(undefined)} busy={busy} />
      )}
    </>
  )
}
