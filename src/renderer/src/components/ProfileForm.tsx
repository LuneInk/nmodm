import { useTranslation } from 'react-i18next'
import { Plus, X } from 'lucide-react'
import type { ProfileEditor, ProfileOptions } from '../../../shared/profiles'
import { GAME_DEFINITIONS } from '../../../shared/games'
import { Button, IconButton, Notice, Select, Toggle } from './UI'
import { gameName } from './GameSwitcher'

export function profileForm({ options, content }: ProfileEditor) {
  return {
    raw: content,
    savefile: options.savefile || '',
    mem_patch: options.mem_patch,
    start_online: options.start_online,
    heap: options.mem_patch_heap_size?.toString() || '',
    debug: options.debug_properties ? JSON.stringify(options.debug_properties, null, 2) : '',
    supports: options.supports || [],
  }
}
export type Form = ReturnType<typeof profileForm>

export function profilePatch(form: Form, initial: Form) {
  const result: Record<string, unknown> = {}
  if (form.savefile !== initial.savefile) result.savefile = form.savefile.trim()
  if (form.mem_patch !== initial.mem_patch) result.mem_patch = form.mem_patch ?? null
  if (form.start_online !== initial.start_online) result.start_online = form.start_online
  if (form.heap !== initial.heap) result.mem_patch_heap_size = form.heap.trim() ? Number(form.heap) : null
  if (form.debug !== initial.debug) result.debug_properties = form.debug.trim() ? JSON.parse(form.debug) : null
  if (form.supports !== initial.supports) result.supports = form.supports
  return result
}
export function ProfileForm({
  form,
  change,
  readOnly,
  effective,
  pending,
}: {
  form: Form
  change: (p: Partial<Form>) => void
  readOnly: boolean
  effective?: boolean
  pending?: boolean
}) {
  const { t } = useTranslation('desk')
  const available = GAME_DEFINITIONS.map((def) => ({ value: def.profileGame, label: gameName(def.id) }))
  const setGame = (index: number, patch: Partial<NonNullable<ProfileOptions['supports']>[number]>) => {
    const supports = form.supports.map((entry, i) => {
      if (i !== index) return entry
      const item = { ...entry, ...patch }
      if (!item.since) delete item.since
      return item
    })
    change({ supports })
  }
  const next = available.find((item) => !form.supports.some((entry) => entry.game === item.value))
  return (
    <div className="ui-stack">
      <div className="form-pair">
        <label className="ui-field">
          <span>{t('prof.savefile')}</span>
          <input
            disabled={readOnly}
            className="ui-input"
            value={form.savefile}
            onChange={(e) => change({ savefile: e.target.value })}
            placeholder={t('prof.inherit')}
            maxLength={128}
          />
        </label>
        <label className="ui-field">
          <span>{t('prof.heap')}</span>
          <input
            disabled={readOnly}
            type="number"
            min="0"
            step="1"
            className="ui-input"
            value={form.heap}
            onChange={(e) => change({ heap: e.target.value })}
            placeholder={t('prof.inherit')}
          />
        </label>
      </div>
      <div className="form-pair">
        <div className="ui-option-line">
          <div>
            <span>{t('prof.memory')}</span>
            <p className="ui-muted" data-patch-effective={pending ? 'pending' : String(effective ?? 'unknown')}>
              {pending
                ? t('fork.pending')
                : effective !== undefined
                  ? t('fork.actual', { state: t(effective ? 'fork.on' : 'fork.off') })
                  : form.mem_patch === undefined
                    ? t('fork.unchecked')
                    : ''}
            </p>
          </div>
          <Select<'inherit' | 'on' | 'off'>
            label={t('prof.memory')}
            disabled={readOnly}
            value={form.mem_patch === undefined ? 'inherit' : form.mem_patch ? 'on' : 'off'}
            items={(['inherit', 'on', 'off'] as const).map((value) => ({ value, label: t('fork.' + value) }))}
            onChange={(value) => change({ mem_patch: value === 'inherit' ? undefined : value === 'on' })}
          />
        </div>
        <div className="ui-option-line">
          {t('prof.online')}
          <Toggle
            label={t('prof.online')}
            disabled={readOnly}
            checked={!!form.start_online}
            onChange={(start_online) => change({ start_online })}
          />
        </div>
      </div>
      {form.start_online && <Notice tone="warn">{t('prof.onlineHint')}</Notice>}
      <details className="inspector-options">
        <summary>{t('prof.advanced')}</summary>
        <div className="ui-stack">
          <div className="ui-field">
            <span>{t('prof.supports')}</span>
            {form.supports.map((entry, index) => {
              const options = available.filter(
                (item) => item.value === entry.game || !form.supports.some((row) => row.game === item.value),
              )
              const items = options.some((item) => item.value === entry.game)
                ? options
                : [{ value: entry.game, label: entry.game }, ...options]
              return (
                <div className="ui-row support-game" key={index}>
                  <Select
                    disabled={readOnly}
                    value={entry.game}
                    label={t('prof.supports')}
                    items={items}
                    onChange={(game) => setGame(index, { game })}
                  />
                  <input
                    className="ui-input"
                    disabled={readOnly}
                    value={String(entry.since || '')}
                    aria-label={t('prof.since')}
                    placeholder={t('prof.since')}
                    maxLength={80}
                    onChange={(e) => setGame(index, { since: e.target.value })}
                  />
                  <IconButton
                    label={t('delete') + ' · ' + entry.game}
                    icon={X}
                    disabled={readOnly}
                    onClick={() => change({ supports: form.supports.filter((_, i) => index !== i) })}
                  />
                </div>
              )
            })}
            {next && !readOnly && (
              <div>
                <Button
                  small
                  icon={Plus}
                  onClick={() => change({ supports: [...form.supports, { game: next.value }] })}
                >
                  {t('prof.add')}
                </Button>
              </div>
            )}
          </div>
          <label className="ui-field">
            <span>{t('prof.debug')}</span>
            <textarea
              className="ui-input code-view"
              readOnly={readOnly}
              spellCheck={false}
              rows={5}
              value={form.debug}
              placeholder="{}"
              onChange={(e) => change({ debug: e.target.value })}
            />
          </label>
        </div>
      </details>
    </div>
  )
}
