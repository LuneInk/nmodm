import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeft,
  ArrowUpRight,
  Box,
  ChevronRight,
  CloudDownload,
  Download,
  ExternalLink,
  KeyRound,
  LogOut,
  PackageSearch,
  Search,
  UserRound,
} from 'lucide-react'
import type { GameId } from '../../../../shared/games'
import { nativeDesktop as native } from '../../platform'
import type { useDownloads, Inbox } from '../../hooks/useDownloads'
import { manualDownload } from './manualDownload'
import { invoke, library, useJob, useOperation, type ProfileLink } from '../../hooks/useManager'
import { Badge, Busy, Button, EmptyState, IconButton, Modal, Notice, Toggle, readableError, useUI } from '../UI'
import { UpdateTarget } from './Common'
import {
  publishedSize,
  type Account,
  type Installed,
  type InstallResult,
  type NexusMod,
  type ModDetails,
  type PublishedFile,
} from './model'

type PendingAccount = { id: number; user: NonNullable<Account['user']> }

interface Props {
  gameId: GameId
  installed: Installed[]
  queue?: Pick<ReturnType<typeof useDownloads>, 'inbox' | 'update'>
  initial?: Installed
  requested?: ProfileLink['requirement']
  onBusyChange: (state: boolean) => void
  onDownloads: () => void
  onInstall: (v: InstallResult) => void
}
export default function NexusPanel(props: Props) {
  return <NexusGame key={props.gameId} {...props} />
}

function NexusGame({ gameId, queue, installed, initial, requested, onBusyChange, onDownloads, onInstall }: Props) {
  const { t } = useTranslation('desk')
  const ui = useUI(),
    job = useJob()
  const { busy, run } = useOperation(onBusyChange)
  const [account, setAccount] = useState<Account | null>(null)
  const watching = !!queue?.inbox.folder
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const [ssoFallback, setSsoFallback] = useState(false)
  const [error, setError] = useState('')
  const [connect, setConnect] = useState(false)
  const [remember, setRemember] = useState(false)
  const credential = useRef<HTMLInputElement>(null)
  const cancelled = useRef(false)
  const [validating, setValidating] = useState(false)
  const [keyReady, setKeyReady] = useState(false)
  const initialId = requested?.id || initial?.nexus?.id
  const [query, setQuery] = useState(initialId || '')
  const [results, setResults] = useState<NexusMod[] | null>(null)
  const [details, setDetails] = useState<ModDetails | null>(null)
  const [files, setFiles] = useState<PublishedFile[]>([])
  const [chosen, setTarget] = useState(initial?.name || '')
  // A retained browser can outlive a local rename or uninstall. Never send
  // a replacement target that the destination picker no longer displays.
  const target = installed.some((item) => item.name === chosen) ? chosen : ''
  useEffect(() => {
    if (chosen && !target) setTarget('')
  }, [chosen, target])
  const [loading, setLoading] = useState(false)
  const user = account?.user
  const direct = user?.premium && files.some((file) => !file.browserOnly)
  const request = <T,>(...args: unknown[]) => library<T>(gameId, ...args)
  const website = (id?: string) => void request('nexus-open', id).catch(ui.fail)
  useEffect(() => {
    let active = true
    void request<Account>('nexus-session')
      .then((value) => {
        if (active) setAccount(value)
      })
      .catch((e) => {
        if (active) setError(readableError(e))
        // A saved account protected on another PC may be unreadable. Keep
        // sign-in available without deleting or replacing that account.
        if (active && native) {
          void request<boolean>('nexus-sso-available')
            .then((enabled) => {
              if (active) setSsoFallback(enabled === true)
            })
            .catch(() => {})
        }
      })
    return () => {
      active = false
      cancelled.current = true
    }
  }, [gameId])
  const closeConnect = () => {
    cancelled.current = true
    if (credential.current) credential.current.value = ''
    setKeyReady(false)
    setRemember(false)
    setConnect(false)
  }
  const signIn = (sso: boolean) =>
    run(async () => {
      if (!sso && !keyReady) return
      cancelled.current = false
      const clearInput = () => {
        if (credential.current) credential.current.value = ''
        setKeyReady(false)
      }
      if (native) {
        // The task dialog owns SSO cancellation. The API key field is never
        // passed to that job, even if the user typed a key before choosing SSO.
        setValidating(!sso)
        const pending = sso
          ? job<PendingAccount>(gameId, 'nexus-sso', remember)
          : request<PendingAccount>('nexus-begin-connect', credential.current?.value.trim(), remember)
        clearInput()
        let candidate: PendingAccount | null
        try {
          candidate = await pending
        } catch (e) {
          if (cancelled.current) return
          throw e
        } finally {
          setValidating(false)
        }
        if (!candidate) return
        const replace = remember && (!account || user)
        const approved =
          !cancelled.current &&
          (!replace ||
            (await ui.ask({
              title: t('nx.replaceSaved'),
              detail: candidate.user.name + '\n' + t('nx.replaceHint'),
              confirm: t('nx.replace'),
              danger: true,
            })))
        if (!(await request('nexus-finish-connect', candidate.id, approved && !cancelled.current))) return
      } else {
        const pending = sso
          ? job(gameId, 'nexus-sso', remember)
          : request('nexus-connect', credential.current?.value.trim(), remember)
        clearInput()
        if (!(await pending)) return
      }
      setAccount(await request<Account>('nexus-session'))
      setResults(null)
      setDetails(null)
      setFiles([])
      setError('')
      closeConnect()
      ui.toast(t('nx.connected'))
    })
  const signOut = async () => {
    if (
      !(await ui.ask({
        title: t('nx.signOut'),
        confirm: t('nx.signOut'),
        danger: true,
        detail: native ? t('nx.forgetHint') : undefined,
      }))
    )
      return
    void run(async () => {
      await request('nexus-logout')
      setAccount(await request<Account>('nexus-session'))
      setResults(null)
      setDetails(null)
      setFiles([])
      setError('')
      ui.toast(t('nx.signedOut'))
    })
  }
  const search = (term: string) =>
    run(async () => {
      setError('')
      setDetails(null)
      setFiles([])
      setResults(null)
      setLoading(true)
      try {
        setResults(await request<NexusMod[]>('nexus', term.trim()))
      } catch (e) {
        setError(readableError(e))
      } finally {
        setLoading(false)
      }
    })
  const show = (id: string) =>
    run(async () => {
      setError('')
      setLoading(true)
      try {
        const meta = await request<ModDetails>('nexus-details', id)
        setDetails(meta)
        setFiles([])
        const connected = installed.find((entry) => entry.nexus?.id === id && entry.name === initial?.name)
        setTarget(connected?.name || '')
        setFiles(await request<PublishedFile[]>('nexus-files', id))
      } catch (e) {
        setError(readableError(e))
      } finally {
        setLoading(false)
      }
    })
  const install = (file: PublishedFile, manual = false) =>
    run(async () => {
      if (!details) return
      if (manual || file.browserOnly) {
        const result = await manualDownload(
          {
            gameId,
            folder: queue?.inbox.folder,
            current: () => invoke(gameId, 'game:workspace'),
            choose: (scope) => request<Inbox | null>('watch', null, null, scope),
            valid: () => mounted.current,
            update: (next) => queue?.update(next),
            track: (game, mod, id, scope) => library(game, 'nexus-manual', mod, id, scope),
          },
          details.id,
          file.id,
        )
        if (result === 'changed') ui.toast(t('mod.planChanged'), 'warn')
        else if (result === 'tracked') ui.toast(t('nx.tracked'), 'info')
      } else {
        const result = await job<InstallResult>(gameId, 'nexus-install', details.id, null, file.id, target || null)
        if (result) onInstall(result)
      }
    })
  return (
    <section className="ui-fill ui-panel nexus-panel">
      <div className="ui-panel-bar">
        <h2 className="ui-panel-title">
          <Box size={17} />
          Nexus Mods
        </h2>
        <div className="ui-actions">
          {user && (
            <>
              <UserRound size={16} />
              <span title={user.name} className="truncate max-w-[150px]">
                {user.name}
              </span>
              <Badge tone="info">{t(user.premium ? 'nx.premium' : 'nx.standard')}</Badge>
              <Badge>{t(user.remembered ? 'nx.remembered' : 'nx.session')}</Badge>
            </>
          )}
          {user && native && (
            <IconButton
              small
              label={t('nx.reconnect')}
              disabled={busy}
              icon={KeyRound}
              onClick={() => setConnect(true)}
            />
          )}
          {(user || (!account && error)) && (
            <IconButton small label={t('nx.signOut')} disabled={busy} icon={LogOut} onClick={signOut} />
          )}
          {user && !details && (
            <IconButton small label={t('nx.open')} icon={ArrowUpRight} onClick={() => website(initialId)} />
          )}
        </div>
      </div>
      {requested && (
        <div className="ui-row px-4 py-2">
          <Badge tone="info">Nexus #{requested.id}</Badge>
          <span className="ui-muted truncate can-copy" title={requested.hint}>
            {t('prof.resourceName', { name: requested.hint })}
          </span>
        </div>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {!account && !(native && error) ? (
        !error && <Busy />
      ) : !user ? (
        <div className="ui-scroll">
          <EmptyState icon={PackageSearch} title={t('nx.find')} detail={t('nx.offline')}>
            <form
              className="nx-browser-form"
              onSubmit={(event) => {
                event.preventDefault()
                website(query.trim())
              }}
            >
              <input
                className="ui-input"
                type="search"
                autoComplete="off"
                spellCheck={false}
                maxLength={500}
                aria-label={t('nx.id')}
                placeholder={t('nx.id')}
                disabled={busy}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button type="submit" variant="primary" icon={ExternalLink} disabled={busy}>
                {t(query.trim() ? 'nx.openFiles' : 'nx.open')}
              </Button>
            </form>
            <div className="ui-actions">
              {!account && native && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      setAccount(await request<Account>('nexus-session'))
                      setError('')
                    })
                  }
                >
                  {t('retry')}
                </Button>
              )}
              <Button variant="ghost" icon={KeyRound} disabled={busy} onClick={() => setConnect(true)}>
                {t('nx.signIn')}
              </Button>
            </div>
            <p className="ui-muted">{t('nx.anonymous')}</p>
          </EmptyState>
        </div>
      ) : details ? (
        <div className="ui-scroll">
          <div className="ui-section ui-stack">
            <div className="ui-actions">
              <Button
                icon={ArrowLeft}
                small
                disabled={busy}
                onClick={() => {
                  setDetails(null)
                  setFiles([])
                }}
              >
                {t('back')}
              </Button>
              <Button icon={ExternalLink} small onClick={() => website(details.id)}>
                {t('lib.website')}
              </Button>
            </div>
            <div className="nx-summary">
              {details.image && (
                <img
                  key={details.image}
                  alt=""
                  src={details.image}
                  referrerPolicy="no-referrer"
                  onError={(event) => {
                    event.currentTarget.hidden = true
                    event.currentTarget.style.display = 'none'
                  }}
                />
              )}
              <div className="ui-stack">
                <h3>{details.name}</h3>
                <span className="ui-muted">
                  {details.author} · {details.version} · {details.updated} · {t('nx.count')}{' '}
                  {details.downloads.toLocaleString()}
                </span>
                <p className="ui-description">{details.summary}</p>
              </div>
            </div>
            <div className="ui-actions">
              <h3 className="ui-panel-title mr-auto">{t('nx.files')}</h3>
              {direct && (
                <UpdateTarget
                  label={t('nx.directTarget')}
                  targets={installed}
                  name={target}
                  onChange={setTarget}
                  disabled={busy}
                />
              )}
            </div>
            {files.some((file) => file.browserOnly) && <p className="ui-muted">{t('nx.largeHint')}</p>}
            {!watching ? (
              <Notice
                action={
                  <Button small disabled={busy} onClick={onDownloads}>
                    {t('lib.downloads')}
                  </Button>
                }
              >
                {t('nx.noWatch')}
              </Notice>
            ) : (
              <div className="ui-actions">
                <span className="ui-muted">{t('nx.manualHint')}</span>
                <Button small icon={CloudDownload} disabled={busy} onClick={onDownloads}>
                  {t('lib.downloads')}
                </Button>
              </div>
            )}
            {loading ? (
              <Busy />
            ) : error ? (
              <Button small disabled={busy} onClick={() => void show(details.id)}>
                {t('retry')}
              </Button>
            ) : !files.length ? (
              <EmptyState title={t('nx.none')} />
            ) : (
              <div>
                {files.map((file) => (
                  <div key={file.id} className="library-row">
                    <div className="entry-text">
                      <strong title={file.name}>{file.label || file.name}</strong>
                      <span title={file.name}>
                        {[file.version, publishedSize(file), file.name].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                    <Button small icon={ExternalLink} disabled={busy} onClick={() => void install(file, true)}>
                      {t('nx.manual')}
                    </Button>
                    {user.premium && !file.browserOnly && (
                      <Button small icon={Download} disabled={busy} onClick={() => void install(file)}>
                        {t('nx.download')}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <form
            className="ui-row manager-toolbar"
            onSubmit={(e) => {
              e.preventDefault()
              void search(query)
            }}
          >
            <input
              className="ui-input"
              type="search"
              aria-label={t('nx.search')}
              placeholder={t('nx.search')}
              value={query}
              maxLength={500}
              disabled={busy}
              onChange={(e) => setQuery(e.target.value)}
            />
            <Button icon={Search} type="submit" disabled={busy}>
              {t('search')}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setQuery('')
                void search('')
              }}
            >
              {t('nx.recent')}
            </Button>
          </form>
          <div className="ui-scroll">
            {loading ? (
              <Busy />
            ) : !results?.length ? (
              <EmptyState icon={PackageSearch} title={results ? t('nx.empty') : t('nx.find')} detail={t('nx.linkHint')}>
                {initialId && (
                  <Button disabled={busy} onClick={() => void show(initialId)}>
                    {t('lib.details')} · #{initialId}
                  </Button>
                )}
              </EmptyState>
            ) : (
              results.map((row) => (
                <button
                  className="library-row interactive"
                  disabled={busy}
                  key={row.id}
                  onClick={() => void show(row.id)}
                >
                  <div className="entry-text">
                    <strong title={row.name}>{row.name}</strong>
                    <span>
                      {'#' + row.id} · {row.author}
                    </span>
                  </div>
                  {row.version && <Badge>{row.version}</Badge>}
                  <ChevronRight size={16} />
                </button>
              ))
            )}
          </div>
        </>
      )}
      <Modal
        open={connect}
        title={t('nx.signIn')}
        locked={busy && !validating}
        onClose={closeConnect}
        footer={
          <>
            <Button disabled={busy && !validating} onClick={closeConnect}>
              {t('cancel')}
            </Button>
            <Button type="submit" form="nexus-login" variant="primary" loading={busy} disabled={!keyReady || busy}>
              {t('nx.signIn')}
            </Button>
          </>
        }
      >
        <form
          className="ui-stack"
          id="nexus-login"
          onSubmit={(e) => {
            e.preventDefault()
            void signIn(false)
          }}
        >
          {(account?.sso ?? ssoFallback) && (
            <Button type="button" icon={ExternalLink} disabled={busy} onClick={() => void signIn(true)}>
              {t('nx.sso')}
            </Button>
          )}
          <label className="ui-field">
            <span>{t('nx.apiKey')}</span>
            <input
              ref={credential}
              type="password"
              className="ui-input"
              minLength={10}
              maxLength={512}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              onChange={(e) => setKeyReady(/^[\x21-\x7e]{10,512}$/.test(e.currentTarget.value.trim()))}
              required
              disabled={busy}
            />
          </label>
          <div>
            <Button
              type="button"
              small
              icon={ExternalLink}
              disabled={busy}
              onClick={() => void request('nexus-key').catch(ui.fail)}
            >
              {t('nx.keyPage')}
            </Button>
          </div>
          <div className="ui-option-line">
            {t('nx.remember')}
            <Toggle label={t('nx.remember')} checked={remember} onChange={setRemember} disabled={busy} />
          </div>
          <p className="ui-muted">{t(native ? 'nx.secureStorage' : 'nx.private')}</p>
          {native && !remember && (!account || user) && <p className="ui-muted">{t('nx.keepSaved')}</p>}
        </form>
      </Modal>
    </section>
  )
}
