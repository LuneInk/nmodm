import { Link2Off } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button, Modal } from '../UI'
import type { Installed } from './model'

export type NexusLink = { name: string; version: string; id: string }
export function sourceDraft(item: Installed): NexusLink {
  return { name: item.name, id: item.nexus?.id || '', version: item.nexus?.version || '' }
}
export function NexusSourceDialog({
  source,
  setSource,
  busy,
  linked,
  link,
}: {
  source: NexusLink | null
  setSource: (source: NexusLink | null) => void
  busy: boolean
  linked: boolean
  link: (remove?: boolean) => void
}) {
  const { t } = useTranslation('desk')
  return (
    <Modal
      open={!!source}
      title={t('lib.link')}
      onClose={() => setSource(null)}
      locked={busy}
      footer={
        <>
          <Button disabled={busy} onClick={() => setSource(null)}>
            {t('cancel')}
          </Button>
          {source && linked && (
            <Button disabled={busy} icon={Link2Off} onClick={() => void link(true)}>
              {t('lib.unlink')}
            </Button>
          )}
          <Button loading={busy} variant="primary" disabled={!source?.id.trim()} onClick={() => void link()}>
            {t('save')}
          </Button>
        </>
      }
    >
      {source && (
        <div className="ui-stack">
          <strong className="break-all">{source.name}</strong>
          <p className="ui-description">{t('nx.hint')}</p>
          <label className="ui-field">
            <span>{t('nx.id')}</span>
            <input
              className="ui-input"
              value={source.id}
              maxLength={500}
              onChange={(e) => setSource({ ...source, id: e.target.value })}
            />
          </label>
          <label className="ui-field">
            <span>{t('nx.version')}</span>
            <input
              className="ui-input"
              value={source.version}
              maxLength={80}
              onChange={(e) => setSource({ ...source, version: e.target.value })}
            />
          </label>
        </div>
      )}
    </Modal>
  )
}
