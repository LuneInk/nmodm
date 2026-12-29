import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Archive, FileArchive, FolderOpen, ListFilter, Plus, RefreshCw, RotateCcw, Save, Undo2 } from 'lucide-react'
import type { VersionImpact, VaultCatalog, VaultPreview, VaultRequest, VaultVersion } from '../../../../shared/vault'
import { useOperation } from '../../hooks/useManager'
import { Badge, Busy, Button, EmptyState, IconButton, Menu, Notice, readableError, useUI } from '../UI'
import { SearchBox } from '../library/Common'
import { families, matches, type SavedVersion } from './view'
import './vault.css'

export interface VaultPanelProps {
  request: (input: VaultRequest) => Promise<unknown>
  onChanged?: () => void
  onLoaded?: (catalog: VaultCatalog) => void
  onBusyChange?: (busy: boolean) => void
  disabled?: boolean
  initialName?: string
  scoped?: boolean
}

const batch = 100
const countVersions = (count: number, en: boolean) =>
  en ? count + (count === 1 ? ' version' : ' versions') : count + ' 个版本'

// Mount with a key for the game and Mods root. A new context must never reuse
// the previous context's open picker, preview or revision.
export default function VaultPanel({
  scoped = false,
  initialName,
  request,
  onLoaded,
  onChanged,
  onBusyChange,
  disabled,
}: VaultPanelProps) {
  const { t, i18n } = useTranslation('desk')
  const en = i18n.language.startsWith('en')
  const ui = useUI()
  const { run, busy } = useOperation(onBusyChange)
  const [data, setData] = useState<VaultCatalog | null>(null)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState(initialName?.toLowerCase() || '')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(batch)
  const [historyLimit, setHistoryLimit] = useState(batch)
  const locked = !!disabled || busy
  const groups = useMemo(() => (data ? families(data, en) : []), [data, en])
  const shown = useMemo(() => groups.filter((g) => matches(g, query)), [groups, query])
  const current = shown.find((g) => g.key === selected) ?? (scoped ? undefined : shown[0])
  const selectedIndex = shown.findIndex((g) => g.key === selected)
  const displayLimit = Math.max(limit, selectedIndex + 1)
  const activeRow = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (initialName && selected === initialName.toLowerCase() && activeRow.current)
      activeRow.current.scrollIntoView({ block: 'nearest' })
  }, [initialName, selected, !!data])
  const installed = current?.installed
  const rule = current?.rule
  const date = useMemo(
    () =>
      new Intl.DateTimeFormat(en ? 'en' : 'zh-CN', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    [en],
  )
  const versionTitle = (v: VaultVersion) => v.version || v.origin || (en ? 'Unlabeled' : '未标注版本')
  const versionDetails = (v: VaultVersion) =>
    [v.version && v.origin, v.variant, v.date > 0 && date.format(v.date)].filter(Boolean).join(' · ')

  const load = async () => {
    try {
      const next = (await request({ action: 'list' })) as VaultCatalog
      if (!next) throw Error(en ? 'Unable to read the library' : '无法读取版本库')
      setData(next)
      onLoaded?.(next)
      setError('')
    } catch (e) {
      setData(null)
      setError(readableError(e))
    }
  }
  // Deliberately independent of callback identity. The desktop bridge may
  // render again for each progress update and recreates its request function.
  useEffect(() => {
    void run(load)
  }, [])

  const reload = () => void run(load)
  const changed = async (name: string, message: string, tone: 'success' | 'warn' = 'success') => {
    setSelected(name.toLowerCase())
    setQuery('')
    setHistoryLimit(batch)
    ui.toast(message, tone)
    if (!scoped) await load()
    onChanged?.()
  }
  const pick = (folder: boolean, name?: string) =>
    run(async () => {
      const source = await request({ action: 'pick', folder })
      if (typeof source !== 'string' || !source) return
      const result = (await request({ action: 'review', source, name })) as VaultPreview | null
      if (!result) return
      if (result.profile) {
        ui.toast(t('lib.imported', { name: result.name }))
        onChanged?.()
        return
      }
      const merged = result.merged
        ? ' · ' + (en ? 'Settings merged in ' + result.merged + ' files' : '已合并 ' + result.merged + ' 个配置文件')
        : ''
      const status = result.enabledProfile ? ' · ' + t('lib.activated', { profile: result.enabledProfile }) : ''
      if (result.enableError) {
        await changed(
          result.name,
          t('lib.notActivated', { name: result.name, reason: readableError(result.enableError) }),
          'warn',
        )
      } else if (result.conflictingRegulations?.length) {
        await changed(result.name, t('lib.chooseRule', { name: result.name }) + merged, 'warn')
      } else await changed(result.name, t('lib.installedReady', { name: result.name }) + merged + status)
    })
  const mutate = (action: 'remove' | 'switch' | 'forget', target?: SavedVersion) =>
    run(async () => {
      if (!current || !data) return
      if (action === 'switch' && !target) return
      const name = target?.name || current.name
      const restore = !current.installed
      const question =
        action === 'forget'
          ? {
              title: en ? 'Forget this install rule?' : '忘记安装规则？',
              detail: en
                ? 'This only resets the saved variant and merge preference.'
                : '仅清除记住的版本选项和配置合并偏好。',
              confirm: en ? 'Forget rule' : '忘记规则',
            }
          : action === 'remove'
            ? {
                title: en ? 'Move the installed version to history?' : '把已安装的版本移到历史记录？',
                detail: en
                  ? 'Disable the Mod and its DLLs first. The files will remain available for restore.'
                  : '请先禁用此 Mod 及其 DLL。文件会保留，之后可随时还原。',
                confirm: en ? 'Move to history' : '移到历史记录',
              }
            : {
                title: restore
                  ? en
                    ? 'Restore this version?'
                    : '还原此版本？'
                  : en
                    ? 'Switch to this version?'
                    : '切换到此版本？',
                detail: restore
                  ? en
                    ? 'Existing profile references may load this version.'
                    : '已有的配置引用可能会加载该版本。'
                  : en
                    ? 'The current files and settings will be kept in history. Existing profile references will follow this version.'
                    : '当前文件和设置将保留在历史记录中。已有配置引用会切换到此版本。',
                confirm: restore ? (en ? 'Restore' : '还原') : en ? 'Switch' : '切换',
              }
      const impact = action === 'forget' ? undefined : ((await request({ action: 'impact', name })) as VersionImpact)
      if (action === 'remove' && impact?.active) {
        ui.toast(t('lib.activeReference'), 'warn')
        return
      }
      const choice = target ? [name, versionTitle(target), versionDetails(target)] : [name]
      if (target?.multipleRegulations) choice.push(t('lib.versionRules'))
      if (impact?.references.length) choice.push(t('lib.referenced') + ' · ' + impact.references.join('、'))
      if (
        !(await ui.ask({
          ...question,
          detail: [...choice, question.detail].filter(Boolean).join(' · '),
          danger: action === 'remove',
        }))
      )
        return
      const revision = data.revision
      const input: VaultRequest =
        action === 'switch' ? { action, name, revision, id: target!.id } : { action, name, revision }
      if (impact) input.impactRevision = impact.revision
      const result = await request(input)
      if (result == null) return
      const message =
        action === 'forget'
          ? en
            ? 'Rule removed'
            : '已忘记规则'
          : action === 'remove'
            ? en
              ? 'Moved to history'
              : '已移到历史记录'
            : en
              ? 'Version restored'
              : '已切换版本'
      if (action === 'forget') {
        ui.toast(message + ' · ' + name)
        await load()
      } else if (target?.multipleRegulations) {
        await changed(name, message + ' · ' + name + ' · ' + t('lib.versionRules'), 'warn')
      } else await changed(name, message + ' · ' + name)
    })
  const skipped = data?.skipped?.filter((v) => !scoped || v.name.toLowerCase() === selected)
  const importLabel = en ? 'Install another version' : '为此 Mod 添加版本'
  const more = en ? 'Show more' : '显示更多'
  const retry = en ? 'Retry' : '重试'
  const refreshButton = (
    <IconButton icon={RefreshCw} label={en ? 'Refresh' : '刷新'} disabled={busy} loading={busy} onClick={reload} />
  )

  return (
    <section
      className="ui-fill vault-panel"
      aria-label={t('nav.history')}
      data-scoped={scoped || undefined}
      aria-busy={busy}
    >
      {!scoped && (
        <div className="ui-actions vault-toolbar">
          {data && (
            <span className="ui-muted mr-auto">
              {groups.length} Mod{en && groups.length !== 1 ? 's' : ''}
            </span>
          )}
          {refreshButton}
          <Button icon={FolderOpen} disabled={locked || !data} onClick={() => void pick(true)}>
            {en ? 'Folder' : '导入文件夹'}
          </Button>
          <Button icon={FileArchive} variant="primary" disabled={locked || !data} onClick={() => void pick(false)}>
            {en ? 'Import file' : '导入文件'}
          </Button>
        </div>
      )}
      {error && (
        <Notice
          tone="danger"
          action={
            <Button small disabled={busy} onClick={reload}>
              {retry}
            </Button>
          }
        >
          {error}
        </Notice>
      )}
      {!!data?.recovered.length && (
        <Notice tone="success">
          {en ? 'Interrupted changes rolled back · ' : '已回滚中断的操作 · '}
          {data.recovered.join(', ')}
        </Notice>
      )}
      {!!skipped?.length && (
        <Notice tone="warn">
          {t('lib.skippedVersions', {
            count: skipped.length,
            name: [skipped[0].name, skipped[0].id].filter(Boolean).join(' · '),
          })}
        </Notice>
      )}
      {!data && !error && <Busy />}
      {scoped && data && !current && <div className="ui-actions vault-toolbar">{refreshButton}</div>}
      {data && !groups.length && (
        <EmptyState
          icon={Archive}
          title={en ? 'No local versions yet' : '还没有本地版本'}
          detail={
            en
              ? 'Import an archive, DLL or folder. Replacing the same Mod keeps a copy of the current version.'
              : '导入压缩包、DLL 或文件夹。同名更新会自动保留当前版本。'
          }
        />
      )}
      {!!groups.length && (
        <div className="vault-content">
          {!scoped && (
            <div className="vault-index">
              <SearchBox
                query={query}
                label={en ? 'Find a Mod or version' : '搜索 Mod 或版本'}
                onChange={(value) => {
                  setQuery(value)
                  setLimit(batch)
                  setHistoryLimit(batch)
                }}
              />
              <nav className="ui-scroll" aria-label={en ? 'Local Mods' : '本地 Mod'}>
                {shown.slice(0, displayLimit).map((item) => (
                  <button
                    type="button"
                    key={item.key}
                    ref={item.key === selected ? activeRow : undefined}
                    className="vault-index-row"
                    aria-current={item.key === current?.key ? 'true' : undefined}
                    onClick={() => {
                      setSelected(item.key)
                      setHistoryLimit(batch)
                    }}
                  >
                    <span className="truncate" title={item.name}>
                      {item.name}
                    </span>
                    <small>
                      {item.installed
                        ? item.installed.version || (en ? 'Installed' : '已安装')
                        : en
                          ? 'Not installed'
                          : '未安装'}
                    </small>
                    <Badge>{item.backups.length + Number(!!item.installed)}</Badge>
                  </button>
                ))}
                {shown.length > displayLimit && (
                  <Button small variant="ghost" onClick={() => setLimit(displayLimit + batch)}>
                    {more}
                  </Button>
                )}
              </nav>
            </div>
          )}
          {!current ? (
            <EmptyState icon={ListFilter} title={en ? 'No matching versions' : '没有匹配的版本'} />
          ) : (
            <div className="ui-scroll vault-detail" key={current.key}>
              <header className="vault-line">
                <div>
                  <h3>{current.name}</h3>
                  <small>{countVersions(current.backups.length + Number(!!installed), en)}</small>
                </div>
                {scoped ? (
                  refreshButton
                ) : (
                  <Menu
                    icon={Plus}
                    disabled={locked}
                    label={importLabel}
                    items={[
                      {
                        label: en ? 'From file' : '从文件导入',
                        icon: FileArchive,
                        run: () => pick(false, current.name),
                      },
                      {
                        label: en ? 'From folder' : '从文件夹导入',
                        icon: FolderOpen,
                        run: () => pick(true, current.name),
                      },
                    ]}
                  >
                    {importLabel}
                  </Menu>
                )}
              </header>
              {installed && (
                <div className="vault-line vault-current">
                  <div>
                    <Badge tone="success">{en ? 'Installed' : '已安装'}</Badge>
                    <strong>{versionTitle(installed)}</strong>
                    <small>{versionDetails(installed)}</small>
                  </div>
                  {!scoped && (
                    <Button
                      small
                      icon={Archive}
                      disabled={locked}
                      variant="ghost"
                      onClick={() => void mutate('remove')}
                    >
                      {t('lib.remove')}
                    </Button>
                  )}
                </div>
              )}
              {installed?.multipleRegulations && <Notice tone="warn">{t('lib.versionRules')}</Notice>}
              {rule && (
                <div className="vault-line vault-rule">
                  <Save size={15} />
                  <div>
                    <strong>{en ? 'Saved install rule' : '已记住安装规则'}</strong>
                    <small>
                      {[
                        rule.variant || (en ? 'Single variant' : '单一版本'),
                        rule.merge ? (en ? 'Merge settings' : '合并配置') : en ? 'Use defaults' : '使用新版配置',
                      ].join(' · ')}
                    </small>
                  </div>
                  <Button small variant="ghost" disabled={locked} onClick={() => void mutate('forget')}>
                    {en ? 'Forget' : '忘记规则'}
                  </Button>
                </div>
              )}
              <h4>
                {en ? 'Previous versions' : '历史版本'} · {current.backups.length}
              </h4>
              {!current.backups.length && (
                <p className="ui-description">
                  {en
                    ? 'Import a new version under this name to save the current files here.'
                    : '为此 Mod 导入新版本时，当前文件会自动保留在这里。'}
                </p>
              )}
              {current.backups.slice(0, historyLimit).map((item) => (
                <div className="vault-line vault-previous" key={item.id}>
                  <div>
                    <strong>{versionTitle(item)}</strong>
                    <small>{versionDetails(item)}</small>
                  </div>
                  <Button
                    small
                    icon={installed ? Undo2 : RotateCcw}
                    disabled={locked}
                    aria-label={
                      (installed ? (en ? 'Switch' : '切换') : en ? 'Restore' : '还原') +
                      ' · ' +
                      versionTitle(item) +
                      ' · ' +
                      versionDetails(item)
                    }
                    onClick={() => void mutate('switch', item)}
                  >
                    {installed ? (en ? 'Switch' : '切换') : en ? 'Restore' : '还原'}
                  </Button>
                </div>
              ))}
              {current.backups.length > historyLimit && (
                <Button small variant="ghost" onClick={() => setHistoryLimit(historyLimit + batch)}>
                  {more}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
