import { useState, useMemo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Box,
  Pencil,
  Copy,
  Puzzle,
  ArrowDown,
  ArrowUp,
  CheckCheck,
  Link2Off,
  ListTree,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import { Badge, Busy, Button, EmptyState, IconButton, Modal, Notice, Select, Toggle, useUI } from './UI'
import { useLeaveGuard } from '../hooks/useManager'
import { modLocation } from '../utils/modLocation'
import { involvesMod } from '../utils/modConflicts'
import { itemName, itemPath, type Item } from '../hooks/useInventory'
import { Pager, conflictMatches, usePages } from './ModFilters'
import type {
  ModConflictScanResult,
  ModConflictSummary,
  ModFileConflict,
  OverwrittenModInfo,
  NativeItem,
} from '../types'

type Update = (patch: Partial<NativeItem>) => void
type RuleProps = { row: Item; list: Item[]; change: Update }
function Rules(props: RuleProps) {
  const { t } = useTranslation('desk')
  const { row } = props
  const [expanded, setExpanded] = useState(() => !!row.loadAfter?.length || !!row.loadBefore?.length)
  return (
    <details className="inspector-options" open={expanded} onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary>
        <ListTree size={15} />
        {t('mod.rules')}
      </summary>
      {expanded && <RuleFields {...props} />}
    </details>
  )
}

// A closed Radix select still mounts its option collection. Create the controls
// only on demand and share a bounded, searchable set of candidates between them.
function RuleFields({ row, list, change }: RuleProps) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const [filter, setFilter] = useState('')
  const name = itemName(row).toLowerCase()
  const { active, available } = useMemo(() => {
    const others = list.filter((item) => itemName(item).toLowerCase() !== name)
    const blocked = new Set([...(row.loadBefore ?? []), ...(row.loadAfter ?? [])].map((d) => d.id.toLowerCase()))
    return {
      active: others.filter((item) => item.enabled),
      available: [...new Set(others.map(itemName))].filter((v) => !blocked.has(v.toLowerCase())),
    }
  }, [name, list, row.loadBefore, row.loadAfter])
  const needle = filter.trim().toLowerCase()
  const matches = usePages(needle ? available.filter((v) => v.toLowerCase().includes(needle)) : available, 50)
  const options = matches.items.map((value) => ({ value, label: value }))
  const preset = async (before: boolean) => {
    if (
      (row.loadBefore?.length || row.loadAfter?.length) &&
      !(await ui.ask({ title: t('mod.replace'), detail: t('mod.replaceInfo') }))
    )
      return
    const entries = active.map((item) => ({ id: itemName(item) }))
    change({ loadBefore: before ? entries : undefined, loadAfter: before ? undefined : entries })
  }
  return (
    <div className="ui-stack">
      <p className="ui-muted">{t('mod.ruleNote')}</p>
      {(available.length > 50 || filter) && (
        <div className="ui-field">
          <input
            className="ui-input rule-search"
            type="search"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value)
              matches.setIndex(0)
            }}
            placeholder={t('mod.filterRules')}
            aria-label={t('mod.filterRules')}
          />
          <Pager {...matches} />
        </div>
      )}
      {(['loadBefore', 'loadAfter'] as const).map((key) => {
        const current = row[key] || [],
          label = t('mod.' + key)
        return (
          <div className="ui-field" key={key}>
            <span>{label}</span>
            {current.map(({ id, optional }, i) => (
              <div key={id + i} className="ui-row mod-dependency">
                <span className="truncate flex-1" title={id}>
                  {id}
                </span>
                <span className="ui-muted">{t('mod.optional')}</span>
                <Toggle
                  checked={!!optional}
                  label={t('mod.optional') + ' · ' + id}
                  onChange={(value) =>
                    change({ [key]: current.map((d, n) => (n === i ? { ...d, optional: value } : d)) })
                  }
                />
                <IconButton
                  icon={X}
                  small
                  label={t('delete') + ' · ' + id}
                  onClick={() => change({ [key]: current.length > 1 ? current.filter((_, n) => i !== n) : undefined })}
                />
              </div>
            ))}
            <Select
              label={label}
              value=""
              placeholder={options.length ? t('mod.addRule') : t('mod.noRules')}
              disabled={!options.length}
              items={options}
              onChange={(id) => change({ [key]: [...current, { id }] })}
            />
          </div>
        )
      })}
      <div className="ui-actions">
        <Button small disabled={!active.length} icon={ArrowUp} onClick={() => void preset(true)}>
          {t('mod.first')}
        </Button>
        <Button small disabled={!active.length} icon={ArrowDown} onClick={() => void preset(false)}>
          {t('mod.last')}
        </Button>
      </div>
    </div>
  )
}
function NativeOptions({ row, change }: { row: NativeItem; change: Update }) {
  const { t } = useTranslation('desk')
  const [partial, setPartial] = useState(false)
  const mode = row.initializerDelayMs !== undefined ? 'delay' : row.initializer !== undefined ? 'function' : 'none'
  return (
    <>
      {(['loadEarly', 'optional'] as const).map((key) => {
        const label = t(key === 'loadEarly' ? 'mod.preload' : 'mod.optional')
        return (
          <div key={key} className="ui-option-line">
            {label}
            <Toggle label={label} checked={!!row[key]} onChange={(v) => change({ [key]: v })} />
          </div>
        )
      })}
      <div className="ui-field">
        <span>{t('mod.initializer')}</span>
        <Select
          label={t('mod.initializer')}
          value={mode}
          items={['none', 'function', 'delay'].map((value) => ({ value, label: t('mod.' + value) }))}
          onChange={(kind) => {
            setPartial(false)
            change({
              initializer: kind === 'function' ? 'Initialize' : undefined,
              initializerDelayMs: kind === 'delay' ? 0 : undefined,
            })
          }}
        />
        {mode === 'delay' && (
          <input
            className="ui-input"
            type="number"
            min="0"
            max="2147483647"
            step="1"
            aria-label={t('mod.delay')}
            value={partial ? '' : row.initializerDelayMs}
            onBlur={() => setPartial(false)}
            onChange={(e) => {
              setPartial(!e.target.value)
              if (e.target.value)
                change({
                  initializerDelayMs: Math.min(2147483647, Math.max(0, Math.trunc(Number(e.target.value)))),
                })
            }}
          />
        )}
        {mode === 'function' && (
          <input
            className="ui-input"
            aria-label={t('mod.function')}
            value={row.initializer}
            maxLength={240}
            onChange={(e) => change({ initializer: e.target.value })}
          />
        )}
      </div>
      <label className="ui-field">
        <span>{t('mod.finalizer')}</span>
        <input
          className="ui-input"
          value={row.finalizer || ''}
          maxLength={240}
          placeholder={t('mod.none')}
          onChange={(e) => change({ finalizer: e.target.value || undefined })}
        />
      </label>
    </>
  )
}
export function Details({
  row,
  alias,
  rename,
  modsPath,
  change,
  list,
  remove,
  move,
  filtered,
  summary,
  coop,
  nighter,
  installation,
  disabled,
}: {
  row: Item
  modsPath?: string
  alias?: string
  rename?: () => void
  change: Update
  list: Item[]
  remove?: () => void
  move: (d: number) => void
  filtered: boolean
  summary?: ModConflictSummary
  coop?: () => void
  nighter?: () => void
  installation?: ReactNode
  disabled?: boolean
}) {
  const { t } = useTranslation('desk')
  const index = list.indexOf(row)
  const Icon = 'source' in row ? Box : Puzzle
  const ui = useUI()
  const location = modLocation(modsPath || '', itemPath(row), !!row.isExternal)
  return (
    <fieldset disabled={disabled} className="ui-stack mod-inspector can-copy">
      <div className="inspector-heading">
        <Icon className="inspector-symbol" size={30} />
        <h3 className="truncate" title={itemName(row)}>
          {alias || itemName(row)}
        </h3>
        <div className="ui-actions">
          {rename && <IconButton icon={Pencil} small label={t('mod.alias')} onClick={rename} />}
          <IconButton
            small
            variant="subtle"
            disabled={filtered || index <= 0}
            icon={ArrowUp}
            label={t('prior')}
            onClick={() => move(-1)}
          />
          <IconButton
            small
            variant="subtle"
            disabled={filtered || index >= list.length - 1}
            icon={ArrowDown}
            label={t('later')}
            onClick={() => move(1)}
          />
          {summary && <Badge>{t('mod.priorityRank', { index: summary.priorityRank + 1 })}</Badge>}
          {row.missing && <Badge tone="danger">{t('missing')}</Badge>}
        </div>
      </div>
      {alias && (
        <p className="ui-muted can-copy">
          {t('mod.realId')} · {itemName(row)}
        </p>
      )}
      <div className="ui-field inspector-location">
        <span>{t('mod.location')}</span>
        <div className="ui-row">
          <div className="ui-input" dir="rtl" tabIndex={0} title={location} aria-label={t('mod.location')}>
            <bdi dir="ltr">{location}</bdi>
          </div>
          <IconButton
            label={t('copy') + ' · ' + t('mod.location')}
            icon={Copy}
            onClick={() =>
              void navigator.clipboard
                .writeText(location)
                .then(() => ui.toast(t('copiedPath')))
                .catch(ui.fail)
            }
          />
        </div>
      </div>
      {installation}
      {coop && (
        <Button icon={SlidersHorizontal} onClick={coop}>
          {t('mod.coop')}
        </Button>
      )}
      {nighter && (
        <Button icon={SlidersHorizontal} onClick={nighter}>
          {t('mod.nighter')}
        </Button>
      )}
      <label className="ui-field">
        <span>{t('mod.note')}</span>
        <textarea
          rows={3}
          className="ui-input"
          value={row.comment || ''}
          maxLength={1000}
          onChange={(e) => change({ comment: e.target.value })}
        />
      </label>
      {'path' in row && <NativeOptions row={row} change={change} />}
      <Rules row={row} change={change} list={list} />
      {remove && (
        <Button className="inspector-unlink" variant="ghost" icon={Link2Off} onClick={remove}>
          {t(row.isExternal ? 'mod.unlink' : 'mod.detach')}
        </Button>
      )}
    </fieldset>
  )
}

export function Conflicts({
  scan,
  error,
  waiting,
  scoped,
  clearScope,
  prioritize,
  locked,
}: {
  prioritize?: (file: ModFileConflict, provider: OverwrittenModInfo) => void
  locked?: boolean
  scan: ModConflictScanResult | null
  error: string
  waiting: boolean
  scoped?: ModConflictSummary
  clearScope: () => void
}) {
  const { t } = useTranslation('desk')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const files = usePages(
    (scan?.conflicts || []).filter(
      (file) => involvesMod(file, scoped?.modPath) && conflictMatches(file, query, category),
    ),
    40,
  )
  if (waiting) return <Busy />
  if (error) return <Notice tone="danger">{error}</Notice>
  if (!scan?.totalConflicts) return <EmptyState title={t('mod.noConflicts')} icon={CheckCheck} />
  return (
    <div className="ui-stack mod-inspector">
      <p className="ui-muted">{t('mod.orderHint')}</p>
      {scoped && (
        <button
          type="button"
          className="conflict-scope"
          onClick={clearScope}
          aria-label={t('mod.clearScope', { name: scoped.modName })}
          title={t('mod.clearScope', { name: scoped.modName })}
        >
          <span>{scoped.modName}</span>
          <small>{files.count}</small>
          <X size={14} aria-hidden />
        </button>
      )}
      <input
        className="ui-input"
        type="search"
        placeholder={t('search')}
        aria-label={t('search')}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          files.setIndex(0)
        }}
      />
      <Select
        label={t('mod.allFiles')}
        items={[
          { label: t('mod.allFiles'), value: '' },
          ...Object.keys(scan.conflictsByCategory).map((value) => ({
            value,
            label: value + ' · ' + scan.conflictsByCategory[value].length,
          })),
        ]}
        value={category}
        onChange={(v) => {
          setCategory(v)
          files.setIndex(0)
        }}
      />
      <Pager {...files} />
      {files.items.map((file) => (
        <div key={file.relativePath} className="mod-conflict can-copy">
          <strong>{file.relativePath}</strong>
          <p>
            <Badge tone="success">{t('mod.winner')}</Badge> {file.winningModName}
          </p>
          {file.overwrittenMods.map((mod) => (
            <div key={mod.modPath} className="ui-row conflict-action">
              <Badge tone="warn">{t('mod.loser')}</Badge>
              <span className="truncate" title={mod.modPath}>
                {mod.modName}
              </span>
              {prioritize && (
                <Button
                  small
                  disabled={locked}
                  className="ml-auto"
                  aria-label={t('mod.prioritize') + ' · ' + mod.modName}
                  onClick={() => prioritize(file, mod)}
                >
                  {t('mod.prioritize')}
                </Button>
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}
type Scaling = { healthScaling: number; damageScaling: number; postureScaling: number }
export function ScalingModal({
  values,
  save,
  cancel,
  busy,
}: {
  values: Scaling
  save: (v: Scaling) => void
  cancel: () => void
  busy: boolean
}) {
  const { t } = useTranslation('desk')
  const [draft, setDraft] = useState(values)
  const fields = ['healthScaling', 'damageScaling', 'postureScaling'] as const
  const dirty = fields.some((key) => values[key] !== draft[key])
  const canLeave = useLeaveGuard(dirty)
  const close = async () => {
    if (!busy && (await canLeave())) cancel()
  }
  return (
    <Modal
      open
      title={t('mod.coop')}
      description={t('mod.coopHint')}
      onClose={close}
      locked={busy}
      footer={
        <>
          <Button disabled={busy} onClick={close}>
            {t('cancel')}
          </Button>
          <Button variant="primary" type="submit" form="scaling" disabled={!dirty} loading={busy}>
            {t('save')}
          </Button>
        </>
      }
    >
      <form
        id="scaling"
        className="ui-stack"
        onSubmit={(event) => {
          event.preventDefault()
          save(draft)
        }}
      >
        {fields.map((key) => (
          <label key={key} className="ui-field">
            <span>{t('mod.' + key)}</span>
            <input
              className="ui-input"
              type="number"
              disabled={busy}
              required
              min={1}
              max={1000}
              step={1}
              value={Number.isNaN(draft[key]) ? '' : draft[key]}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.valueAsNumber })}
            />
          </label>
        ))}
      </form>
    </Modal>
  )
}
