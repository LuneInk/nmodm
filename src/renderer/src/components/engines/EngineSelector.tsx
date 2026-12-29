import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Cpu, Layers3, FileClock, FolderOpen, Link2Off, PackageOpen } from 'lucide-react'
import type { EngineAction, EnginePreference, EngineStatus } from '../../../../shared/engines'
import { Button, IconButton, Notice, Select, readableError, useUI, type SelectDisclosure } from '../UI'
import './selector.css'

interface Props {
  value: EngineStatus | null
  disabled?: boolean
  compact?: boolean
  packOnly?: boolean
  disclosure: SelectDisclosure
  onReview: () => void
  onAction: (action: EngineAction) => Promise<void>
}

export default function EngineSelector({ value, compact, packOnly, disabled, disclosure, onAction, onReview }: Props) {
  const { i18n, t } = useTranslation('desk')
  const ui = useUI()
  const [pending, setPending] = useState(false)
  const running = useRef(false)
  const en = i18n.language.startsWith('en')
  const choose = (zh: string, english: string) => (en ? english : zh)
  const locked = disabled || pending || !value
  const preference = value?.preference ?? 'auto'
  const pack = value?.packPath
  const selected = value?.selected
    ? (value.engine === 'me3' ? 'ME3' : 'YAFSML') + (value.version ? ' ' + value.version.replace(/^v/, '') : '')
    : choose('待检查', 'Check required')
  const source =
    value?.source === 'bundled'
      ? choose('内置', 'Bundled')
      : value?.source === 'manager'
        ? choose('全局设置', 'Global settings')
        : choose('本机', 'Local')
  const origin = pack
    ? t(value?.source === 'custom' ? 'packView.manual' : 'packView.packEngine')
    : preference === 'auto'
      ? t('packView.engine') + ' · ' + source
      : source
  const description =
    origin + ' · ' + selected + (value?.selected && !value.version ? ' · ' + t('packView.unknownVersion') : '')
  const label = choose('加载引擎', 'Mod engine')
  const replace = choose('重新选择', 'Choose again')
  const packLabel = choose('绑定整合包', 'Link mod pack')
  const action = async (request: EngineAction) => {
    if (locked || running.current) return
    running.current = true
    setPending(true)
    try {
      if (
        request.op === 'bind' &&
        !(await ui.ask({
          title: packLabel,
          detail: choose(
            '选择可信的 YAFSML INI、Mod Engine 2 TOML 或资源 ZIP。绑定后此方案会改用整合包中的 Mod、DLL 和存档设置，原方案文件保持不变。请先备份存档并确认游戏处于离线模式。',
            'Choose a trusted YAFSML INI, Mod Engine 2 TOML or asset ZIP. The pack provides the mods, DLLs and save settings for this profile. Your profile files stay intact. Back up saves and play offline.',
          ),
          confirm: choose('选择文件', 'Choose file'),
        }))
      )
        return
      if (
        request.op === 'select' &&
        request.preference === 'yafsml' &&
        !(await ui.ask({
          title: choose('使用 YAFSML', 'Use YAFSML'),
          detail: choose(
            'YAFSML 不沿用 ME3 的官方联机设置。请在游戏中确认离线模式，切换前备份存档。',
            'YAFSML does not inherit ME3 matchmaking settings. Check offline mode in the game and back up saves before switching.',
          ),
          confirm: choose('使用此引擎', 'Use engine'),
        }))
      )
        return
      if (
        request.op === 'select' &&
        request.preference === 'custom' &&
        !(await ui.ask({
          title: choose('选择本机引擎', 'Select a local engine'),
          detail: choose(
            '只选择来自可信发布包的 me3.exe 或 YAFSML.exe。启动时会运行该文件及配套组件。更换引擎版本后请重新选择。',
            'Only select me3.exe or YAFSML.exe from a trusted release. The launcher and its companions run when the game starts. Reselect after upgrading.',
          ),
          confirm: choose('选择程序', 'Choose executable'),
        }))
      )
        return
      await onAction(request)
    } catch (error) {
      ui.fail(error)
    } finally {
      running.current = false
      setPending(false)
    }
  }
  const select = (next: EnginePreference) => void action({ op: 'select', preference: next })
  const warnings = value?.warnings?.filter(Boolean) || []
  if (pack && compact) {
    return (
      <Button
        className="dock-engine dock-pack"
        data-linked
        aria-haspopup="dialog"
        disabled={locked}
        icon={PackageOpen}
        title={description + ' · ' + pack}
        aria-label={t('packView.review') + ' · ' + description}
        onClick={onReview}
      >
        <bdi className="truncate">{selected}</bdi>
        <span>{t('mod.linked')}</span>
      </Button>
    )
  }
  const picker = pack ? null : (
    <Select<EnginePreference>
      disclosure={disclosure}
      trigger={
        compact ? (
          <>
            <Cpu size={15} />
            <span className="truncate" title={description}>
              {selected}
            </span>
            <ChevronDown size={14} />
          </>
        ) : undefined
      }
      className={compact ? 'dock-engine' : ''}
      value={preference}
      label={label}
      disabled={locked}
      items={[
        { value: 'auto', label: t('packView.engine') },
        { value: 'me3', label: choose('内置 ME3', 'Bundled ME3') },
        { value: 'yafsml', label: choose('内置 YAFSML', 'Bundled YAFSML') },
        { value: 'custom', label: choose('本机引擎…', 'Local engine…') },
      ]}
      onChange={select}
    />
  )
  if (compact) return picker
  return (
    <div className="engine-selector" role="group" aria-label={packOnly ? packLabel : label} aria-busy={pending}>
      {!packOnly && (
        <div className="ui-option-line">
          <Layers3 className="engine-glyph" size={17} />
          <div className="engine-caption">
            <strong>{label}</strong>
            <small title={value?.selected || undefined}>{value?.selected ? description : selected}</small>
          </div>
          {picker}
        </div>
      )}
      {!packOnly && !pack && preference === 'custom' && value?.customPath && (
        <div className="engine-link">
          <FolderOpen size={15} />
          <bdi className="can-copy" title={value.customPath}>
            {value.customPath}
          </bdi>
          <IconButton label={replace} icon={FileClock} disabled={locked} small onClick={() => select('custom')} />
        </div>
      )}
      <div className="engine-link">
        {pack ? (
          <>
            <PackageOpen size={15} />
            <bdi className="can-copy" title={pack}>
              {pack}
            </bdi>
            <IconButton
              label={replace}
              icon={FolderOpen}
              disabled={locked}
              small
              onClick={() => void action({ op: 'bind' })}
            />
            <Button
              icon={Link2Off}
              variant="ghost"
              small
              disabled={locked}
              onClick={() => void action({ op: 'unbind' })}
            >
              {choose('解除绑定', 'Unlink')}
            </Button>
          </>
        ) : (
          <>
            <Button
              icon={PackageOpen}
              variant="ghost"
              small
              disabled={locked}
              onClick={() => void action({ op: 'bind' })}
            >
              {packLabel}
            </Button>
            <small>INI · TOML · ZIP</small>
          </>
        )}
      </div>
      {pack && (
        <small>
          {choose(
            '此方案按整合包启动，解除绑定后恢复原设置。',
            'The linked pack replaces profile settings until unlinked.',
          )}
        </small>
      )}
      {value?.error && (
        <Notice
          tone="danger"
          action={
            !pack &&
            preference === 'auto' && (
              <Button small disabled={locked} onClick={() => select('me3')}>
                {t('packView.fallback')}
              </Button>
            )
          }
        >
          {readableError(value.error)}
        </Notice>
      )}
      {warnings.length > 0 && <Notice tone="warn">{warnings.map(readableError).join(' ')}</Notice>}
    </div>
  )
}
