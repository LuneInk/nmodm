import { useTranslation } from 'react-i18next'
import {
  ArchiveRestore,
  CheckCheck,
  ChevronDown,
  CircleOff,
  CloudDownload,
  Download,
  FilePlus,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Import,
  ListRestart,
  PackagePlus,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  UsersRound,
} from 'lucide-react'
import type { ProfileCatalog } from '../../../../shared/profiles'
import type { PageProps } from '../../hooks/useManager'
import type { useInventory } from '../../hooks/useInventory'
import { nativeDesktop } from '../../platform'
import { gameName, GameMark } from '../GameSwitcher'
import { Button, IconButton, Menu, Segments } from '../UI'
import ProfilePicker from '../ProfilePicker'
import type { useModInstall } from '../library/useModInstall'
import type { ModSource } from './WorkspaceResources'

type HeaderProps = PageProps & {
  catalog: ProfileCatalog
  inv: Pick<ReturnType<typeof useInventory>, 'reload' | 'reading' | 'saving' | 'refresh'>
  setup: Pick<ReturnType<typeof useModInstall>, 'chooseFolder' | 'importProfile'>
  locked: boolean
  editLocked: boolean
  switchingLocked: boolean
  linked: boolean
  beforePreview: () => Promise<boolean | undefined>
  compact: boolean
  canCheck: boolean
  hasItems: boolean
  hasResults: boolean
  source: ModSource
  downloads: number
  activate: (id: string) => void
  create: (blank: boolean) => void
  batch: (enable: boolean) => void
  reset: () => void
  add: (native: boolean) => void
  switchSource: (next: ModSource) => void
  openInstall: () => void
  openMods: () => void
  options: () => void
  check: () => void
}

export default function WorkspaceHeader({
  gameId,
  onBusyChange,
  onNavigate,
  catalog,
  inv,
  setup,
  locked,
  editLocked,
  switchingLocked,
  linked,
  beforePreview,
  compact,
  canCheck,
  hasItems,
  hasResults,
  source,
  downloads,
  activate,
  create,
  batch,
  reset,
  add,
  switchSource,
  openInstall,
  openMods,
  options,
  check,
}: HeaderProps) {
  const { t } = useTranslation('desk')
  const game = gameName(gameId)
  return (
    <>
      <header className="workspace-head">
        <div className="work-title">
          <GameMark id={gameId} previewFor={gameId} />
          <h1 className="truncate" title={game}>
            {game}
          </h1>
        </div>
        <ProfilePicker
          gameId={gameId}
          onBusyChange={onBusyChange}
          onNavigate={onNavigate}
          catalog={catalog}
          onChange={activate}
          onCreate={create}
          disabled={switchingLocked}
          linked={linked}
          beforePreview={beforePreview}
          refresh={inv.reload}
        />
        <div className="workspace-actions">
          <Button
            className="workspace-setup"
            variant="ghost"
            title={t('mod.gameSetup')}
            aria-label={t('mod.gameSetup')}
            icon={SlidersHorizontal}
            disabled={locked}
            onClick={options}
          >
            <span>{t('mod.gameOptions')}</span>
          </Button>
          <IconButton
            className="workspace-folder"
            aria-keyshortcuts="Control+E"
            label={t('mod.openMods') + ' · Ctrl E'}
            icon={FolderOpen}
            disabled={locked}
            onClick={openMods}
          />
          <IconButton
            className="workspace-refresh"
            label={t('refresh')}
            loading={inv.reading}
            icon={RefreshCw}
            disabled={locked || inv.saving}
            onClick={inv.refresh}
          />
          <Menu
            className="workspace-more"
            disabled={locked}
            items={[
              ...(compact ? [{ label: t('mod.openMods') + ' · Ctrl E', icon: FolderOpen, run: openMods }] : []),
              ...(canCheck ? [{ label: t('lib.check'), icon: CloudDownload, run: check }] : []),
              ...(nativeDesktop
                ? [{ label: t('nav.history'), icon: ArchiveRestore, run: () => onNavigate?.('vault') }]
                : []),
              {
                label: t('mod.enableAll'),
                icon: CheckCheck,
                divider: true,
                disabled: editLocked || !hasResults || source !== 'local',
                run: () => batch(true),
              },
              {
                label: t('mod.disableAll'),
                icon: CircleOff,
                disabled: editLocked || !hasResults || source !== 'local',
                run: () => batch(false),
              },
              {
                label: t('mod.reset'),
                icon: ListRestart,
                danger: true,
                divider: true,
                disabled: editLocked || !hasItems || source !== 'local',
                run: reset,
              },
            ]}
          />
          <div className="install-split">
            <Button
              className="install-now"
              icon={Plus}
              title={t('mod.install') + ' · Ctrl I'}
              aria-keyshortcuts="Control+I"
              disabled={editLocked}
              onClick={openInstall}
            >
              {t('mod.install')}
            </Button>
            <Menu
              label={t('mod.installMore')}
              icon={ChevronDown}
              disabled={editLocked}
              items={[
                { label: t('lib.installFolder'), icon: PackagePlus, run: () => setup.chooseFolder() },
                {
                  label: t('mod.addFolder'),
                  group: t('mod.refHint'),
                  icon: FolderPlus,
                  divider: true,
                  run: () => add(false),
                },
                { label: t('mod.addDll'), icon: FilePlus, run: () => add(true) },
                { label: t('prof.import'), icon: Import, divider: true, run: setup.importProfile },
              ]}
            />
          </div>
        </div>
      </header>
      {!linked && (
        <div className="workspace-sources">
          <Segments<ModSource>
            value={source}
            onChange={switchSource}
            label={t('mod.source')}
            disabled={locked}
            tabs
            items={[
              { value: 'local', label: t('mod.local'), icon: HardDrive },
              { value: 'nexus', label: 'Nexus Mods', icon: CloudDownload },
              { value: 'community', label: t('lib.community'), icon: UsersRound },
            ]}
          />
          <Button
            className="source-queue"
            variant="ghost"
            small
            icon={Download}
            onClick={() => onNavigate('downloads')}
            disabled={locked}
          >
            {t('lib.downloads')}
            {downloads > 0 && <b className="nav-count">{downloads}</b>}
          </Button>
        </div>
      )}
    </>
  )
}
