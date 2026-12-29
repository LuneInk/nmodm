import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Layers3, Play, X } from 'lucide-react'
import type { ProfileSummary } from '../../../../shared/profiles'
import { nativeDesktop } from '../../platform'
import { useLaunch } from '../../hooks/useLaunch'
import { library, useJob, type PageProps, type useOperation } from '../../hooks/useManager'
import { Button, IconButton, Modal, Notice, readableError, useUI } from '../UI'
import { fileLabel, type InstallResult } from './model'

const loose = (name: string) =>
  /^(?:regulation\.bin|.+\.(?:dll|dcx|pak|bnd|bhd|bdt|emevd|tpf|hkx))$/i.test(fileLabel(name))

type Options = Pick<PageProps, 'gameId' | 'onNavigate'> &
  ReturnType<typeof useOperation> & {
    beforeInstall?: () => Promise<boolean>
    onRefresh: () => Promise<void>
    workspace?: boolean
  }

// The workspace, download queue and resource manager all use the same reviewed job.
// Batch cancellation keeps receipts for completed items and reports partial activation.
export function useModInstall({ gameId, onNavigate, busy, run, beforeInstall, onRefresh, workspace }: Options) {
  const { t } = useTranslation('desk')
  const job = useJob()
  const ui = useUI()
  const launch = useLaunch(gameId)
  const [receipt, setReceipt] = useState<InstallResult>()
  const [batchIssues, setBatchIssues] = useState<{
    completed: number
    items: { name: string; reason?: string }[]
  }>()
  const [imported, setImported] = useState<ProfileSummary | null>(null)
  const [batch, setBatch] = useState<string[]>([])
  const [folderName, setFolderName] = useState('')
  const profileReady = (profile: ProfileSummary) => {
    setReceipt(undefined)
    setImported(profile)
    void onRefresh()
    ui.toast(t('lib.imported', { name: profile.name }))
  }
  const installed = (result: InstallResult) => {
    setBatchIssues(undefined)
    if (result.profile) return profileReady(result.profile)
    setImported(null)
    setReceipt(result)
    void onRefresh()
  }
  const importProfile = () =>
    run(async () => {
      if (beforeInstall && !(await beforeInstall())) return
      const profile = await job<ProfileSummary>(gameId, 'profile-import')
      if (profile) profileReady(profile)
    })
  const chooseFolder = (replace?: string) =>
    run(async () => {
      if (beforeInstall && !(await beforeInstall())) return
      const result = await job<InstallResult>(gameId, 'folder', null, replace || null)
      if (result) installed(result)
    })
  const installPaths = async (paths: string[], group?: string | null) => {
    if (!paths.length || (beforeInstall && !(await beforeInstall()))) return
    if (group !== undefined) {
      const result = await job<InstallResult>(gameId, 'bundle', paths, group)
      if (result) installed(result)
      return
    }
    let completed = 0
    const issues: { name: string; reason?: string }[] = []
    if (paths.length > 1) {
      setReceipt(undefined)
      setBatchIssues(undefined)
      setImported(null)
    }
    try {
      for (const path of paths) {
        if (/\.(toml|me3)$/i.test(path)) {
          const profile = await job<ProfileSummary>(gameId, 'profile-import', path)
          if (!profile) break
          if (paths.length === 1) profileReady(profile)
          else setImported(profile)
        } else {
          const result = await job<InstallResult>(gameId, 'drop', path, null)
          if (!result) break
          if (paths.length === 1) installed(result)
          else if (result.profile) setImported(result.profile)
          else {
            if (result.enableError || result.conflictingRegulations?.length)
              issues.push({ name: result.name, reason: result.enableError })
            else if (!issues.length) setReceipt(result)
          }
        }
        completed++
      }
    } finally {
      if (paths.length > 1) {
        if (issues.length) {
          setReceipt(undefined)
          setBatchIssues({ completed, items: issues })
        } else if (completed)
          ui.toast(t('lib.summary', { count: completed }), completed === paths.length ? 'success' : 'info')
        await onRefresh()
      }
    }
  }
  const choose = (input?: string[]) =>
    run(async () => {
      const paths = input || (await library<string[]>(gameId, 'pick-many'))
      if (paths.length > 500) throw Error(t('lib.dropLimit'))
      if (paths.some((p) => !p)) throw Error(t('lib.unsupported'))
      if (paths.length > 1) {
        setBatch(paths)
        // Let the native reviewer derive a collision-safe folder from the
        // full original name. A blank field still means one grouped install.
        setFolderName(
          nativeDesktop
            ? ''
            : fileLabel(paths[0])
                .replace(/\.[^.]+$/, '')
                .slice(0, 140),
        )
      } else await installPaths(paths)
    })
  const confirmBatch = (group = false) => {
    const sources = batch
    setBatch([])
    void run(() => installPaths(sources, group ? folderName.trim() || null : undefined))
  }
  const grouped = batch.length > 1 && batch.every(loose)
  const batchDialog = (
    <Modal
      open={!!batch.length}
      title={t('lib.requestBatch', { count: batch.length })}
      onClose={() => setBatch([])}
      footer={
        <>
          <Button onClick={() => setBatch([])}>{t('cancel')}</Button>
          <Button variant={grouped ? 'subtle' : 'primary'} onClick={() => confirmBatch(false)}>
            {t('lib.separate')}
          </Button>
          {grouped && (
            <Button
              variant="primary"
              disabled={!nativeDesktop && !folderName.trim()}
              onClick={() => confirmBatch(true)}
            >
              {t('lib.bundle')}
            </Button>
          )}
        </>
      }
    >
      <div className="ui-stack">
        <p className="ui-description">{t('lib.batchCancel')}</p>
        <div className="batch-list">
          {batch.map((file, index) => (
            <div key={index} className="truncate" title={file}>
              {fileLabel(file)}
            </div>
          ))}
        </div>
        {grouped && (
          <label className="ui-field">
            <span>{t('lib.packageName')}</span>
            <input
              className="ui-input"
              maxLength={140}
              value={folderName}
              placeholder={nativeDesktop ? t('lib.autoName') : undefined}
              onChange={(e) => setFolderName(e.target.value)}
            />
            <span className="ui-muted">{t('lib.bundleHint')}</span>
          </label>
        )}
      </div>
    </Modal>
  )
  const clear = () => {
    setReceipt(undefined)
    setImported(null)
    setBatchIssues(undefined)
  }
  const failed = batchIssues?.items.filter((item) => !!item.reason).length ?? 0
  const feedback = (
    <>
      {imported && (
        <Notice
          tone="success"
          action={
            <div className="ui-actions">
              <Button
                small
                disabled={busy}
                icon={Layers3}
                onClick={() => onNavigate('profiles', { profileId: imported.id, tab: 'required' })}
              >
                {t('prof.required')}
              </Button>
              <IconButton small label={t('close')} icon={X} onClick={() => setImported(null)} />
            </div>
          }
        >
          {t('lib.imported', { name: imported.name })}
        </Notice>
      )}
      {batchIssues && (
        <Notice
          tone="warn"
          action={<IconButton small label={t('close')} icon={X} onClick={() => setBatchIssues(undefined)} />}
        >
          <strong>
            {failed
              ? t('lib.batchPartial', { completed: batchIssues.completed, failed })
              : t('lib.summary', { count: batchIssues.completed })}
          </strong>
          <span className="activation-issues">
            {batchIssues.items.map(({ name, reason }, index) => (
              <span key={index}>
                {reason
                  ? t('lib.notActivated', { name, reason: readableError(reason) })
                  : t('lib.chooseRule', { name })}{' '}
                <Button small disabled={busy} onClick={() => onNavigate('mods', { installed: name })}>
                  {t('lib.viewInstalled')}
                </Button>
              </span>
            ))}
          </span>
        </Notice>
      )}
      {receipt && (
        <Notice
          tone={receipt.enableError || receipt.conflictingRegulations?.length ? 'warn' : 'success'}
          action={
            <div className="ui-actions">
              <Button small disabled={busy} onClick={() => onNavigate('mods', { installed: receipt.name })}>
                {t('lib.viewInstalled')}
              </Button>
              {!workspace && receipt.enabledProfileId && (
                <Button
                  small
                  variant="primary"
                  icon={Play}
                  disabled={busy}
                  onClick={() => void run(() => launch(receipt.enabledProfileId))}
                >
                  {t('home.LAUNCH')}
                </Button>
              )}
              <IconButton small label={t('close')} icon={X} onClick={() => setReceipt(undefined)} />
            </div>
          }
        >
          {receipt.enableError
            ? t('lib.notActivated', { name: receipt.name, reason: readableError(receipt.enableError) })
            : [
                t(receipt.conflictingRegulations?.length ? 'lib.chooseRule' : 'lib.installedReady', {
                  name: receipt.name,
                }),
                receipt.merged ? t('lib.merged', { count: receipt.merged }) : '',
                receipt.enabledProfile ? t('lib.activated', { profile: receipt.enabledProfile }) : '',
              ]
                .filter(Boolean)
                .join(' · ')}
        </Notice>
      )}
    </>
  )
  return { importProfile, setReceipt, installed, choose, chooseFolder, batch, feedback, batchDialog, clear }
}
