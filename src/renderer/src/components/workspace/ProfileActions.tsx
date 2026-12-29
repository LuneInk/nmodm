import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Box, Copy, Link2Off, PackageOpen, Puzzle } from 'lucide-react'
import type { EngineStatus } from '../../../../shared/engines'
import type { GameId } from '../../../../shared/games'
import type { Inventory } from '../../hooks/useInventory'
import { gameBase } from '../GameSwitcher'
import { suggestProfileName } from '../../utils/profileNames'
import { SearchBox } from '../library/Common'
import { Button, Busy, Modal, Notice, Toggle, readableError } from '../UI'

export function PackContentsView({
  engine,
  path,
  locked,
  checking,
  onUnlink,
}: {
  engine: EngineStatus | null
  path: string
  locked: boolean
  checking: boolean
  onUnlink: () => void
}) {
  const { t } = useTranslation('desk')
  const content = engine?.packPath === path ? engine.packContents : null
  const [query, setQuery] = useState('')
  const normalize = (value: string) => value.toLowerCase().replace(/\\/g, '/')
  const term = normalize(query.trim())
  // Keep the original load numbers even while filtering out earlier entries.
  const packages =
    content?.packages.flatMap((item, index) =>
      !term || [item.id, item.source, item.zipRoot].some((value) => value && normalize(value).includes(term))
        ? [{ item, index }]
        : [],
    ) ?? []
  const natives =
    content?.natives.flatMap((item, index) =>
      !term || normalize(item.path).includes(term) ? [{ item, index }] : [],
    ) ?? []
  const count = (shown: number, total: number) => (term ? shown + ' / ' + total : total)
  return (
    <section className="pack-view ui-panel ui-scroll" aria-label={t('packView.title')} aria-busy={checking}>
      <div className="pack-heading">
        <PackageOpen size={24} />
        <div>
          <h2 className="ui-panel-title">{t('packView.title')}</h2>
          <bdi className="ui-muted can-copy">{path}</bdi>
        </div>
        <Button icon={Link2Off} disabled={locked || checking} onClick={onUnlink}>
          {t('packView.unlink')}
        </Button>
      </div>
      <p className="ui-muted">{t('packView.locked')}</p>
      {engine?.error && <Notice tone="danger">{readableError(engine.error)}</Notice>}
      {!content?.packResolved ? (
        checking ? (
          <Busy />
        ) : (
          <Notice tone="warn">{t('packView.unknown')}</Notice>
        )
      ) : (
        <>
          <div className="pack-tools">
            <SearchBox query={query} onChange={setQuery} shortcut="Control+F" label={t('packView.search')} />
            <div className="pack-save can-copy">
              {t('packView.save')} · {content.savefile || t('packView.inherit')}
            </div>
          </div>
          {!packages.length && !natives.length && (
            <p role="status" className="ui-muted">
              {t(term ? 'packView.noMatch' : 'nav.packEmpty')}
            </p>
          )}
          <h3>
            <Box size={16} />
            Mod · {count(packages.length, content.packages.length)}
          </h3>
          {packages.map(({ item, index }) => (
            <div className="pack-item can-copy" key={index}>
              <span>{index + 1}</span>
              <div>
                <strong>{item.id}</strong>
                <p className="ui-muted">
                  {item.source}
                  {item.zipRoot && ' / ' + item.zipRoot}
                </p>
              </div>
            </div>
          ))}
          <h3>
            <Puzzle size={16} />
            DLL · {count(natives.length, content.natives.length)}
          </h3>
          {natives.map(({ item, index }) => (
            <div className="pack-item can-copy" key={index}>
              <span>{index + 1}</span>
              <div>{item.path}</div>
            </div>
          ))}
        </>
      )}
    </section>
  )
}

export function ForkDialog({
  gameId,
  rows,
  initial,
  locked,
  close,
  submit,
}: {
  gameId: GameId
  rows: Inventory
  initial: { save: boolean; patch: boolean; blank: boolean }
  locked: boolean
  close: () => void
  submit: (options: { name: string; separateSave: boolean; disableMemory: boolean }) => void
}) {
  const { t } = useTranslation('desk')
  const selected = rows.catalog.profiles.find((p) => p.active)
  const [name, setName] = useState(() => {
    if (initial.blank) return ''
    const base = t(initial.save || initial.patch ? 'fork.name' : 'prof.copied', {
      name: selected?.name || t('default'),
    })
    return suggestProfileName(base, rows.catalog.profiles)
  })
  const [separateSave, setSeparate] = useState(initial.save)
  const [disableMemory, setDisable] = useState(initial.patch)
  const duplicate = rows.catalog.profiles.some(
    (p) => p.name && p.name.trim().toLowerCase() === name.trim().toLowerCase(),
  )
  const disabled =
    locked || !name.trim() || duplicate || ((initial.save || initial.patch) && !separateSave && !disableMemory)
  return (
    <Modal
      open
      locked={locked}
      title={t(initial.blank ? 'fork.blank' : 'fork.title')}
      onClose={close}
      className="profile-fork"
      footer={
        <>
          <Button disabled={locked} onClick={close}>
            {t('fork.return')}
          </Button>
          <Button form="copy-active-profile" type="submit" icon={Copy} variant="primary" disabled={disabled}>
            {t(initial.blank ? 'fork.new' : 'fork.start')}
          </Button>
        </>
      }
    >
      <form
        id="copy-active-profile"
        className="ui-stack"
        onSubmit={(event) => {
          event.preventDefault()
          if (!disabled) submit({ name: name.trim(), separateSave, disableMemory })
        }}
      >
        <label className="ui-field">
          <span>{t('fork.profileName')}</span>
          <input
            className="ui-input"
            autoFocus
            maxLength={80}
            disabled={locked}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        {initial.blank && <p className="ui-muted">{t('fork.blankHint')}</p>}
        {duplicate && <Notice tone="warn">{t('fork.duplicate')}</Notice>}
        <div className="ui-option-line">
          {t('fork.separate')}
          <Toggle label={t('fork.separate')} checked={separateSave} onChange={setSeparate} disabled={locked} />
        </div>
        {separateSave && <p className="ui-muted">{t('fork.separateHint')}</p>}
        {!initial.blank && gameBase(gameId) === 'elden-ring' && (
          <>
            <div className="ui-option-line">
              {t('fork.patch')}
              <Toggle label={t('fork.patch')} checked={disableMemory} onChange={setDisable} disabled={locked} />
            </div>
            <p className="ui-muted">{t('fork.patchHint')}</p>
          </>
        )}
      </form>
    </Modal>
  )
}
