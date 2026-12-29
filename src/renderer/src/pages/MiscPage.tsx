import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Archive,
  ArrowRightLeft,
  Download,
  ExternalLink,
  FolderOpen,
  Gamepad2,
  History,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Trash2,
  Trophy,
  X,
} from 'lucide-react'
import {
  Busy,
  Button,
  EmptyState,
  Heading,
  IconButton,
  Notice,
  Segments,
  Select,
  Toggle,
  readableError,
  useUI,
} from '../components/UI'
import { useLeaveGuard, useOperation } from '../hooks/useManager'
import type { BackupArchive, BackupConfig } from '../types'


type Tab = 'archives' | 'convert' | 'records' | 'seamless'
type API = Window['electronAPI']
function describeBackup(entry: BackupArchive | undefined, language: string) {
  if (!entry) return ''
  const date =
    entry.modifiedMs == null
      ? ''
      : new Date(entry.modifiedMs).toLocaleString(language.startsWith('en') ? 'en-US' : 'zh-CN')
  const size =
    entry.bytes < 1024
      ? entry.bytes + ' B'
      : entry.bytes < 1024 ** 2
        ? (entry.bytes / 1024).toFixed(1) + ' KiB'
        : (entry.bytes / 1024 ** 2).toFixed(2) + ' MiB'
  return [date, size, entry.source].filter(Boolean).join(' · ')
}
type Player = NonNullable<Awaited<ReturnType<API['searchRecord']>>['player']>
const check = <T extends { success: boolean; error?: string; message?: string }>(r: T) => {
  if (!r.success) throw Error(r.error || r.message || 'Operation failed')
  return r
}
export default function MiscPage({ onBusyChange }: { onBusyChange?: (busy: boolean) => void } = {}) {
  const { t, i18n } = useTranslation('desk')
  const native = import.meta.env.MODE === 'tauri' || (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)
  const m = (key: string, values?: Record<string, string | number>) => t('misc_page:' + key, values || {})
  const ui = useUI(),
    { busy, run } = useOperation(onBusyChange)
  const [tab, setTab] = useState<Tab>('archives')
  const [archives, setArchives] = useState<string[]>([])
  const [entries, setEntries] = useState(new Map<string, BackupArchive>())
  const setList = (list: Awaited<ReturnType<API['listBackups']>>) => {
    setArchives(check(list).backups)
    setEntries(new Map((list.entries ?? []).map((row) => [row.name, row])))
  }
  const [saved, setSaved] = useState<BackupConfig | null>(null),
    [draft, setDraft] = useState<BackupConfig | null>(null)
  const [problem, setProblem] = useState('')
  const [configVersion, setConfigVersion] = useState<string>()
  const [repair, setRepair] = useState<{ version: string; mirror: boolean }>()
  const [originals, setOriginals] = useState('')
  const [recovery, setRecovery] = useState('')
  const [backupWarning, setBackupWarning] = useState('')
  const [progress, setProgress] = useState<{ percent: number; msg: string } | null>(null)
  const [file, setFile] = useState(''),
    [steam, setSteam] = useState('')
  const [query, setQuery] = useState(''),
    [player, setPlayer] = useState<Player | null>(null)
  const [versions, setVersions] = useState<Awaited<ReturnType<API['checkSeamlessUpdate']>> | null>(null)
  const source = draft?.backupPath.trim() || ''
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved)
  useLeaveGuard(dirty)
  const load = async () => {
    setProblem('')
    setRepair(undefined)
    setConfigVersion(undefined)
    const api = window.electronAPI
    try {
      const [config, list] = await Promise.all([api.loadBackupConfig(), api.listBackups()])
      if (native && api.repairBackupConfig && config.repairVersion) {
        setRepair({ version: config.repairVersion, mirror: config.success })
      }
      const value = check(config).config
      setConfigVersion(config.version)
      setList(list)
      setDraft(value)
      setSaved(value)
    } catch (e) {
      setProblem(readableError(e))
    }
  }
  useEffect(() => {
    void load()
    return window.electronAPI.onBackupProgress((status) => setProgress((active) => (active ? status : null)))
  }, [])
  const repairSettings = () => void run(async () => {
    const fix = window.electronAPI.repairBackupConfig
    if (!repair || !fix || !native || dirty) return false
    if (!(await ui.ask({
      title: t('saves.repair'),
      detail: t(repair.mirror ? 'saves.fixMirror' : 'saves.resetSettings'),
      danger: !repair.mirror,
      confirm: t('saves.copyAndFix'),
    }))) return false
    const result = check(await fix(repair.version))
    setOriginals(result.recoveryPath ?? '')
    await load()
    if (!repair.mirror) ui.toast(t('saves.reviewAfterRepair'), 'info')
  })
  const update = async () => setList(await window.electronAPI.listBackups())
  const browse = (convert = false) =>
    void run(async () => {
      if (native && convert) return
      const api = window.electronAPI
      const { path } = check(await (convert ? api.browseSaveFile() : api.browseBackupDir()))
      if (path) {
        if (convert) setFile(path)
        else if (draft) setDraft({ ...draft, backupPath: path })
      }
    })
  const save = () =>
    void run(async () => {
      if (!draft) return false
      const next = { ...draft, backupPath: source }
      if (next.autoBackupEnabled && !source) throw Error(t('saves.backup'))
      const updated = check(await window.electronAPI.saveBackupConfig(next, ...(configVersion ? [configVersion] : [])))
      setConfigVersion(updated.version)
      setSaved(next)
      setDraft(next)
    }, t('saves.saved'))
  const backup = () =>
    void run(async () => {
      if (!source) throw Error(t('saves.backup'))
      setBackupWarning('')
      setProgress({ percent: 0, msg: t('saves.prepare') })
      try {
        const result = check(await window.electronAPI.runBackup({ sourcePath: source }))
        const warning = result.warning ? readableError(result.warning) : ''
        setProgress(null)
        setBackupWarning(warning)
        await update()
        if (!warning) ui.toast(m('backup_success', { path: result.backupPath || '' }))
      } finally {
        setProgress(null)
      }
    })
  const manage = (name: string, restore: boolean) =>
    void run(async () => {
      if (restore && !source) {
        ui.toast(t('saves.backup'), 'warn')
        return
      }
      const entry = entries.get(name)
      const api = window.electronAPI
      let approval: [] | [string] = []
      if (api.reviewBackup) {
        if (!entry) throw Error(t('saves.changed'))
        const token = await api.reviewBackup(name, entry.revision, restore ? source : null)
        if (!token) throw Error(t('saves.changed'))
        approval = [token]
      }
      if (
        !(await ui.ask({
          title: t(restore ? 'saves.restoreTitle' : 'delete'),
          detail: [
            m(restore ? 'restore_confirm' : 'delete_confirm', { name }),
            describeBackup(entry, i18n.language),
            restore && t('saves.target', { folder: source }),
          ]
            .filter(Boolean)
            .join('\n\n'),
          danger: true,
          confirm: t(restore ? 'saves.restore' : 'delete'),
        }))
      )
        return
      if (restore) {
        setProgress({ percent: 0, msg: t('saves.prepare') })
        try {
          const result = check(await api.restoreBackup(name, source, ...approval))
          const original = 'recoveryPath' in result ? result.recoveryPath : null
          setRecovery(typeof original === 'string' ? original : '')
          ui.toast(readableError(result.message))
        } finally {
          setProgress(null)
        }
      } else {
        check(await api.deleteBackup(name, ...approval))
        ui.toast(m('backup_deleted', { name }))
      }
      await update()
    })
  const convert = async () => {
    if (native) return
    const steamID = steam.trim()
    if (!/^76\d{15}$/.test(steamID)) {
      ui.toast(m('steam_id_format_error'), 'warn')
      return
    }
    if (
      !(await ui.ask({
        title: m('save_convert_title'),
        detail: m('convert_confirm', { file: file.trim(), steam_id: steamID }),
        confirm: m('convert_btn'),
        danger: true,
      }))
    )
      return
    void run(async () => {
      ui.toast(check(await window.electronAPI.convertSave(file.trim(), steamID)).message)
    })
  }
  const search = () =>
    void run(async () => {
      setPlayer(null)
      const result = check(await window.electronAPI.searchRecord(query.trim()))
      if (!result.player) throw Error(m('query_failed'))
      setPlayer(result.player)
    })
  const releases = async () => {
    setVersions(null)
    const status = check(await window.electronAPI.checkSeamlessUpdate())
    setVersions(status)
    ui.toast(m(status.hasUpdate ? 'has_update' : 'no_update'), 'info')
  }
  const install = async () => {
    if (!versions?.hasUpdate || (native && !versions.approval)) return
    const detail = [versions.version, versions.modsPath, native && t('saves.reviewInstall')].filter(Boolean).join('\n')
    if (!(await ui.ask({ title: t('saves.updateAsk'), detail, confirm: m('download_update') })))
      return
    void run(async () => {
      setVersions(null)
      const result = check(await window.electronAPI.downloadSeamlessUpdate(versions.approval))
      ui.toast(readableError(result.message))
    })
  }
  const counts = [...new Set([5, 10, 20, draft?.keepCount || 5])].sort((a, b) => a - b)
  return (
    <div className="ui-fill saves-page">
      <Heading title={m('page_title')}>
          <Segments<Tab>
            tabs
            label={m('page_title')}
            value={tab}
            onChange={setTab}
            disabled={busy}
            items={[
              { value: 'archives', label: t('saves.archives'), icon: Archive },
              ...(!native ? [{ value: 'convert' as const, label: t('saves.convert'), icon: ArrowRightLeft }] : []),
              { value: 'records', label: t('saves.records'), icon: Trophy },
              { value: 'seamless', label: t('saves.seamless'), icon: Gamepad2 },
            ]}
          />
      </Heading>
      {tab === 'archives' ? (
        <div className="ui-fill ui-panel">
          {problem ? (
            <EmptyState title={t('failed')} detail={problem}>
              <Button disabled={busy} onClick={() => void load()}>{t('retry')}</Button>
              {repair && (
                <Button variant="primary" disabled={busy} onClick={repairSettings}>{t('saves.repair')}</Button>
              )}
            </EmptyState>
          ) : !draft ? (
            <Busy />
          ) : (
            <>
              <div className="ui-scroll saves-scroll">
                <div className="ui-section ui-stack">
                  {repair && (
                    <Notice tone="warn" action={
                      <Button small disabled={busy || dirty} onClick={repairSettings}>{t('saves.repair')}</Button>
                    }>
                      {t('saves.mirrorWarning')}
                    </Notice>
                  )}
                  {originals && (
                    <Notice>
                      {t('saves.copiedTo')} <code className="break-all can-copy">{originals}</code>
                    </Notice>
                  )}
                  <div className="ui-field">
                    <span>{t('saves.folder')}</span>
                    <div className="ui-row">
                      <input
                        className="ui-input flex-1"
                        aria-label={t('saves.folder')}
                        disabled={busy}
                        readOnly={native}
                        title={source || undefined}
                        placeholder={m('source_placeholder')}
                        value={draft.backupPath}
                        onFocus={(event) => native && event.currentTarget.select()}
                        onChange={(e) => !native && setDraft({ ...draft, backupPath: e.target.value })}
                      />
                      {native && source && (
                        <IconButton
                          icon={X}
                          label={m('clear_source')}
                          disabled={busy || !!repair}
                          onClick={() => setDraft({ ...draft, backupPath: '', autoBackupEnabled: false })}
                        />
                      )}
                      <Button icon={FolderOpen} disabled={busy || !!repair} onClick={() => browse()}>
                        {t('browse')}
                      </Button>
                      <Button icon={Archive} variant="primary" disabled={busy || !source} onClick={backup}>
                        {m('create_backup')}
                      </Button>
                    </div>
                  </div>
                  <div className="ui-actions save-settings">
                    <Toggle
                      checked={draft.autoBackupEnabled}
                      disabled={busy || !!repair || (native && !source && !draft.autoBackupEnabled)}
                      label={t('saves.auto')}
                      onChange={(autoBackupEnabled) => setDraft({ ...draft, autoBackupEnabled })}
                    />
                    <span>{t('saves.auto')}</span>
                    <span className="ui-muted ml-auto">{t('saves.keep')}</span>
                    <Select
                      items={counts.map((n) => ({ label: String(n), value: String(n) }))}
                      label={t('saves.keep')}
                      value={String(draft.keepCount)}
                      onChange={(value) => setDraft({ ...draft, keepCount: Number(value) })}
                      disabled={busy || !!repair}
                    />
                    <Button variant={dirty ? 'primary' : 'subtle'} disabled={!dirty || busy || !!repair} icon={Save} onClick={save}>
                      {t('saves.persist')}
                    </Button>
                  </div>
                  {progress && busy && (
                    <>
                      <p className="ui-muted" role="status">
                        {readableError(progress.msg)}
                      </p>
                      <progress
                        className="ui-progress"
                        aria-label={readableError(progress.msg)}
                        value={progress.percent}
                        max={100}
                      />
                    </>
                  )}
                  {dirty && draft.autoBackupEnabled && <p className="ui-muted">{t('saves.unsaved')}</p>}
                  {native && dirty && saved?.autoBackupEnabled && !draft.autoBackupEnabled && (
                    <p className="ui-muted" role="status">
                      {m('auto_disable_pending')}
                    </p>
                  )}
                  {backupWarning && (
                    <Notice
                      tone="warn"
                      action={<IconButton small icon={X} label={t('close')} onClick={() => setBackupWarning('')} />}
                    >
                      {backupWarning}
                    </Notice>
                  )}
                  {recovery && (
                    <Notice
                      action={
                        <IconButton small icon={X} label={m('dismiss_recovery')} onClick={() => setRecovery('')} />
                      }
                    >
                      {m('restore_original')} <code className="can-copy break-all">{recovery}</code>
                    </Notice>
                  )}
                </div>
                <div className="ui-panel-bar archive-heading">
                  <h2 className="ui-panel-title">
                    {t('saves.list')} · {archives.length}
                  </h2>
                  <IconButton
                    small
                    label={t('refresh')}
                    icon={RefreshCw}
                    disabled={busy}
                    onClick={() => void run(update)}
                  />
                </div>
                {!archives.length ? (
                  <EmptyState icon={History} title={t('saves.none')} detail={t('saves.empty')} />
                ) : (
                  archives.map((name) => (
                    <div key={name} className="ui-row archive-item">
                      <Archive size={16} className="text-subtext1" />
                      <div className="min-w-0 flex-1 can-copy">
                        <div className="truncate" title={name}>
                          {name}
                        </div>
                        {entries.has(name) && (
                          <div className="mt-1 text-xs text-subtext1 archive-meta">
                            {describeBackup(entries.get(name), i18n.language)}
                          </div>
                        )}
                      </div>
                      <Button small icon={RotateCcw} disabled={busy || !source} onClick={() => void manage(name, true)}>
                        {t('saves.restore')}
                      </Button>
                      <IconButton
                        small
                        icon={Trash2}
                        disabled={busy}
                        label={t('delete') + ' · ' + name}
                        onClick={() => void manage(name, false)}
                      />
                    </div>
                  ))
                )}
              </div>
              <footer className="ui-footer">
                <p className="ui-muted">{t('saves.hint')}</p>
                {dirty && (
                  <Button small onClick={() => setDraft(saved)} disabled={busy}>
                    {t('discard')}
                  </Button>
                )}
              </footer>
            </>
          )}
        </div>
      ) : (
        <section className="ui-scroll ui-panel ui-section">
          {tab === 'convert' && !native ? (
            <div className="ui-stack">
              <h2 className="ui-panel-title">{m('save_convert_title')}</h2>
              <Notice tone="warn">{m('save_convert_subtitle')}</Notice>
              <div className="ui-field">
                <span>{m('save_file_label')}</span>
                <div className="ui-row">
                  <input
                    aria-label={m('save_file_label')}
                    value={file}
                    disabled={busy}
                    className="ui-input flex-1"
                    placeholder={m('save_file_placeholder')}
                    onChange={(e) => setFile(e.target.value)}
                  />
                  <Button icon={FolderOpen} disabled={busy} onClick={() => browse(true)}>
                    {t('saves.choose')}
                  </Button>
                </div>
              </div>
              <label className="ui-field">
                <span>{m('target_steam_id')}</span>
                <input
                  value={steam}
                  disabled={busy}
                  className="ui-input"
                  placeholder="Steam ID"
                  inputMode="numeric"
                  maxLength={17}
                  onChange={(e) => setSteam(e.target.value)}
                />
              </label>
              <Button
                className="self-end"
                icon={ArrowRightLeft}
                variant="primary"
                disabled={!steam.trim() || !file.trim()}
                loading={busy}
                onClick={() => void convert()}
              >
                {m('convert_btn')}
              </Button>
            </div>
          ) : tab === 'records' ? (
            <div className="ui-stack">
              <h2 className="ui-panel-title">{m('record_search_title')}</h2>
              <form
                className="ui-row"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (query.trim()) search()
                }}
              >
                <input
                  type="search"
                  className="ui-input flex-1"
                  aria-label={m('record_search_title')}
                  value={query}
                  maxLength={64}
                  autoComplete="off"
                  disabled={busy}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setPlayer(null)
                  }}
                  placeholder={m('record_placeholder')}
                />
                {native && (
                  <Button
                    type="button"
                    icon={FolderOpen}
                    disabled={busy}
                    onClick={() => void run(async () => {
                      const result = await window.electronAPI.eslLocateSave()
                      if (result.error) throw Error(result.error)
                      if (result.success && result.steamId) {
                        setQuery(result.steamId)
                        setPlayer(null)
                      }
                    })}
                  >
                    {t('saves.fromFolder')}
                  </Button>
                )}
                <Button type="submit" variant="primary" icon={Search} disabled={!query.trim()} loading={busy}>
                  {m('search_btn')}
                </Button>
              </form>
              <p className="ui-muted">{t('saves.upload')} {native && t('saves.lookupHint')}</p>
              {player && (
                <>
                  <div className="ui-row">
                    <strong className="truncate">{player.username}</strong>
                    <code className="ui-muted can-copy">{player.steamID}</code>
                    <Button
                      className="ml-auto"
                      icon={ExternalLink}
                      disabled={busy}
                      onClick={() =>
                        void run(async () =>
                          check(
                            await window.electronAPI.openExternalUrl(
                              'https://www.nightreigngg.com/user/' + encodeURIComponent(player.steamID),
                            ),
                          ),
                        )
                      }
                    >
                      {t('saves.view')}
                    </Button>
                  </div>
                  <div className="record-stats">
                    {[
                      player.totalGames,
                      player.totalWins,
                      player.timePlayed || '—',
                      (player.totalGames > 0 ? Math.round((100 * player.totalWins) / player.totalGames) : 0) + '%',
                    ].map((v, i) => (
                      <div key={i}>
                        <span>{t('saves.' + ['total', 'wins', 'time', 'winRate'][i])}</span>
                        <strong>{v}</strong>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="ui-stack">
              <h2 className="ui-panel-title">{m('seamless_title')}</h2>
              {native && <p className="ui-muted">{t('saves.seamlessHint')}</p>}
              <p className="ui-muted">
                {versions
                  ? t('saves.found', {
                      local: versions.localVersion || t('saves.absent'),
                      latest: versions.version || '—',
                    })
                  : t('saves.check')}
              </p>
              <div className="ui-actions">
                <Button icon={RefreshCw} loading={busy} onClick={() => void run(releases)}>
                  {m('check_update')}
                </Button>
                <Button
                  variant="primary"
                  disabled={busy || !versions?.hasUpdate || (native && !versions.approval)}
                  onClick={() => void install()}
                  icon={Download}
                >
                  {m('download_update')}
                </Button>
                <Button
                  className="ml-auto"
                  icon={Gamepad2}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      if (native) check(await window.electronAPI.openGamepadFixGuide())
                      else window.dispatchEvent(new Event('nmodm-gamepad-guide'))
                    })
                  }
                >
                  {t('saves.gamepad')}
                </Button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
