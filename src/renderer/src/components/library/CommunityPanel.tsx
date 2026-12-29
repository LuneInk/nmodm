import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, CircleCheck, CloudDownload, FileInput, Layers3, RefreshCw } from 'lucide-react'
import type { ProfileSummary } from '../../../../shared/profiles'
import { library, useJob, useOperation, type PageProps } from '../../hooks/useManager'
import { Badge, Busy, Button, EmptyState, IconButton, Notice, readableError } from '../UI'
import { gameName } from '../GameSwitcher'
import { SearchBox } from './Common'
import { prettySize, type CommunityCatalog } from './model'
export default function CommunityPanel(props: PageProps) {
  return <CommunityGame key={props.gameId} {...props} />
}

function CommunityGame({ gameId, onBusyChange, onNavigate }: PageProps) {
  const { t } = useTranslation('desk')
  const { run, busy } = useOperation(onBusyChange)
  const job = useJob()
  const [data, setData] = useState<CommunityCatalog | null>(null)
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<ProfileSummary | null>(null)
  const load = () =>
    run(async () => {
      setError('')
      try {
        setData(await library<CommunityCatalog>(gameId, 'community', !!data || !!error))
      } catch (e) {
        setError(readableError(e))
      }
    })
  const add = (file: string) =>
    run(async () => {
      const result = await job<ProfileSummary>(gameId, 'community-import', file, data?.revision)
      if (result) setSelected(result)
    })
  const rows =
    data?.entries.filter((entry) =>
      (entry.name + ' ' + entry.file).toLowerCase().includes(query.trim().toLowerCase())
    ) || []
  return (
    <section className="ui-fill ui-panel">
      <div className="ui-panel-bar">
        <h2 className="ui-panel-title">
          <Layers3 size={17} />
          <span className="truncate">{gameName(gameId)}</span>
          {data && <Badge>{data.entries.length}</Badge>}
        </h2>
        <div className="ui-actions">
          <Button
            small
            icon={ArrowUpRight}
            variant="ghost"
            onClick={() => void run(() => library(gameId, 'community-open'))}
          >
            me3-profiles
          </Button>
          {data && <IconButton icon={RefreshCw} label={t('refresh')} loading={busy} onClick={load} />}
        </div>
      </div>
      <div className="ui-scroll ui-section">
        <div className="ui-stack">
          {error && (
            <Notice
              tone="danger"
              action={
                <Button small disabled={busy} onClick={load}>
                  {t('retry')}
                </Button>
              }
            >
              {error}
            </Notice>
          )}
          {data?.stale && <Notice tone="warn">{t('lib.cache')}</Notice>}
          {selected && (
            <Notice
              tone="success"
              action={
                <Button
                  small
                  icon={CircleCheck}
                  onClick={() => onNavigate('profiles', { profileId: selected.id, tab: 'required' })}
                >
                  {t('prof.required')}
                </Button>
              }
            >
              {t('lib.imported', { name: selected.name })}
            </Notice>
          )}
          {!data ? (
            busy ? (
              <Busy />
            ) : (
              <EmptyState title="me3-profiles" icon={Layers3} detail={t('lib.communityHint')}>
                <p>{t('lib.network')}</p>
                <Button variant="primary" icon={CloudDownload} disabled={busy} onClick={load}>
                  {t('lib.catalog')}
                </Button>
                <Button small variant="ghost" onClick={() => onNavigate('profiles')}>
                  {t('prof.import')}
                </Button>
              </EmptyState>
            )
          ) : (
            <>
              <p className="ui-muted">
                {t('lib.communityHint')}{' '}
                <span className="can-copy" title={data.revision}>{t('lib.communityRevision', { revision: data.revision.slice(0, 8) })}</span>
              </p>
              <SearchBox query={query} onChange={setQuery} />
              {!rows.length ? (
                <EmptyState title={query ? t('lib.match') : t('lib.noCommunity')} />
              ) : (
                <div>
                  {rows.map((entry) => (
                    <div className="library-row" key={entry.file}>
                      <div className="entry-text">
                        <strong title={entry.name}>{entry.name}</strong>
                        <span title={entry.file}>
                          {prettySize(entry.size)} · {entry.file}
                        </span>
                      </div>
                      {entry.script && <Badge tone="warn">{t('lib.skipScript')}</Badge>}
                      <Button icon={FileInput} small disabled={busy} onClick={() => void add(entry.file)}>
                        {t('prof.import')}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <div className="ui-footer">
        <p className="ui-muted">{t('lib.trust')}</p>
      </div>
    </section>
  )
}
