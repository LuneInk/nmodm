import PlanTabs from '../components/navigation/PlanTabs'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowDown,
  ArrowUp,
  Boxes,
  Check,
  Copy,
  Eye,
  FilePlus2,
  FileWarning,
  ListMusic,
  Play,
  RefreshCw,
  Save,
  Settings2,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import {
  Badge,
  Busy,
  Button,
  EmptyState,
  Heading,
  IconButton,
  Menu,
  Modal,
  Notice,
  Segments,
  Select,
  Toggle,
  readableError,
} from '../components/UI'
import { Details } from '../components/ModInspector'
import NightSettings, { nativeOptions, nativeParams } from '../components/NightSettings'
import { itemKey, itemName, itemPath, type Item } from '../hooks/useInventory'
import type { PageProps } from '../hooks/useManager'
import { usePresets } from '../hooks/usePresets'
import { reorder, splitFlags, type Kind, type Draft } from '../utils/presetDraft'

type Tab = Kind | 'info'
type Overlay = 'preview' | 'params' | 'nighter' | null
const enabled = (items: Item[]) => items.filter((p) => p.enabled)
const isNative = () =>
  import.meta.env.MODE === 'tauri' || (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)

function NativePresetOptions({ value, change }: { value: string; change: (value: string) => void }) {
  const { t } = useTranslation('quick_launch_page')
  const selected = nativeParams(splitFlags(value))
  return (
    <div role="group" className="ui-stack" aria-label={t('preset_params')}>
      <span className="ui-muted">{t('preset_params')}</span>
      {nativeOptions.map(([flag, key]) => (
        <div key={flag} className="ui-row">
          <Toggle
            label={t(key)}
            checked={selected.includes(flag)}
            onChange={(checked) =>
              change(nativeParams(checked ? [...selected, flag] : selected.filter((other) => other !== flag)).join(' '))
            }
          />
          <span className="flex-1">{t(key)}</span>
          <code className="ui-muted">{flag}</code>
        </div>
      ))}
    </div>
  )
}
const icons = ['🎮', '🌙', '⚔️', '🛡️', '🔥', '⭐', '💎', '🚀', '🎯', '🏆']

function Metadata({
  draft,
  patch,
  legacy,
}: {
  draft: Draft
  patch: (update: Partial<Draft>) => void
  legacy: boolean
}) {
  const { t } = useTranslation('desk')
  return (
    <div className="ui-stack ui-section">
      {legacy && (
        <div className="ui-row">
          <label className="ui-field flex-1">
            <span>{t('pre.file')}</span>
            <input
              className="ui-input"
              value={draft.filename}
              placeholder={(draft.name || t('pre.name')) + '.me3'}
              maxLength={120}
              onChange={(e) => patch({ filename: e.target.value })}
            />
          </label>
          <div className="ui-field">
            <span>{t('pre.icon')}</span>
            <Select
              label={t('pre.icon')}
              value={draft.icon || icons[0]}
              items={[...new Set([draft.icon || icons[0], ...icons])].map((value) => ({ value, label: value }))}
              onChange={(icon) => patch({ icon })}
            />
          </div>
        </div>
      )}
      <label className="ui-field">
        <span>{t('common:editor.description')}</span>
        <textarea
          className="ui-input"
          rows={3}
          value={draft.description}
          maxLength={2000}
          onChange={(e) => patch({ description: e.target.value })}
        />
      </label>
      {legacy && (
        <>
          <div className="ui-row">
            <span className="flex-1">{t('pre.inherit')}</span>
            <Toggle
              label={t('pre.inherit')}
              checked={draft.arguments === undefined}
              onChange={(inherit) => patch({ arguments: inherit ? undefined : '' })}
            />
          </div>
          {draft.arguments !== undefined && isNative() && (
            <NativePresetOptions value={draft.arguments} change={(value) => patch({ arguments: value })} />
          )}
          {isNative() && (
            <p className="ui-muted">
              {t(draft.arguments === undefined ? 'pre.nativeDefaultsHint' : 'pre.nativeOverrideHint')}
            </p>
          )}
          {draft.arguments !== undefined && !isNative() && (
            <label className="ui-field">
              <span>{t('quick_launch_page:preset_params')}</span>
              <input
                value={draft.arguments}
                className="ui-input font-mono"
                spellCheck={false}
                placeholder={t('pre.noFlags')}
                onChange={(e) => patch({ arguments: e.target.value })}
              />
            </label>
          )}
        </>
      )}
      <p className="ui-muted">{t(legacy ? 'pre.onceHint' : 'pre.applyHint')}</p>
    </div>
  )
}
function Preview({ draft, legacy, onClose }: { draft: Draft; legacy: boolean; onClose: () => void }) {
  const { t } = useTranslation('desk')
  return (
    <Modal open title={t('pre.preview')} onClose={onClose} footer={<Button onClick={onClose}>{t('close')}</Button>}>
      <div className="ui-stack can-copy break-words">
        <strong>{draft.name || t('common:editor.new')}</strong>
        {draft.description && <p className="ui-muted">{draft.description}</p>}
        {legacy && (
          <p className="ui-muted">
            {draft.arguments === undefined
              ? t('pre.inherit')
              : (isNative() ? nativeParams(splitFlags(draft.arguments)).join(' ') : draft.arguments.trim()) ||
                t('pre.noFlags')}
          </p>
        )}
        {(['packages', 'natives'] as const).map((k) => (
          <div className="ui-field" key={k}>
            <span>
              {k === 'packages' ? 'Mod' : 'DLL'} · {enabled(draft.state[k]).length}
            </span>
            {enabled(draft.state[k]).map((row, i) => (
              <div className="ui-stack preset-detail" key={itemKey(row)}>
                <strong>
                  {i + 1}. {itemName(row)}
                </strong>
                <span className="ui-muted">{itemPath(row)}</span>
                {row.loadBefore?.length ? (
                  <p>
                    {t('mod.loadBefore')} · {row.loadBefore.map((d) => d.id).join(', ')}
                  </p>
                ) : null}
                {row.loadAfter?.length ? (
                  <p>
                    {t('mod.loadAfter')} · {row.loadAfter.map((d) => d.id).join(', ')}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        ))}
      </div>
    </Modal>
  )
}
export default function GamePresetsPage(props: PageProps) {
  const { t } = useTranslation('desk')
  const model = usePresets(props)
  const {
    legacy,
    list,
    selected,
    draft,
    reading,
    error,
    warnings,
    dirty,
    locked,
    workspace,
    target,
    choose,
    refresh,
    patch,
    reset,
    seed,
    save,
    act,
    launchCurrent,
  } = model
  const [tab, setTab] = useState<Tab>('packages')
  const [dialog, setDialog] = useState<Overlay>(null)
  const [detail, setDetail] = useState('')
  const record = list.find((p) => p.id === selected)
  const kind = tab === 'info' ? 'packages' : tab
  const rows: Item[] = draft?.state[kind] || []
  const entry = rows.find((row) => itemKey(row) === detail)
  const toggle = (index: number, value: object) => {
    if (draft)
      patch({
        state: { ...draft.state, [kind]: rows.map((item, i) => (index === i ? { ...item, ...value } : item)) },
      })
  }
  const move = (i: number, amount: number) => {
    if (draft) patch({ state: reorder(draft.state, kind, i, amount) })
  }
  const missing =
    draft &&
    (draft.state.packages.some((p) => p.enabled && p.missing) ||
      draft.state.natives.some((n) => n.enabled && n.missing && !n.optional))
  const canLaunch = !locked && !dirty && !!draft?.id && !missing && !!workspace.workspace && record?.available !== false
  const actions = [
    { label: t('pre.preview'), icon: Eye, run: () => setDialog('preview') },
    { label: t('pre.seed'), icon: Boxes, run: seed },
    { label: t('common:editor.saveAs'), icon: Copy, run: () => save(true), disabled: !draft?.name.trim() },
    {
      label: t('delete'),
      icon: Trash2,
      run: () => act('delete'),
      danger: true,
      divider: true,
      disabled: !draft?.id || dirty,
    },
  ]
  return (
    <div className="ui-fill presets-page">
      <Heading
        title={<span className="sr-only">{t('plans')}</span>}
        details={<PlanTabs value="quicklaunch" onNavigate={props.onNavigate} disabled={locked} />}
      >
        {!list.length && (
          <Button variant="ghost" icon={Boxes} disabled={locked} onClick={() => props.onNavigate('mods')}>
            {t('mods')}
          </Button>
        )}
        {legacy && (
          <>
            <Button icon={Play} disabled={locked || dirty || !workspace.workspace} onClick={launchCurrent}>
              {t('pre.current')}
            </Button>
            <Button
              icon={Settings2}
              disabled={locked}
              onClick={() => (isNative() ? props.onNavigate('game-setup') : setDialog('params'))}
            >
              {t('quick_launch_page:params_btn')}
            </Button>
            <Button icon={SlidersHorizontal} disabled={locked} onClick={() => setDialog('nighter')}>
              Nighter
            </Button>
          </>
        )}
        <IconButton label={t('refresh')} icon={RefreshCw} disabled={locked} onClick={() => void refresh()} />
        <Button icon={FilePlus2} disabled={locked} onClick={() => void choose(null)}>
          {t('common:editor.new')}
        </Button>
      </Heading>
      {!!warnings.length && (
        <div className="mb-3">
          <Notice tone="warn">
            <details>
              <summary className="cursor-pointer">{t('presetReadIssues', { count: warnings.length })}</summary>
              <div className="ui-scroll max-h-24 can-copy break-all">
                {warnings.map((issue, index) => (
                  <p key={index}>{readableError(issue)}</p>
                ))}
              </div>
            </details>
          </Notice>
        </div>
      )}
      <div className="split-records" data-count={list.length}>
        {!!list.length && (
          <aside className="ui-fill ui-panel" aria-label={t('common:editor.list')}>
            <h2 className="record-heading">
              {t('common:editor.list')}
              <span>{list.length}</span>
            </h2>
            <div className="ui-scroll records-list">
              {list.map((row) => (
                <button
                  className="record-row"
                  key={row.id}
                  aria-pressed={selected === row.id}
                  disabled={locked}
                  data-preset={row.id}
                  onClick={() => void choose(row.id)}
                  title={row.description || row.name}
                >
                  {row.differentRoot || row.unreadable || row.available === false ? (
                    <FileWarning size={16} className="text-yellow" />
                  ) : row.icon ? (
                    <span>{row.icon}</span>
                  ) : (
                    <ListMusic size={16} />
                  )}
                  <span className="min-w-0 flex-1">
                    <strong className="block truncate">{row.name}</strong>
                    <span className="ui-muted block truncate">
                      {row.unreadable
                        ? t('pre.broken')
                        : row.differentRoot
                          ? t('pre.otherRoot')
                          : row.packages + ' Mod · ' + row.natives + ' DLL'}
                    </span>
                  </span>
                </button>
              ))}
            </div>
            <button className="record-drop" disabled={locked} onClick={() => props.onNavigate('mods')}>
              <Boxes size={15} />
              {t('mods')}
            </button>
          </aside>
        )}
        <section className="ui-fill ui-panel">
          {reading ? (
            <Busy />
          ) : error ? (
            <EmptyState icon={FileWarning} title={t('failed')} detail={error}>
              <Button onClick={() => void refresh()}>{t('retry')}</Button>
            </EmptyState>
          ) : !draft ? (
            <EmptyState
              icon={FileWarning}
              title={t(record?.unreadable ? 'pre.broken' : 'pre.otherRoot')}
              detail={record?.modsRoot || record?.name}
            >
              {!record?.unreadable && <Button onClick={() => props.onNavigate('profiles')}>{t('profiles')}</Button>}
            </EmptyState>
          ) : (
            <>
              <div className="ui-panel-bar preset-heading">
                <input
                  id="preset-name"
                  className="ui-input flex-1"
                  disabled={locked}
                  value={draft.name}
                  aria-label={t('pre.name')}
                  placeholder={list.length ? t('pre.name') : t('pre.start')}
                  maxLength={80}
                  onChange={(e) => patch({ name: e.target.value })}
                />
                {dirty ? (
                  <Badge tone="warn">{t('dirty')}</Badge>
                ) : (
                  draft.id &&
                  !legacy && (
                    <Badge tone={draft.matchesActiveProfile ? 'success' : 'normal'}>
                      {t(draft.matchesActiveProfile ? 'pre.applied' : 'pre.other')}
                    </Badge>
                  )
                )}
                <Menu label={t('more')} items={actions} disabled={locked} />
              </div>
              <div className="ui-panel-bar preset-tabs">
                <Segments<Tab>
                  tabs
                  label={t('common:editor.title')}
                  value={tab}
                  onChange={setTab}
                  disabled={locked}
                  items={[
                    { value: 'packages', label: 'Mod · ' + enabled(draft.state.packages).length },
                    { value: 'natives', label: 'DLL · ' + enabled(draft.state.natives).length },
                    { value: 'info', label: t('pre.info') },
                  ]}
                />
                <Button small icon={Boxes} variant="ghost" disabled={locked} onClick={() => void seed()}>
                  {t('pre.seed')}
                </Button>
              </div>
              <div className="ui-scroll preset-body" key={kind + tab + (draft.id || '')}>
                {workspace.error && <Notice tone="warn">{workspace.error}</Notice>}
                {missing && <Notice tone="warn">{t('common:editor.missingHint')}</Notice>}
                {tab === 'info' ? (
                  <Metadata draft={draft} patch={patch} legacy={legacy} />
                ) : !rows.length ? (
                  <EmptyState title={t('common:editor.emptyInventory')} icon={Boxes}>
                    <Button onClick={() => props.onNavigate('mods', { source: 'local' })}>{t('mods')}</Button>
                  </EmptyState>
                ) : (
                  <>
                    <p className="ui-muted preset-explain">{t('common:editor.orderHint')}</p>
                    {rows.map((row, i) => (
                      <div key={itemKey(row)} className="preset-mod ui-row" data-item={itemName(row)}>
                        <Toggle
                          label={itemName(row)}
                          checked={row.enabled}
                          disabled={locked}
                          onChange={(enabled) => toggle(i, { enabled })}
                        />
                        <button
                          className="min-w-0 flex-1 text-left"
                          disabled={locked}
                          title={itemPath(row)}
                          onClick={() => setDetail(itemKey(row))}
                        >
                          <strong className="block truncate">{itemName(row)}</strong>
                          {itemName(row) !== itemPath(row) && (
                            <span className="ui-muted block truncate">{itemPath(row)}</span>
                          )}
                        </button>
                        {row.missing && <Badge tone="warn">{t('missing')}</Badge>}
                        <div className="ui-actions">
                          <IconButton
                            small
                            icon={ArrowUp}
                            label={t('prior') + ' · ' + itemName(row)}
                            disabled={locked || !i}
                            onClick={() => move(i, -1)}
                          />
                          <IconButton
                            small
                            icon={ArrowDown}
                            label={t('later') + ' · ' + itemName(row)}
                            disabled={locked || i === rows.length - 1}
                            onClick={() => move(i, 1)}
                          />
                          <IconButton
                            small
                            icon={SlidersHorizontal}
                            label={t('edit') + ' · ' + itemName(row)}
                            disabled={locked}
                            onClick={() => setDetail(itemKey(row))}
                          />
                        </div>
                      </div>
                    ))}
                  </>
                )}
              </div>
              <footer className="ui-footer">
                <span className="ui-muted truncate flex-1" title={legacy ? t('pre.onceHint') : target}>
                  {legacy ? t('pre.onceHint') : t('pre.target', { target })}
                </span>
                <div className="ui-actions">
                  {dirty && (
                    <Button disabled={locked} variant="ghost" onClick={reset}>
                      {t('common:editor.cancel')}
                    </Button>
                  )}
                  {draft.id && !dirty ? (
                    <>
                      {!legacy && (
                        <Button icon={Check} disabled={!canLaunch} onClick={() => void act('apply')}>
                          {t('pre.apply')}
                        </Button>
                      )}
                      <Button variant="primary" icon={Play} disabled={!canLaunch} onClick={() => void act('launch')}>
                        {t(legacy || isNative() ? 'pre.once' : 'common:presets.launch')}
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      icon={Save}
                      disabled={locked || !draft.name.trim()}
                      onClick={() => void save()}
                    >
                      {t('common:editor.save')}
                    </Button>
                  )}
                </div>
              </footer>
            </>
          )}
        </section>
      </div>
      {entry && (
        <Modal
          open
          title={t('pre.details')}
          onClose={() => setDetail('')}
          footer={
            <Button variant="primary" onClick={() => setDetail('')}>
              {t('ok')}
            </Button>
          }
        >
          <Details
            row={entry}
            modsPath={workspace.workspace?.modsPath}
            list={rows}
            change={(value) => toggle(rows.indexOf(entry), value)}
            move={(n) => move(rows.indexOf(entry), n)}
            filtered={false}
          />
        </Modal>
      )}
      {dialog === 'preview' && draft && <Preview draft={draft} legacy={legacy} onClose={() => setDialog(null)} />}
      {(dialog === 'nighter' || dialog === 'params') && (
        <NightSettings mode={dialog} onClose={() => setDialog(null)} onBusyChange={props.onBusyChange} />
      )}
    </div>
  )
}
