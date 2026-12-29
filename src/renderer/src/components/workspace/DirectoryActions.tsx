import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArchiveRestore, FilePlus, FolderOpen, Import, Pencil, Trash2 } from 'lucide-react'
import { invoke, useJob, type PageProps } from '../../hooks/useManager'
import { nativeDesktop } from '../../platform'
import { Modal, Button, Busy, Menu } from '../UI'
import type { useWorkspaceResources } from './WorkspaceResources'
const VaultPanel = lazy(() => import('../vault/VaultPanel'))

export type DirectoryAction = 'file' | 'folder' | 'remove' | 'versions' | 'rename'
export type VersionTarget = { name: string; id: string; modsPath: string }

export function VersionDialog({
  gameId,
  onBusyChange,
  history,
  onClose,
  onChanged,
}: Pick<PageProps, 'gameId' | 'onBusyChange'> & {
  history: VersionTarget
  onClose: () => void
  onChanged: () => void
}) {
  const { t } = useTranslation('desk')
  const job = useJob()
  const [historyBusy, setHistoryBusy] = useState(false)
  return (
    <Modal
      open
      wide
      title={t('nav.history') + ' · ' + history.name}
      className="mod-version-dialog"
      locked={historyBusy}
      onClose={() => onClose()}
    >
      <Suspense fallback={<Busy />}>
        <VaultPanel
          scoped
          initialName={history.name}
          request={(input) => {
            const request = { ...input, expectedModsPath: history.modsPath }
            return input.action === 'review'
              ? job(gameId, 'vault', history.id, request)
              : invoke(gameId, 'game:vault', history.id, request)
          }}
          onBusyChange={(value) => {
            setHistoryBusy(value)
            onBusyChange?.(value)
          }}
          onChanged={() => {
            onClose()
            onChanged()
          }}
        />
      </Suspense>
    </Modal>
  )
}

// A single installation can contribute multiple loadable rows, or none.
// Always label the directory and bind every action to that exact scope.
export function DirectoryActions({
  folder,
  missing,
  resources,
  editLocked,
  manage,
}: {
  folder: string
  missing?: boolean
  resources: Pick<ReturnType<typeof useWorkspaceResources>, 'installed' | 'controls'>
  editLocked: boolean
  manage: (op: DirectoryAction, folder: string) => void
}) {
  const { t } = useTranslation('desk')
  const record = resources.installed.get(folder.toLowerCase())
  return (
    <div className="installation-actions">
      <small className="ui-muted" title={folder}>
        {t('mod.rootHint', { name: folder })}
      </small>
      {record && !missing && resources.controls(record)}
      <div className="ui-actions">
        {!missing && (
          <Menu
            icon={Import}
            disabled={editLocked}
            label={t('mod.update')}
            align="start"
            items={[
              { label: t('lib.replace'), icon: FilePlus, run: () => manage('file', folder) },
              { label: t('lib.replaceFolder'), icon: FolderOpen, run: () => manage('folder', folder) },
              { label: t('rename'), icon: Pencil, divider: true, run: () => manage('rename', folder) },
            ]}
          >
            {t('mod.update')}
          </Menu>
        )}
        {nativeDesktop && (
          <Button small icon={ArchiveRestore} disabled={editLocked} onClick={() => void manage('versions', folder)}>
            {t('mod.changeVersion')}
          </Button>
        )}
        {!missing && (
          <Button
            variant="ghost"
            small
            disabled={editLocked}
            icon={Trash2}
            className="mod-uninstall"
            onClick={() => void manage('remove', folder)}
          >
            {t('mod.uninstall')}
          </Button>
        )}
      </div>
    </div>
  )
}
