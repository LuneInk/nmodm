import * as Drop from '@radix-ui/react-dropdown-menu'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, Copy, Plus, Layers3, ListMusic, Pencil, Play, Settings2 } from 'lucide-react'
import { Button, Busy, Modal, Notice, readableError } from './UI'
import type { ProfileCatalog } from '../../../shared/profiles'
import { readPresets, usePresets } from '../hooks/usePresets'
import type { PageProps } from '../hooks/useManager'
import type { RecordInfo } from '../utils/presetDraft'
import { itemName } from '../hooks/useInventory'
import { nativeDesktop } from '../platform'

type Props = PageProps & {
  catalog: ProfileCatalog
  onChange: (value: string) => void
  onCreate: (blank: boolean) => void
  disabled: boolean
  linked: boolean
  beforePreview: () => Promise<boolean | undefined>
  refresh: () => Promise<void>
}

function PresetPreview({ presetId, close, ...props }: Props & { presetId: string; close: () => void }) {
  const { t } = useTranslation('desk')
  const model = usePresets({ ...props, presetId })
  const { draft, workspace, legacy, locked, reading, act, target, error, list } = model
  const mismatch = workspace.workspace?.profileId && workspace.workspace.profileId !== props.catalog.activeId
  const record = list.find((row) => row.id === presetId)
  const entries = draft ? [...draft.state.packages, ...draft.state.natives].filter((row) => row.enabled) : []
  const invalid =
    !draft?.id ||
    !record ||
    record.available === false ||
    entries.some((row) => row.missing && !('optional' in row && row.optional))
  const disabled = !!(locked || !workspace.workspace || mismatch || invalid || props.linked)
  const run = async (method: 'launch' | 'apply') => {
    if (disabled) return
    if (await act(method)) {
      close()
      if (method === 'apply' || !nativeDesktop) await props.refresh()
    }
  }
  return (
    <Modal
      open
      title={t('presets') + ' · ' + (record?.name || t('loading'))}
      onClose={close}
      locked={locked && !reading}
      className="preset-preview"
      footer={
        <>
          <Button
            disabled={locked}
            icon={Pencil}
            onClick={() => {
              close()
              props.onNavigate('quicklaunch', { presetId })
            }}
          >
            {t('mod.editPreset')}
          </Button>
          {!legacy && (
            <Button disabled={disabled} icon={Check} onClick={() => void run('apply')}>
              {t('pre.apply')}
            </Button>
          )}
          <Button variant="primary" icon={Play} disabled={disabled} onClick={() => void run('launch')}>
            {t(legacy || nativeDesktop ? 'pre.once' : 'common:presets.launch')}
          </Button>
        </>
      }
    >
      {reading || workspace.loading ? (
        <Busy />
      ) : (
        <div className="ui-stack">
          <b>{t('pre.target', { target })}</b>
          {record?.description && <p className="ui-description">{record.description}</p>}
          <p className="ui-muted">{t(legacy || nativeDesktop ? 'pre.onceHint' : 'pre.applyHint')}</p>
          {error || workspace.error || mismatch || invalid || props.linked ? (
            <Notice tone="warn">
              {error ||
                workspace.error ||
                t(mismatch ? 'mod.planChanged' : props.linked ? 'mod.unlinkPackFirst' : 'mod.presetUnavailable')}
            </Notice>
          ) : null}
          <div className="preview-mods ui-scroll">
            {entries.map((item, index) => (
              <div key={index} className="ui-row">
                <small>{'source' in item ? 'Mod' : 'DLL'}</small>
                <span className="truncate">{itemName(item)}</span>
                {item.missing && <span>{t('missing')}</span>}
              </div>
            ))}
            {!entries.length && !invalid && <span className="ui-muted">{t('mod.noEnabled')}</span>}
          </div>
        </div>
      )}
    </Modal>
  )
}

export default function ProfilePicker(props: Props) {
  const { catalog, gameId, onChange, disabled, onNavigate, beforePreview } = props
  const { t } = useTranslation('desk')
  const [open, setOpen] = useState(false)
  const [presets, setPresets] = useState<RecordInfo[]>()
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<string>()
  useEffect(() => {
    if (!open) return
    let live = true
    setPresets(undefined)
    setError('')
    void readPresets(gameId)
      .then(({ rows, warnings }) => {
        if (live) {
          setPresets(rows)
          if (warnings.length) setError(t('presetReadIssues', { count: warnings.length }))
        }
      })
      .catch((e) => {
        if (live) setError(readableError(e))
      })
    return () => {
      live = false
    }
  }, [gameId, open, t])
  const active = catalog.profiles.find((row) => row.id === catalog.activeId)?.name || t('default')
  const show = async (id: string) => {
    if (await beforePreview()) setPreview(id)
  }
  return (
    <>
      <Drop.Root open={open} onOpenChange={setOpen}>
        <Drop.Trigger
          type="button"
          className="desk-profile-picker"
          disabled={disabled}
          aria-label={t('activeProfile') + ' · ' + active}
          title={active}
        >
          <Layers3 size={17} />
          <span className="truncate">{active}</span>
          <ChevronDown size={15} />
        </Drop.Trigger>
        <Drop.Portal>
          <Drop.Content className="ui-popup profile-popup" align="start" sideOffset={6} collisionPadding={12} loop>
            <div className="profile-choices ui-scroll">
              <Drop.Label className="tools-label">{t('profiles')}</Drop.Label>
              <Drop.RadioGroup
                value={catalog.activeId}
                onValueChange={(id) => {
                  if (id !== catalog.activeId) onChange(id)
                }}
              >
                {catalog.profiles.map((row) => (
                  <Drop.RadioItem className="ui-option" value={row.id} key={row.id} data-plan={row.id}>
                    <Layers3 size={15} />
                    <span className="truncate">{row.name || t('default')}</span>
                    <Drop.ItemIndicator className="ml-auto">
                      <Check size={15} />
                    </Drop.ItemIndicator>
                  </Drop.RadioItem>
                ))}
              </Drop.RadioGroup>
              {(gameId === 'nightreign' || !!presets?.length || !!error) && (
                <>
                  <Drop.Separator className="ui-divider" />
                  <Drop.Label className="tools-label">{t('presets')}</Drop.Label>
                  {error && <p className="ui-muted">{error}</p>}
                  {!presets && !error && <p className="ui-muted">{t('loading')}</p>}
                  {presets?.map((row) => (
                    <Drop.Item
                      key={row.id}
                      data-plan-preset={row.id}
                      className="ui-option"
                      onSelect={() => void show(row.id)}
                    >
                      <ListMusic size={15} />
                      <span className="truncate">{row.name}</span>
                      <small className="ml-auto">
                        {row.differentRoot || row.unreadable || row.available === false
                          ? '—'
                          : row.packages + ' + ' + row.natives}
                      </small>
                    </Drop.Item>
                  ))}
                  {presets?.length === 0 && (
                    <Drop.Item className="ui-option" onSelect={() => onNavigate('quicklaunch')}>
                      <ListMusic size={15} />
                      {t('mod.managePresets')}
                    </Drop.Item>
                  )}
                </>
              )}
            </div>
            <Drop.Separator className="ui-divider" />
            {nativeDesktop && (
              <>
                <Drop.Item className="ui-option plan-new" onSelect={() => props.onCreate(true)}>
                  <Plus size={16} />
                  {t('fork.blank')}
                </Drop.Item>
                <Drop.Item
                  className="ui-option plan-copy"
                  disabled={props.linked}
                  onSelect={() => props.onCreate(false)}
                >
                  <Copy size={16} />
                  {t('fork.start')}
                </Drop.Item>
              </>
            )}
            <Drop.Item className="ui-option plan-edit" onSelect={() => onNavigate('profiles')}>
              <Settings2 size={16} />
              {t('mod.managePlans')}
            </Drop.Item>
          </Drop.Content>
        </Drop.Portal>
      </Drop.Root>
      {preview && <PresetPreview {...props} presetId={preview} close={() => setPreview(undefined)} />}
    </>
  )
}
