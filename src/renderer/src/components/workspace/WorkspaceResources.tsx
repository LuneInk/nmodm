import type { useDownloads } from '../../hooks/useDownloads'
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, CloudDownload, ExternalLink, FileCog, FolderOpen, Link2, RefreshCw } from 'lucide-react'
import { library, useJob, type PageProps, type ProfileLink, type useOperation } from '../../hooks/useManager'
import { Button, Busy, IconButton, useUI } from '../UI'
import { NexusSourceDialog, sourceDraft, type NexusLink } from '../library/NexusSourceDialog'
import { changed, type Installed, type LibraryCatalog, type InstallResult } from '../library/model'

const LibraryFiles = lazy(() => import('../library/LibraryFiles'))
const NexusPanel = lazy(() => import('../library/NexusPanel'))
const CommunityPanel = lazy(() => import('../library/CommunityPanel'))

export type ModSource = 'local' | 'nexus' | 'community'

type ResourceProps = PageProps & {
  active: boolean
  snapshot: number
  scope: string
  locked: boolean
  flush: () => Promise<boolean>
  run: ReturnType<typeof useOperation>['run']
  onRefresh: () => Promise<void>
  onSource: (value: ModSource) => void
}

// Keep installation metadata separate from load order. An installation can own
// several packages and DLLs, and external rows are never managed by the library.
export function useWorkspaceResources({
  gameId,
  active,
  snapshot,
  scope,
  locked,
  run,
  flush,
  onRefresh,
  onSource,
  onBusyChange,
}: ResourceProps) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const job = useJob()
  const [result, setResult] = useState<{ scope: string; items: Installed[] }>()
  const catalog = useMemo(() => (result?.scope === scope ? result.items : []), [result, scope])
  const [files, setFiles] = useState('')
  const [source, setSource] = useState<NexusLink | null>(null)
  const [initial, setInitial] = useState<Installed>()
  const [failure, setFailure] = useState(false)
  const sequence = useRef(0)
  async function refresh() {
    const ticket = ++sequence.current
    try {
      const result = await library<LibraryCatalog>(gameId, 'list')
      if (ticket === sequence.current) {
        setResult({ scope, items: result.installed })
        setFailure(false)
      }
    } catch {
      if (ticket === sequence.current) {
        setResult(undefined)
        setFailure(true)
      }
    }
  }
  useEffect(() => {
    if (!active || !snapshot) return
    void refresh()
    return () => {
      sequence.current++
    }
  }, [gameId, active, snapshot, scope])
  const installed = useMemo(() => new Map(catalog.map((item) => [item.name.toLowerCase(), item])), [catalog])
  const link = (remove = false) =>
    run(async () => {
      if (!source || !(await flush())) return
      await library(gameId, 'nexus-link', source.name, remove ? '' : source.id.trim(), source.version.trim())
      ui.toast(t('saved'))
      setSource(null)
      await refresh()
    })
  const check = (name?: string) =>
    run(async () => {
      if (!(await flush())) return
      const result = await job<{ checked: number; changed: string[]; failed: string[] }>(
        gameId,
        'nexus-check',
        name || null,
      )
      if (!result) return
      ui.toast(
        t('lib.checked', { checked: result.checked, changed: result.changed.length, failed: result.failed.length }),
        result.failed.length ? 'warn' : 'info',
      )
      await refresh()
    })
  const editConfig = (name: string) => run(async () => {
    if (!locked && await flush()) setFiles(name)
  })
  const showFolder = (name: string) => run(() => library(gameId, 'show', name, 'folder'))
  const controls = (item: Installed) => {
    const nx = item.nexus
    return (
      <div className="root-tools" data-folder={item.name}>
        <Button
          small
          disabled={locked}
          icon={FileCog}
          onClick={() => void editConfig(item.name)}
        >
          {t('mod.configFiles')}
        </Button>
        <IconButton
          small
          disabled={locked}
          label={t('openFolder') + ' · ' + item.name}
          icon={FolderOpen}
          onClick={() => void showFolder(item.name)}
        />
        <IconButton
          small
          disabled={locked}
          label={t('lib.link')}
          icon={Link2}
          onClick={() => setSource(sourceDraft(item))}
        />
        {nx && (
          <>
            <Button
              small
              variant="ghost"
              disabled={locked}
              icon={CloudDownload}
              className="source-detail"
              title={t('lib.details')}
              onClick={() =>
                void run(async () => {
                  if (await flush()) {
                    setInitial(item)
                    onSource('nexus')
                  }
                })
              }
            >
              <span className="truncate">
                Nexus #{nx.id} {nx.version} {changed(item) ? '→ ' + nx.latest : ''}
              </span>
            </Button>
            <IconButton
              small
              disabled={locked}
              icon={ExternalLink}
              label={t('nx.open')}
              onClick={() => void run(() => library(gameId, 'nexus-open', nx.id))}
            />
            <IconButton
              small
              disabled={locked}
              icon={RefreshCw}
              label={t('lib.checkOne')}
              onClick={() => void check(item.name)}
            />
          </>
        )}
      </div>
    )
  }
  const dialogs = (
    <>
      <NexusSourceDialog
        source={source}
        setSource={setSource}
        busy={locked}
        linked={!!(source && installed.get(source.name.toLowerCase())?.nexus)}
        link={link}
      />
      {files && (
        <Suspense fallback={<Busy />}>
          <LibraryFiles
            name={files}
            gameId={gameId}
            onBusyChange={onBusyChange}
            onClose={() => {
              setFiles('')
              void onRefresh()
            }}
          />
        </Suspense>
      )}
    </>
  )
  return {
    catalog,
    installed,
    controls,
    editConfig,
    showFolder,
    dialogs,
    initial,
    clearInitial: () => setInitial(undefined),
    failure,
    refresh,
    check,
  }
}

// Like the local list, remote panels stay mounted after their first visit.
// Remount the browser when the active profile/root changes, never carry a
// previous installation target into a new scope.
export function ResourceBrowser({
  gameId,
  source,
  initial,
  catalog,
  onBusyChange,
  onNavigate,
  onInstall,
  queue,
  request,
  locked,
}: PageProps & {
  source: ModSource
  initial?: Installed
  catalog: Installed[]
  onInstall: (value: InstallResult) => void
  queue?: ReturnType<typeof useDownloads>
  request?: ProfileLink
  locked: boolean
}) {
  const { t } = useTranslation('desk')
  // Dismissing the return banner must not remount the user's results or details.
  const [dismissed, setDismissed] = useState<ProfileLink>()
  const returning = request !== dismissed ? request : undefined
  const [nexus, setNexus] = useState(false)
  const [community, setCommunity] = useState(false)
  useEffect(() => {
    if (source === 'nexus') setNexus(true)
    if (source === 'community') setCommunity(true)
  }, [source])
  return (
    <>
      {(nexus || source === 'nexus') && (
        <div className="ui-fill resource-browser library-page" data-browser="nexus" hidden={source !== 'nexus'}>
          {returning && (
            <div className="resource-return">
              <Button
                small
                icon={ArrowLeft}
                disabled={locked}
                variant="ghost"
                onClick={() => {
                  onNavigate('profiles', { profileId: returning.profileId, tab: 'required' })
                }}
              >
                {t('prof.backToResource')}
              </Button>
              <Button small variant="ghost" disabled={locked} onClick={() => setDismissed(returning)}>
                {t('close')}
              </Button>
            </div>
          )}
          <Suspense fallback={<Busy />}>
            <NexusPanel
              key={JSON.stringify([request?.profileId, request?.requirement, initial?.name, initial?.nexus?.id])}
              gameId={gameId}
              initial={initial}
              requested={returning?.requirement}
              installed={catalog}
              onBusyChange={onBusyChange}
              onDownloads={() => onNavigate('downloads')}
              onInstall={onInstall}
              queue={queue}
            />
          </Suspense>
        </div>
      )}
      {(community || source === 'community') && (
        <div className="ui-fill resource-browser library-page" data-browser="community" hidden={source !== 'community'}>
          <Suspense fallback={<Busy />}>
            <CommunityPanel gameId={gameId} onBusyChange={onBusyChange} onNavigate={onNavigate} />
          </Suspense>
        </div>
      )}
    </>
  )
}
