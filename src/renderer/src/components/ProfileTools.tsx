import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowRight,
  CheckCheck,
  Download,
  ExternalLink,
  FileArchive,
  FileText,
  Link2,
  Monitor,
  PackageSearch,
} from 'lucide-react'
import type {
  ProfileCatalog,
  ProfileDifference,
  ProfileEditor,
  ProfileRequirement,
  RequirementList,
} from '../../../shared/profiles'
import type { GameId } from '../../../shared/games'
import { library, manager, useJob, useOperation } from '../hooks/useManager'
import { nativeDesktop } from '../platform'
import {
  Badge,
  Busy,
  Button,
  EmptyState,
  IconButton,
  Modal,
  Notice,
  Segments,
  Select,
  Toggle,
  readableError,
  useUI,
} from './UI'

export function CompareProfiles({
  gameId,
  id,
  catalog,
  onClose,
}: {
  gameId: GameId
  id: string
  catalog: ProfileCatalog
  onClose: () => void
}) {
  const { t } = useTranslation('desk')
  const choices = catalog.profiles
    .filter((p) => p.id !== id)
    .map((p) => ({ label: p.name || t('default'), value: p.id }))
  const [target, setTarget] = useState(choices[0]?.value || '')
  const [rows, setRows] = useState<ProfileDifference[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    if (!target) {
      setError(t('prof.needPair'))
      return
    }
    setRows(null)
    setError('')
    void manager<ProfileDifference[]>(gameId, 'profile-compare', id, target)
      .then((result) => {
        if (current) setRows(result)
      })
      .catch((e) => {
        if (current) setError(readableError(e))
      })
    return () => {
      current = false
    }
  }, [gameId, id, target])
  const pretty = (value?: string) => {
    if (value === undefined) return '—'
    try {
      const parsed = JSON.parse(value)
      const format = (item: unknown) =>
        typeof item === 'boolean'
          ? t(item ? 'yes' : 'no')
          : typeof item === 'string'
            ? item || '""'
            : JSON.stringify(item, null, 2)
      const labels: Record<string, string> = {
        position: t('prof.position'),
        enabled: t('enabled'),
        path: t('path'),
        id: 'ID',
        optional: t('mod.optional'),
        load_before: t('mod.loadBefore'),
        load_after: t('mod.loadAfter'),
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return format(parsed)
      const parts = Object.entries(parsed).map(
        ([key, entry]) =>
          (Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : key) + '  ' + format(entry)
      )
      return parts.join('\n') || '{}'
    } catch {
      return value
    }
  }
  return (
    <Modal
      open
      wide
      title={t('prof.compare')}
      onClose={onClose}
      footer={<Button onClick={onClose}>{t('close')}</Button>}
    >
      <div className="ui-stack">
        <div className="ui-row">
          <strong className="truncate flex-1">
            {catalog.profiles.find((p) => p.id === id)?.name || t('default')}
          </strong>
          <ArrowRight size={16} />
          <Select
            className="flex-1"
            label={t('prof.compare')}
            value={target}
            items={choices}
            onChange={setTarget}
          />
        </div>
        {error ? (
          <Notice tone="danger">{error}</Notice>
        ) : !rows ? (
          <Busy />
        ) : !rows.length ? (
          <EmptyState title={t('prof.same')} icon={CheckCheck} />
        ) : (
          rows.map(({ key, section, left, right }, index) => (
            <section key={index} className="ui-panel compare-diff">
              <div className="ui-panel-bar">
                <Badge>
                  {section === 'packages' ? t('mod.files') : section === 'natives' ? 'DLL' : t('settings')}
                </Badge>
                <strong className="truncate flex-1" title={key}>
                  {key}
                </strong>
              </div>
              <div className="compare-values">
                <pre className="code-view" data-only={right === undefined}>
                  {pretty(left)}
                </pre>
                <pre className="code-view" data-only={left === undefined}>
                  {pretty(right)}
                </pre>
              </div>
            </section>
          ))
        )}
      </div>
    </Modal>
  )
}
type Locked = { busy: boolean; onClose: () => void }
export function ExportProfile({
  format,
  onClose,
  onExport,
  busy,
}: Locked & { format: 'v1' | 'v2'; onExport: (format: 'v1' | 'v2', bundle: boolean) => void }) {
  const { t, i18n } = useTranslation('desk')
  const [kind, setKind] = useState<'file' | 'zip'>('file')
  const [version, setVersion] = useState(format)
  return (
    <Modal
      open
      title={t('prof.export')}
      onClose={onClose}
      locked={busy}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            icon={Download}
            loading={busy}
            onClick={() => onExport(version, kind === 'zip')}
          >
            {t('prof.export')}
          </Button>
        </>
      }
    >
      <div className="ui-stack">
        <label className="ui-field">
          <span>{t('prof.format')}</span>
          <Segments
            label={t('prof.format')}
            disabled={busy}
            items={[
              { label: 'ME3 v1', value: 'v1' },
              { label: 'ME3 v2', value: 'v2' },
            ]}
            value={version}
            onChange={setVersion}
          />
        </label>
        <div className="ui-field">
          <span>{t('prof.type')}</span>
          <Select
            label={t('prof.type')}
            disabled={busy}
            items={[
              { label: t('prof.file'), value: 'file', icon: FileText },
              { label: t('prof.exportZip'), value: 'zip', icon: FileArchive },
            ]}
            value={kind}
            onChange={setKind}
          />
        </div>
        {kind === 'zip' && (
          <Notice>
            {t('prof.zipHint')}
            {nativeDesktop && (i18n.language.startsWith('en')
              ? ' Check included settings for personal information before sharing.'
              : '分享前请检查随包配置中的个人信息。')}
          </Notice>
        )}
      </div>
    </Modal>
  )
}

export function SteamShortcut({
  gameId,
  profileId,
  busy,
  onClose,
  onSubmit,
}: Locked & { gameId: GameId; profileId?: string; onSubmit: (ids?: string[]) => void }) {
  const { t, i18n } = useTranslation('desk')
  const en = i18n.language.startsWith('en')
  const ui = useUI()
  const job = useJob()
  const link = useOperation()
  const locked = busy || link.busy
  const [destination, setDestination] = useState<'steam' | 'desktop'>('steam')
  const canCreateLink = nativeDesktop && !!profileId
  const desktop = canCreateLink && destination === 'desktop'
  const createLink = () => link.run(async () => {
    if (!desktop) return
    const saved = await job<'created'>(gameId, 'desktop-shortcut', profileId)
    if (saved) {
      ui.toast(en ? 'Desktop shortcut created' : '已创建桌面快捷方式')
      onClose()
    }
  })
  const [accounts, setAccounts] = useState<string[] | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    setAccounts(null)
    setError('')
    setSelected([])
    void library<string[]>(gameId, 'accounts')
      .then((ids) => { if (current) setAccounts(ids) })
      .catch((e) => { if (current) setError(readableError(e)) })
    return () => { current = false }
  }, [gameId])
  return (
    <Modal
      open
      title={canCreateLink ? (en ? 'Create shortcut' : '创建快捷方式') : t('prof.shortcut')}
      onClose={onClose}
      locked={locked}
      footer={
        <>
          <Button disabled={locked} onClick={onClose}>
            {t('cancel')}
          </Button>
          {desktop ? (
            <Button variant="primary" icon={Monitor} loading={locked} onClick={() => void createLink()}>
              {en ? 'Add to desktop' : '添加到桌面'}
            </Button>
          ) : (
            <Button variant="primary" loading={locked} disabled={!selected.length} onClick={() => onSubmit(selected)}>
              {t('prof.shortcut')}
            </Button>
          )}
        </>
      }
    >
      <div className="ui-stack">
        {canCreateLink && (
          <Segments
            label={en ? 'Shortcut location' : '快捷方式位置'}
            items={[
              { label: 'Steam', value: 'steam' },
              { label: en ? 'Desktop' : '桌面', value: 'desktop', icon: Monitor },
            ]}
            value={destination}
            disabled={locked}
            onChange={setDestination}
          />
        )}
        {nativeDesktop ? (
          <Notice tone={desktop ? 'info' : 'warn'}>
            {!desktop && (en ? 'Exit Steam first. ' : '请先完全退出 Steam。')}
            {en
              ? 'This shortcut opens Nmodm for confirmation and preflight checks before launching the selected profile.'
              : '快捷方式会打开 Nmodm，确认所选方案并完成启动前检查。'}
          </Notice>
        ) : (
          <Notice tone="warn">{t('prof.shortcutHint')}</Notice>
        )}
        {!desktop && (
          <>
            <h3>{t('prof.accounts')}</h3>
            {error ? (
              <Notice tone="danger">{error}</Notice>
            ) : !accounts ? (
              <Busy />
            ) : accounts.length ? (
              accounts.map((id) => (
                <div className="ui-option-line" key={id}>
                  {id}
                  <Toggle
                    label={id}
                    disabled={locked}
                    checked={selected.includes(id)}
                    onChange={(checked) =>
                      setSelected(checked ? [...selected, id] : selected.filter((row) => row !== id))
                    }
                  />
                </div>
              ))
            ) : (
              <p className="ui-muted">{t('empty')}</p>
            )}
            <Button disabled={locked} onClick={() => onSubmit()}>
              {t('prof.chooseAccount')}
            </Button>
          </>
        )}
      </div>
    </Modal>
  )
}

interface BindData {
  version: string
  location: string
  index: number
  section: 'packages' | 'natives'
  answers: Record<string, string>
  config?: string
  configVersion?: string
}
function BindResource({
  gameId,
  row,
  list,
  onSubmit,
  busy,
  onClose,
}: Locked & {
  gameId: GameId
  row: ProfileRequirement
  list: RequirementList
  onSubmit: (data: BindData) => void
}) {
  const { t } = useTranslation('desk')
  const [location, setLocation] = useState('')
  const [files, setFiles] = useState<string[] | null>(null)
  const [config, setConfig] = useState('')
  const [version, setVersion] = useState('')
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const wantsConfig = !!Object.keys(row.overrides).length || !!row.prompts.length
  const folder = location.split(/[\\/]/)[0]
  useEffect(() => {
    let active = true
    setConfig('')
    setFiles(null)
    setError('')
    setVersion('')
    setAnswers({})
    if (!wantsConfig || !location) return
    void library<{ files: { name: string; config: boolean }[] }>(gameId, 'files', folder)
      .then(({ files }) => {
        if (active) setFiles(files.filter((f) => f.config).map((f) => folder + '/' + f.name))
      })
      .catch((e) => {
        if (active) setError(readableError(e))
      })
    return () => {
      active = false
    }
  }, [gameId, location, wantsConfig, folder])
  useEffect(() => {
    let active = true
    setVersion('')
    if (config)
      void library<{ version: string }>(gameId, 'config', config)
        .then((result) => {
          if (active) setVersion(result.version)
        })
        .catch((e) => {
          if (active) setError(readableError(e))
        })
    return () => {
      active = false
    }
  }, [config, gameId])
  const items = list[row.section].map((value) => ({ label: value, value }))
  const needsConfig = !!Object.keys(row.overrides).length || row.prompts.some((p) => p.required || !!answers[p.key])
  return (
    <Modal
      open
      title={t('prof.match')}
      locked={busy}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            loading={busy}
            icon={Link2}
            disabled={!location || (needsConfig && !version)}
            type="submit"
            form="bind-mod"
          >
            {t('prof.link')}
          </Button>
        </>
      }
    >
      <form
        id="bind-mod"
        className="ui-stack"
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit({
            version: list.version,
            section: row.section,
            index: row.index,
            location,
            answers,
            config,
            configVersion: version,
          })
        }}
      >
        <strong className="break-all">{row.name}</strong>
        {row.hint && row.hint !== row.name && <p className="ui-description">{row.hint}</p>}
        {!items.length ? (
          <Notice>{t('prof.noItems')}</Notice>
        ) : (
          <Select label={t('prof.match')} items={items} value={location} onChange={setLocation} />
        )}
        {location && wantsConfig && (
          <>
            <div className="ui-field">
              <span>{t('prof.config')}</span>
              {row.configs.length > 0 && <p className="ui-muted">{row.configs.join(', ')}</p>}
              {files?.length ? (
                <Select
                  label={t('prof.config')}
                  items={files.map((value) => ({ value, label: value }))}
                  value={config}
                  onChange={(value) => {
                    setVersion('')
                    setError('')
                    setAnswers({})
                    setConfig(value)
                  }}
                />
              ) : files ? (
                <Notice tone="warn">{t('prof.missingConfig')}</Notice>
              ) : (
                !error && <Busy />
              )}
            </div>
            {Object.keys(row.overrides).length > 0 && (
              <>
                <span>{t('prof.overrides')}</span>
                <pre className="code-view">{JSON.stringify(row.overrides, null, 2)}</pre>
              </>
            )}
            {row.prompts.map((p, i) => (
              <label key={i} className="ui-field">
                <span>
                  {p.label || p.key}
                  {p.required ? ' *' : ''}
                </span>
                {p.description && <span className="ui-muted">{p.description}</span>}
                <input
                  className="ui-input"
                  autoComplete="off"
                  value={Object.prototype.hasOwnProperty.call(answers, p.key) ? answers[p.key] : ''}
                  required={p.required}
                  maxLength={1024}
                  type={p.type === 'password' ? 'password' : p.type === 'number' ? 'number' : 'text'}
                  step={nativeDesktop && p.type === 'number' ? 'any' : undefined}
                  onChange={(e) => setAnswers({ ...answers, [p.key]: e.target.value })}
                />
              </label>
            ))}
          </>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
        <Notice>{t('prof.linkHint')}</Notice>
      </form>
    </Modal>
  )
}

export function Requirements({
  gameId,
  profile,
  onSave,
  busy,
  activate,
  onDownload,
}: {
  gameId: GameId
  profile: ProfileEditor
  onSave: (v: BindData) => void
  busy: boolean
  activate: () => void
  onDownload: (id: string, hint: string) => void
}) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const [list, setList] = useState<RequirementList | null>(null)
  const [target, setTarget] = useState<ProfileRequirement | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    setList(null)
    setError('')
    setTarget(null)
    void manager<RequirementList>(gameId, 'requirements', profile.id)
      .then((result) => {
        if (current) setList(result)
      })
      .catch((e) => {
        if (current) setError(readableError(e))
      })
    return () => {
      current = false
    }
  }, [gameId, profile])
  if (error) return <Notice tone="danger">{error}</Notice>
  if (!list) return <Busy />
  if (!list.rows.length) return <EmptyState title={t('prof.ready')} icon={PackageSearch} />
  return (
    <div className="ui-stack">
      {!profile.active && (
        <Notice
          action={
            <Button small disabled={busy} onClick={activate}>
              {t('prof.activate')}
            </Button>
          }
        >
          {t('prof.inactive')}
        </Notice>
      )}
      {list.rows.map((row) => (
        <div key={row.section + row.index} className="ui-row resource-row">
          <div className="entry-text">
            <strong title={row.name}>{row.name}</strong>
            <span title={row.path}>
              {row.pending && row.id
                ? ['Nexus #' + row.id, row.hint !== row.name ? row.hint : ''].filter(Boolean).join(' · ')
                : row.path}
            </span>
          </div>
          {row.pending && <Badge tone="warn">{t('prof.needs')}</Badge>}
          {row.id && row.pending && profile.active && profile.id !== 'default' && (
            <IconButton
              icon={Download}
              label={t('prof.fetchResource', { id: row.id })}
              disabled={busy}
              onClick={() => onDownload(row.id!, row.hint || row.name)}
            />
          )}
          {row.id && (
            <IconButton
              icon={ExternalLink}
              label={'Nexus · ' + row.id}
              onClick={() => void library(gameId, 'nexus-open', row.id).catch(ui.fail)}
            />
          )}
          <Button
            small
            icon={Link2}
            disabled={busy || !profile.active || profile.id === 'default'}
            onClick={() => setTarget(row)}
          >
            {t('prof.match')}
          </Button>
        </div>
      ))}
      {target && (
        <BindResource
          gameId={gameId}
          list={list}
          row={target}
          busy={busy}
          onSubmit={onSave}
          onClose={() => setTarget(null)}
        />
      )}
    </div>
  )
}
