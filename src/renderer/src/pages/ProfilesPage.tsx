import PlanTabs from '../components/navigation/PlanTabs'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowDownToLine,
  Boxes,
  Check,
  Columns2,
  Copy,
  FileInput,
  FolderOpen,
  Gamepad2,
  Layers3,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
} from 'lucide-react'
import type { ProfileCatalog, ProfileEditor, ProfileSummary } from '../../../shared/profiles'
import { copyGroupSelections, presentationScope } from '../utils/modPresentation'
import { suggestProfileName } from '../utils/profileNames'
import type { ManagerPreferences } from '../../../shared/managerSettings'
import { invoke, manager, useJob, useLeaveGuard, useOperation, type PageProps } from '../hooks/useManager'
import {
  Badge,
  Busy,
  Button,
  EmptyState,
  Heading,
  IconButton,
  Menu,
  Modal,
  Segments,
  readableError,
  useUI,
} from '../components/UI'
import { ProfileForm, profileForm, profilePatch, type Form } from '../components/ProfileForm'
import { CompareProfiles, ExportProfile, Requirements, SteamShortcut } from '../components/ProfileTools'
import { nativeDesktop } from '../platform'

type Tab = 'options' | 'raw' | 'required'
type Dialog = 'compare' | 'shortcut' | 'export' | 'preview' | null

export default function ProfilesPage({ gameId, onNavigate, onBusyChange, profileLink, dropFiles }: PageProps) {
  const { t } = useTranslation('desk')
  const ui = useUI(),
    job = useJob()
  const { busy, run } = useOperation(onBusyChange)
  const [tab, setTab] = useState<Tab>(profileLink?.tab ?? 'options')
  const [dialog, setDialog] = useState<Dialog>(null)
  const [catalog, setCatalog] = useState<ProfileCatalog | null>(null)
  const [selected, setSelected] = useState('')
  const [profile, setProfile] = useState<ProfileEditor | null>(null)
  const [draft, setDraft] = useState<Form | null>(null)
  const [preview, setPreview] = useState('')
  const [format, setFormat] = useState<'v1' | 'v2'>('v1')
  const [reading, setReading] = useState(true)
  const [error, setError] = useState('')
  const [drag, setDrag] = useState(false)
  const initial = useRef<Form | null>(null)
  const generation = useRef(0)
  const call = <T,>(action: string, ...args: unknown[]) => invoke<T>(gameId, 'game:profiles-' + action, ...args)
  const display = (item: ProfileSummary) => item.name || t('default')
  const reset = (editor: ProfileEditor | null) => {
    initial.current = editor ? profileForm(editor) : null
    setProfile(editor)
    setDraft(initial.current)
    setPreview('')
    setError('')
  }
  const load = async (id?: string, keepTab = false) => {
    const current = ++generation.current
    setReading(true)
    reset(null)
    if (!keepTab) setTab('options')
    try {
      const list = await call<ProfileCatalog>('list')
      if (current !== generation.current) return
      const next = id && list.profiles.some((p) => p.id === id) ? id : list.activeId
      if (id && id !== next) setTab('options')
      setSelected(next)
      setCatalog(list)
      const detail = await manager<ProfileEditor>(gameId, 'profile', next)
      if (current === generation.current) reset(detail)
    } catch (e) {
      if (current === generation.current) setError(readableError(e))
    } finally {
      if (current === generation.current) setReading(false)
    }
  }
  useEffect(() => {
    void load(profileLink?.profileId, !!profileLink)
    void manager<ManagerPreferences>(gameId, 'settings')
      .then((result) => setFormat(result.manager.format))
      .catch(() => {})
    return () => {
      generation.current++
    }
  }, [gameId])
  const dirty =
    !!draft &&
    !!initial.current &&
    Object.keys(draft).some((name) => draft[name as keyof Form] !== initial.current![name as keyof Form])
  useLeaveGuard(dirty)
  const locked = busy || reading
  const row = catalog?.profiles.find((p) => p.id === selected)
  const fixed = selected === 'default' || !!profile?.packPath
  const copyLabel = t(profile?.packPath ? 'packView.copyOriginal' : 'prof.copy')
  const [effective, setEffective] = useState<boolean>()
  useEffect(() => {
    let live = true
    setEffective(undefined)
    if (nativeDesktop && profile?.active && !profile.packPath) {
      void invoke<{ effectiveMemPatch?: boolean }>(gameId, 'game:diagnostics', profile.id, 'preflight')
        .then((report) => {
          if (live) setEffective(report.effectiveMemPatch)
        })
        .catch(() => {
          /* unavailable is not the same as off */
        })
    }
    return () => {
      live = false
    }
  }, [gameId, profile])
  const safe = async (action: () => void | Promise<unknown>) => {
    if (locked) return
    if (dirty && !(await ui.ask({ title: t('leave'), detail: t('dirty'), danger: true, confirm: t('discard') }))) return
    if (dirty) reset(profile)
    await action()
  }
  const select = (id: string) => {
    if (id !== selected) void safe(() => load(id))
  }
  const reload = () => void safe(() => load(selected, true))
  const switchTab = (next: Tab) => {
    if (next !== tab) void safe(() => setTab(next))
  }
  const name = async (kind: 'new' | 'copy' | 'rename') => {
    const label = kind === 'copy' ? copyLabel : t('prof.' + kind)
    const current = row ? display(row) : ''
    const value = await ui.prompt({
      title: label,
      field: t('prof.name'),
      limit: 80,
      initial:
        kind === 'new'
          ? ''
          : kind === 'copy'
            ? suggestProfileName(t('prof.copied', { name: current }), catalog?.profiles ?? [])
            : current,
      confirm: label,
    })
    if (!value?.trim()) return
    await run(async () => {
      if (kind === 'rename') {
        await call('rename', selected, value)
        await load(selected, true)
      } else {
        const added = await (kind === 'copy'
          ? call<ProfileSummary>('copy', selected, value)
          : call<ProfileSummary>('create', value))
        const source = profile?.modsPath || profile?.defaultMods
        const target = added.modsPath || profile?.defaultMods
        const persisted =
          kind !== 'copy' ||
          !source ||
          !target ||
          presentationScope(gameId, source) !== presentationScope(gameId, target) ||
          copyGroupSelections(presentationScope(gameId, source), selected, added.id)
        await load(added.id)
        if (!persisted) return ui.toast(t('mod.localOnly'), 'warn')
      }
      ui.toast(t('saved'))
    })
  }
  const remove = async () => {
    if (
      !row ||
      row.active ||
      fixed ||
      !(await ui.ask({
        title: t('prof.delete') + ' · ' + display(row),
        detail: t(nativeDesktop && !profile ? 'prof.removeUnreadable' : 'prof.deleteInfo'),
        danger: true,
        confirm: t('delete'),
      }))
    )
      return
    void run(async () => {
      if (nativeDesktop) await call('delete', selected, profile?.version ?? null)
      else await call('delete', selected)
      await load()
    })
  }
  const activate = () =>
    run(async () => {
      await call('activate', selected)
      await load(selected, true)
      ui.toast(t('saved'))
    })
  const submit = (commit: boolean) =>
    run(async () => {
      if (!profile || !draft || !initial.current || fixed) return
      const patch = tab === 'raw' ? draft.raw : profilePatch(draft, initial.current)
      const result = await manager<ProfileEditor>(
        gameId,
        commit ? 'profile-save' : 'profile-preview',
        selected,
        profile.version,
        patch,
      )
      if (commit) {
        reset(result)
        setDialog(null)
        ui.toast(t('prof.saved'))
      } else {
        setPreview(result.content)
        setDialog('preview')
      }
    })
  const changeFolder = (resetFolder: boolean) =>
    run(async () => {
      const next = await manager<ProfileEditor | null>(
        gameId,
        resetFolder ? 'profile-reset' : 'profile-folder',
        selected,
        profile?.version,
      )
      if (!next) return
      reset(next)
      ui.toast(t('saved'))
    })
  const importProfile = (path?: string) =>
    void safe(() =>
      run(async () => {
        const added = await job<ProfileSummary>(gameId, 'profile-import', path)
        if (added) {
          await load(added.id)
          ui.toast(t('saved'))
        }
      }),
    )
  const exportProfile = (version: 'v1' | 'v2', bundle: boolean) =>
    run(async () => {
      const result = bundle
        ? await job(gameId, 'profile-pack', selected, version)
        : await call('export', selected, version)
      if (result) {
        setDialog(null)
        ui.toast(t('prof.exported'))
      }
    })
  const shortcut = (ids?: string[]) =>
    run(async () => {
      const result = await job<'created' | 'duplicate'>(gameId, 'shortcut', selected, ids)
      if (result) {
        setDialog(null)
        ui.toast(t('prof.' + result), result === 'duplicate' ? 'info' : 'success')
      }
    })
  const bind = (data: unknown) =>
    run(async () => {
      await manager(gameId, 'bind', selected, data)
      await load(selected, true)
      ui.toast(t('prof.linked'))
    })
  const close = () => setDialog(null)
  const handledDrop = useRef<string[]>()
  useEffect(() => {
    if (!dropFiles || handledDrop.current === dropFiles || locked) return
    handledDrop.current = dropFiles
    if (dropFiles.length !== 1) return void ui.toast(t('prof.dropOnly'), 'warn')
    importProfile(dropFiles[0])
  })
  const isFile = (types: readonly string[]) => types.includes('Files')
  return (
    <div
      className="ui-fill profiles-page"
      data-drag={drag}
      onDragOver={(e) => {
        if (isFile(e.dataTransfer.types)) {
          e.preventDefault()
          if (!locked) setDrag(true)
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false)
      }}
      onDrop={(e) => {
        if (!isFile(e.dataTransfer.types)) return
        e.preventDefault()
        setDrag(false)
        const files = e.dataTransfer.files
        if (locked) return
        const file = files[0] && window.electronAPI.pathForDrop(files[0])
        if (files.length !== 1 || !file) return ui.toast(t('prof.dropOnly'), 'warn')
        importProfile(file)
      }}
    >
      <Heading
        title={<span className="sr-only">{t('plans')}</span>}
        details={<PlanTabs value="profiles" onNavigate={onNavigate} disabled={locked} />}
      >
        <IconButton label={t('refresh')} icon={RefreshCw} disabled={locked} loading={reading} onClick={reload} />
        <Button icon={FileInput} disabled={locked} onClick={() => importProfile()}>
          {t('prof.import')}
        </Button>
        <Button
          icon={Plus}
          variant={dirty ? 'subtle' : 'primary'}
          disabled={locked}
          onClick={() => void safe(() => name('new'))}
        >
          {t('prof.new')}
        </Button>
      </Heading>
      <div className="split-records" data-count={catalog?.profiles.length}>
        {(catalog?.profiles.length ?? 0) > 1 && (
          <section className="ui-panel ui-fill">
            <h2 className="record-heading">
              {t('prof.list')}
              <span>{catalog?.profiles.length}</span>
            </h2>
            <div className="ui-scroll records-list">
              {catalog?.profiles.map((p) => (
                <button
                  type="button"
                  className="record-row"
                  key={p.id}
                  data-profile={p.id}
                  aria-pressed={p.id === selected}
                  disabled={busy}
                  onClick={() => select(p.id)}
                  title={display(p)}
                >
                  <Layers3 size={16} />
                  <span className="truncate flex-1">{display(p)}</span>
                  {p.active && <Badge tone="success">{t('current')}</Badge>}
                </button>
              ))}
            </div>
            <button className="record-drop" disabled={locked} onClick={() => importProfile()}>
              <ArrowDownToLine size={16} />
              {t('prof.drop')}
            </button>
          </section>
        )}
        <section className="ui-fill ui-panel">
          {row && (
            <div className="ui-panel-bar profile-title">
              <h2 className="ui-panel-title flex-1">
                <span className="truncate" title={display(row)}>
                  {display(row)}
                </span>
                {row.active && catalog?.profiles.length === 1 && <Badge tone="success">{t('current')}</Badge>}
                {dirty && <Badge tone="warn">{t('dirty')}</Badge>}
              </h2>
              {row.active ? (
                <Button small icon={Boxes} disabled={locked} onClick={() => onNavigate('mods')}>
                  {t(profile?.packPath ? 'viewPack' : 'mods')}
                </Button>
              ) : (
                <Button small icon={Check} disabled={locked || dirty || !profile} onClick={activate}>
                  {t('prof.activate')}
                </Button>
              )}
              <Menu
                label={t('more')}
                disabled={locked}
                items={[
                  ...(!fixed || tab === 'required'
                    ? [{ label: copyLabel, icon: Copy, run: () => name('copy'), disabled: dirty || !profile }]
                    : []),
                  { label: t('prof.rename'), icon: Pencil, run: () => name('rename'), disabled: fixed || dirty },
                  {
                    label: t('prof.compare'),
                    icon: Columns2,
                    run: () => setDialog('compare'),
                    disabled: dirty || !profile || !catalog || catalog.profiles.length < 2,
                  },
                  {
                    label: t('prof.export'),
                    icon: ArrowDownToLine,
                    run: () => setDialog('export'),
                    disabled: dirty || !profile,
                    divider: true,
                  },
                  {
                    label: t(nativeDesktop ? 'makeShortcut' : 'prof.shortcut'),
                    icon: Gamepad2,
                    run: () => setDialog('shortcut'),
                    disabled: dirty || !profile,
                  },
                  {
                    label: t('prof.delete'),
                    icon: Trash2,
                    run: remove,
                    disabled: fixed || row.active || dirty,
                    divider: true,
                    danger: true,
                  },
                ]}
              />
            </div>
          )}
          {reading ? (
            <Busy />
          ) : !profile || !draft ? (
            <EmptyState title={t('failed')} detail={error}>
              <Button onClick={reload}>{t('retry')}</Button>
            </EmptyState>
          ) : (
            <>
              <div className="profile-tabs">
                <Segments
                  tabs
                  label={t('prof.tab')}
                  value={tab}
                  disabled={locked}
                  onChange={switchTab}
                  items={(['options', 'raw', 'required'] as const).map((value) => ({
                    label: t('prof.' + value),
                    value,
                  }))}
                />
              </div>
              {tab === 'raw' ? (
                <div className="profile-source ui-fill">
                  <p className="ui-muted can-copy">{profile.path}</p>
                  <textarea
                    spellCheck={false}
                    aria-label={t('prof.raw')}
                    className="ui-input code-view"
                    value={draft.raw}
                    readOnly={fixed || busy}
                    onChange={(e) => setDraft({ ...draft, raw: e.target.value })}
                  />
                </div>
              ) : (
                <div className="ui-section ui-scroll" key={tab}>
                  {tab === 'options' ? (
                    <div className="ui-stack">
                      <div className="ui-field">
                        <span>{t('prof.modPath')}</span>
                        <div className="ui-row">
                          <input
                            className="ui-input"
                            aria-label={t('prof.modPath')}
                            readOnly
                            value={profile.modsPath || profile.defaultMods}
                            title={profile.modsPath || profile.defaultMods}
                          />
                          {!fixed && (
                            <>
                              <IconButton
                                icon={FolderOpen}
                                label={t('prof.chooseFolder')}
                                disabled={locked || dirty}
                                onClick={() => void changeFolder(false)}
                              />
                              <IconButton
                                icon={RotateCcw}
                                label={t('reset')}
                                disabled={locked || dirty || !profile.modsPath}
                                onClick={() => void changeFolder(true)}
                              />
                            </>
                          )}
                        </div>
                        {!fixed && <p className="ui-muted">{t('prof.pathHint')}</p>}
                      </div>
                      <ProfileForm
                        form={draft}
                        pending={dirty}
                        effective={effective}
                        change={(patch) => setDraft({ ...draft, ...patch })}
                        readOnly={fixed || busy}
                      />
                    </div>
                  ) : (
                    <Requirements
                      gameId={gameId}
                      profile={profile}
                      onSave={bind}
                      busy={busy || !!profile.packPath}
                      activate={activate}
                      onDownload={(id, hint) =>
                        onNavigate('mods', { profileId: profile.id, requirement: { id, hint } })
                      }
                    />
                  )}
                </div>
              )}
              {tab !== 'required' && (
                <footer className="ui-footer profile-footer">
                  {fixed ? (
                    <>
                      <p className="ui-muted">{t(profile.packPath ? 'packView.protected' : 'prof.duplicateTip')}</p>
                      <Button icon={Copy} disabled={busy} onClick={() => void name('copy')}>
                        {copyLabel}
                      </Button>
                    </>
                  ) : (
                    <>
                      <p className="ui-muted" data-dirty={dirty}>
                        {t(dirty ? 'prof.saveFirst' : 'prof.tip')}
                      </p>
                      <div className="ui-actions">
                        {dirty && (
                          <IconButton
                            icon={RotateCcw}
                            label={t('prof.undo')}
                            disabled={busy}
                            onClick={() =>
                              void ui
                                .ask({
                                  title: t('prof.revert'),
                                  detail: t('prof.saveFirst'),
                                  danger: true,
                                  confirm: t('prof.undo'),
                                })
                                .then((ok) => {
                                  if (ok) reset(profile)
                                })
                            }
                          />
                        )}
                        <Button disabled={!dirty || busy} onClick={() => void submit(false)}>
                          {t('prof.preview')}
                        </Button>
                        <Button
                          variant={dirty ? 'primary' : 'subtle'}
                          disabled={!dirty || busy}
                          icon={Save}
                          onClick={() => void submit(true)}
                        >
                          {t('prof.save')}
                        </Button>
                      </div>
                    </>
                  )}
                </footer>
              )}
            </>
          )}
        </section>
      </div>
      {dialog === 'compare' && catalog && (
        <CompareProfiles gameId={gameId} id={selected} catalog={catalog} onClose={close} />
      )}
      {dialog === 'shortcut' && (
        <SteamShortcut gameId={gameId} profileId={selected} busy={busy} onSubmit={shortcut} onClose={close} />
      )}
      {dialog === 'export' && <ExportProfile busy={busy} onExport={exportProfile} format={format} onClose={close} />}
      <Modal
        open={dialog === 'preview'}
        title={t('prof.previewTitle')}
        wide
        onClose={close}
        locked={busy}
        footer={
          <>
            <Button disabled={busy} onClick={close}>
              {t('back')}
            </Button>
            <Button variant="primary" icon={Save} loading={busy} onClick={() => void submit(true)}>
              {t('prof.save')}
            </Button>
          </>
        }
      >
        <pre className="code-view">{preview}</pre>
      </Modal>
    </div>
  )
}
