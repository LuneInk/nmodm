import { useModInstall } from '../components/library/useModInstall'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArchiveRestore,
  ArrowDownToLine,
  CirclePause,
  CloudDownload,
  Download,
  FolderOpen,
  RefreshCw,
} from 'lucide-react'
import type { VaultCatalog } from '../../../shared/vault'
import { useGameWorkspace } from '../hooks/useGameWorkspace'
import type { Inbox, useDownloads } from '../hooks/useDownloads'
import { invoke, library, useJob, useOperation, type PageProps } from '../hooks/useManager'
import { nativeDesktop } from '../platform'
import { Busy, Button, EmptyState, IconButton, Notice, Segments, readableError, useUI } from '../components/UI'
import { SearchBox, UpdateTarget } from '../components/library/Common'
import { prettySize, type InstallResult, type LibraryCatalog, type Source } from '../components/library/model'

const VaultPanel = lazy(() => import('../components/vault/VaultPanel'))

function LibraryVersions({
  gameId,
  name,
  onChanged,
  onLoaded,
  onBusyChange,
}: Pick<PageProps, 'gameId' | 'onBusyChange'> & {
  name?: string
  onChanged: () => void
  onLoaded: (catalog: VaultCatalog) => void
}) {
  const { t } = useTranslation('desk')
  const job = useJob()
  const { workspace, error, refresh } = useGameWorkspace(gameId)
  if (error)
    return (
      <EmptyState title={t('failed')} detail={readableError(error)}>
        <Button onClick={refresh}>{t('retry')}</Button>
      </EmptyState>
    )
  if (!workspace?.profileId) return <Busy />
  const { profileId, modsPath } = workspace
  return (
    <VaultPanel
      key={JSON.stringify([gameId, profileId, modsPath, name])}
      request={(input) => {
        const request = { ...input, expectedModsPath: modsPath }
        return input.action === 'review' || input.action === 'inspect' || input.action === 'install'
          ? job(gameId, 'vault', profileId, request)
          : invoke(gameId, 'game:vault', profileId, request)
      }}
      initialName={name}
      onLoaded={onLoaded}
      onChanged={onChanged}
      onBusyChange={onBusyChange}
    />
  )
}

type Tab = NonNullable<PageProps['resourceLink']>['resource']
type Pending = Source & { filename: string }

export default function LibraryPage({
  gameId,
  onNavigate,
  onBusyChange,
  downloads,
  resourceLink,
  onResourceChange,
}: PageProps & { downloads: ReturnType<typeof useDownloads>; onResourceChange: (tab: Tab) => void }) {
  const { t } = useTranslation('desk')
  const ui = useUI(),
    job = useJob()
  const [tab, setTab] = useState<Tab>(resourceLink?.resource ?? 'backups')
  useEffect(() => onResourceChange(tab), [onResourceChange, tab])
  const [historyName, setHistoryName] = useState(resourceLink?.name)
  const lastLink = useRef(resourceLink)
  const [catalog, setCatalog] = useState<LibraryCatalog>({ installed: [], backups: [] })
  const [loading, setLoading] = useState(!nativeDesktop || tab !== 'backups')
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [target, setTarget] = useState('')
  const [pending, setPending] = useState<Pending[]>([])
  const [panelBusy, setPanelBusy] = useState(false)
  const sequence = useRef(0)
  const { busy: running, run } = useOperation(onBusyChange)
  const busy = running || panelBusy
  const { inbox, refresh: refreshInbox } = downloads
  useEffect(() => {
    if (tab === 'downloads') refreshInbox()
  }, [gameId, tab, refreshInbox])
  const panelState = (value: boolean) => {
    setPanelBusy(value)
    onBusyChange(value)
  }
  const request = <T,>(...args: unknown[]) => library<T>(gameId, ...args)
  const refresh = async () => {
    const id = ++sequence.current
    setError('')
    try {
      const next = await request<LibraryCatalog>('list')
      if (id === sequence.current) {
        setCatalog(next)
        setTarget((old) => (next.installed.some((row) => row.name === old) ? old : ''))
      }
    } catch (e) {
      if (id === sequence.current) setError(readableError(e))
    } finally {
      if (id === sequence.current) setLoading(false)
    }
  }
  useEffect(() => {
    // Versions and the local list read the same native catalog. Reuse the loaded result.
    if (!nativeDesktop || tab !== 'backups') void refresh()
    return () => {
      sequence.current++
    }
  }, [gameId])
  useEffect(() => {
    if (tab !== 'downloads') return
    let alive = true
    void request<Pending[]>('pending')
      .then((rows) => {
        if (alive) setPending(rows)
      })
      .catch(ui.fail)
    return () => {
      alive = false
    }
  }, [gameId, tab, inbox])
  const switchTab = (next: Tab, name?: string) => {
    if (busy) return
    setTab(next)
    setHistoryName(next === 'backups' ? name : undefined)
    setQuery('')
    setTarget('')
    if (nativeDesktop && next === 'backups') {
      sequence.current++
      setLoading(false)
    } else void refresh()
  }
  useEffect(() => {
    if (!resourceLink || resourceLink === lastLink.current || busy) return
    lastLink.current = resourceLink
    switchTab(resourceLink.resource, resourceLink.name)
  }, [resourceLink, busy])
  const { setReceipt, installed, feedback } = useModInstall({
    gameId,
    onNavigate,
    busy,
    run,
    onRefresh: async () => {
      setTarget('')
      setQuery('')
      await refresh()
    },
  })
  const restore = (id: string, name: string) =>
    run(async () => {
      if (!(await job(gameId, 'restore', id, name))) return
      setReceipt(undefined)
      ui.toast(t('lib.restoreOK'))
      setQuery('')
      await refresh()
    })
  const watch = (action: 'watch' | 'stop' | 'downloads') =>
    run(async () => {
      const result = await request<Inbox | null>(action)
      if (result) downloads.update(result)
    })
  const forget = (filename: string) =>
    run(async () => {
      await request('forget-download', filename)
      downloads.update(await request<Inbox>('downloads'))
    })
  const download = (name: string) =>
    run(async () => {
      const result = await job<InstallResult>(gameId, 'download', name, target || null)
      if (!result) return
      installed(result)
      downloads.update(await request<Inbox>('downloads'))
    })
  const match = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase())
  const recent = catalog.backups.filter((item) => match(item.name))
  const ready = inbox.files.filter((item) => match(item.name))
  const waiting = pending.filter(
    (row) =>
      match(row.filename) &&
      !inbox.files.some((f) => f.nexus?.filename === row.filename || f.mismatch?.filename === row.filename),
  )
  return (
    <div className="ui-fill library-page" data-resource={tab}>
      <h1 className="sr-only">
        {t(nativeDesktop ? (tab === 'downloads' ? 'lib.downloads' : 'nav.history') : 'library')}
      </h1>
      {!nativeDesktop && (
        <div className="library-tabs">
          <Segments
            tabs
            label={t('library')}
            value={tab}
            disabled={busy}
            onChange={(next) => switchTab(next)}
            items={[
              {
                value: 'backups',
                label: t(nativeDesktop ? 'nav.history' : 'lib.backups') + ' ' + catalog.backups.length,
                icon: ArchiveRestore,
              },
              {
                value: 'downloads',
                label: t('lib.downloads') + (inbox.files.length ? ' ' + inbox.files.length : ''),
                icon: Download,
              },
            ]}
          />
        </div>
      )}
      {error && (
        <div className="mb-3">
          <Notice
            tone="danger"
            action={
              <Button small onClick={refresh}>
                {t('retry')}
              </Button>
            }
          >
            {error}
          </Notice>
        </div>
      )}
      {tab !== 'backups' && feedback}
      {nativeDesktop && tab === 'backups' ? (
        <Suspense fallback={<Busy />}>
          <LibraryVersions
            gameId={gameId}
            name={historyName}
            onBusyChange={panelState}
            onChanged={() => setReceipt(undefined)}
            onLoaded={(next) => {
              setError('')
              setCatalog(next)
            }}
          />
        </Suspense>
      ) : (
        <section className="ui-fill ui-panel library-pane">
          {tab === 'downloads' && (
            <div className="ui-panel-bar">
              <div className="entry-text">
                <strong className="can-copy" title={inbox.folder || ''}>
                  {inbox.folder || t('lib.chooseDownload')}
                </strong>
                <span title={t('lib.watchHint')}>{t('lib.watchHint')}</span>
              </div>
              {(inbox.folder || downloads.error) && (
                <IconButton
                  icon={CirclePause}
                  label={t('lib.stop')}
                  disabled={busy}
                  onClick={() => void watch('stop')}
                />
              )}
              <Button icon={FolderOpen} disabled={busy} onClick={() => void watch('watch')}>
                {t('lib.chooseDownload')}
              </Button>
            </div>
          )}
          {tab === 'downloads' && downloads.error && <Notice tone="danger">{downloads.error}</Notice>}
          <div className="ui-row manager-toolbar">
            <SearchBox query={query} onChange={setQuery} label={t('search')} />
            {tab === 'downloads' && (
              <UpdateTarget targets={catalog.installed} name={target} onChange={setTarget} disabled={busy} />
            )}
            <IconButton
              label={t('refresh')}
              icon={RefreshCw}
              disabled={busy}
              loading={loading}
              onClick={() => (tab === 'downloads' ? watch('downloads') : refresh())}
            />
          </div>
          <div className="ui-scroll">
            {loading ? (
              <Busy />
            ) : tab === 'backups' ? (
              recent.length ? (
                recent.map((item) => (
                  <div key={item.id} className="library-row">
                    <ArchiveRestore size={18} />
                    <div className="entry-text">
                      <strong title={item.name}>{item.name}</strong>
                      <span>{new Date(item.date).toLocaleString()}</span>
                    </div>
                    <Button
                      small
                      disabled={busy}
                      icon={ArchiveRestore}
                      onClick={() => void restore(item.id, item.name)}
                    >
                      {t('lib.restore')}
                    </Button>
                  </div>
                ))
              ) : (
                <EmptyState
                  icon={ArchiveRestore}
                  title={query ? t('lib.match') : t('lib.noBackup')}
                  detail={t('lib.backupHint')}
                />
              )
            ) : (
              <>
                {!ready.length && !waiting.length && (
                  <EmptyState
                    icon={Download}
                    title={query ? t('lib.match') : t('lib.waiting')}
                    detail={t('lib.watchHint')}
                  />
                )}
                {ready.map(({ mismatch, ...item }) => (
                  <div key={item.name} className="library-row">
                    <Download size={17} />
                    <div className="entry-text">
                      <strong title={item.name}>{item.name}</strong>
                      {mismatch ? (
                        <span
                          role="status"
                          title={t('nx.sizeBytes', {
                            expected: mismatch.expectedBytes.toLocaleString(),
                            actual: item.size.toLocaleString(),
                          })}
                        >
                          {t('nx.sizeMismatch', { size: prettySize(mismatch.expectedBytes) })}
                        </span>
                      ) : item.tooLarge ? (
                        <span>{t('lib.tooLarge')}</span>
                      ) : (
                        <span>
                          {new Date(item.date).toLocaleString()} · {prettySize(item.size)}
                          {item.nexus && ' · Nexus #' + item.nexus.id}
                        </span>
                      )}
                    </div>
                    {mismatch && (
                      <Button small disabled={busy} onClick={() => void forget(mismatch.filename)}>
                        {t('lib.forget')}
                      </Button>
                    )}
                    <Button
                      small
                      icon={ArrowDownToLine}
                      disabled={busy || !!mismatch || item.tooLarge}
                      onClick={() => void download(item.name)}
                    >
                      {t('lib.install')}
                    </Button>
                  </div>
                ))}
                {waiting.map((item) => (
                  <div key={item.filename} className="library-row">
                    <CloudDownload size={17} />
                    <div className="entry-text">
                      <strong title={item.filename}>{item.filename}</strong>
                      <span>
                        {t('lib.pending')} · Nexus #{item.id}
                      </span>
                    </div>
                    <Button small disabled={busy} onClick={() => void forget(item.filename)}>
                      {t('lib.forget')}
                    </Button>
                  </div>
                ))}
              </>
            )}
          </div>
          {tab === 'backups' && (
            <footer className="ui-footer">
              <span className="ui-muted min-w-0 flex-1">{t('lib.backupHint')}</span>
            </footer>
          )}
        </section>
      )}
    </div>
  )
}
