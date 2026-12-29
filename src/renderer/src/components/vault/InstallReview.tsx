import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { InstallDecision } from '../../../../shared/managerJobs'
import type { VaultPreview } from '../../../../shared/vault'
import { Badge, Button, Modal, Notice, Select, Toggle, readableError } from '../UI'
import { fileLabel, prettySize } from '../library/model'
import { canEnableInstall, draft, needsDllConsent, reviewDecision, type Draft } from './view'
import './vault.css'

export default function InstallReview({
  preview,
  busy,
  reply,
}: {
  preview: VaultPreview
  busy: boolean
  reply: (answer: number, decision?: InstallDecision, onError?: (error: unknown) => void) => void
}) {
  const { t, i18n } = useTranslation('desk')
  const en = i18n.language.startsWith('en')
  const [edit, setEdit] = useState(() => draft(preview))
  const [trusted, setTrusted] = useState(false)
  const [error, setError] = useState('')
  const submit = (answer: number, decision: InstallDecision) =>
    reply(answer, decision, (reason) => setError(readableError(reason)))
  const dirty = edit.name.trim() !== preview.name
  const consent = needsDllConsent(edit)
  const change = (next: Partial<Draft>) => {
    setError('')
    if ('name' in next || 'enable' in next) setTrusted(false)
    setEdit((prior) => ({ ...prior, ...next }))
  }
  const refresh = (variant?: string) => {
    const input = reviewDecision(edit, false, { variant })
    if (input) submit(1, input)
  }
  const approved = reviewDecision(edit, trusted)

  return (
    <Modal
      open
      layer="task"
      locked={busy}
      title={en ? 'Review install' : '确认安装'}
      className="vault-preview"
      description={fileLabel(preview.source)}
      onClose={() => reply(-1)}
      footer={
        <>
          <Button disabled={busy} onClick={() => reply(-1)}>
            {t('cancel')}
          </Button>
          {dirty ? (
            <Button variant="primary" loading={busy} disabled={busy || !edit.name.trim()} onClick={() => refresh()}>
              {en ? 'Update preview' : '更新预览'}
            </Button>
          ) : (
            <Button
              variant="primary"
              loading={busy}
              disabled={busy || !approved}
              onClick={() => approved && submit(0, approved)}
            >
              {preview.replaces ? (en ? 'Back up and install' : '备份并安装') : en ? 'Install' : '安装'}
            </Button>
          )}
        </>
      }
    >
      <div className="ui-stack">
        <div className="vault-fields">
          <label className="ui-field">
            {en ? 'Mod name' : 'Mod 名称'}
            <input
              className="ui-input"
              value={edit.name}
              disabled={busy}
              maxLength={140}
              onChange={(e) => change({ name: e.target.value })}
            />
          </label>
          <label className="ui-field">
            {en ? 'Version (optional)' : '版本号（可选）'}
            <input
              className="ui-input"
              value={edit.version}
              disabled={busy}
              maxLength={80}
              onChange={(e) => change({ version: e.target.value })}
            />
          </label>
        </div>
        {error && <Notice tone="danger">{error}</Notice>}
        {dirty && !error && (
          <Notice>
            {en ? 'Refresh the preview to check the new destination.' : '名称已变更，请更新预览以检查目标目录。'}
          </Notice>
        )}
        {!dirty && preview.suggestedName && <Notice>{t('lib.suggestedName')}</Notice>}
        {!dirty && preview.drift && (
          <Notice tone="warn">
            {en ? 'The saved variant is missing. Review the new choices.' : '此包没有之前保存的版本选项，请重新核对。'}
          </Notice>
        )}
        {!dirty && preview.variants.length > 1 && (
          <div className="ui-field">
            {en ? 'Variant' : '包内选项'}
            <Select
              items={preview.variants.map((label) => ({ label, value: label }))}
              value={edit.chosen ? preview.variant : ''}
              placeholder={en ? 'Choose one' : '请选择一个版本'}
              label={en ? 'Variant' : '包内选项'}
              disabled={busy}
              onChange={refresh}
            />
          </div>
        )}
        {!dirty && edit.chosen && (
          <>
            <div className="vault-stats">
              <Badge>{prettySize(preview.bytes)}</Badge>
              <Badge>
                {preview.files}
                {en ? ' files' : ' 个文件'}
              </Badge>
              <Badge tone={preview.dlls.length ? 'warn' : 'normal'}>{preview.dlls.length} DLL</Badge>
              {preview.remembered && <Badge tone="info">{en ? 'Saved rule' : '已匹配规则'}</Badge>}
            </div>
            {!!preview.skippedScripts && (
              <Notice tone="warn">
                {en
                  ? 'Skipping ' + preview.skippedScripts + ' top-level Windows scripts.'
                  : '将跳过外层的 ' + preview.skippedScripts + ' 个 Windows 脚本。'}
              </Notice>
            )}
            {!!preview.conflictingRegulations?.length && (
              <Notice tone="warn">
                {t('lib.multipleRules')}
                <div className="review-dlls">
                  <pre tabIndex={0}>{preview.conflictingRegulations.join('\n')}</pre>
                </div>
              </Notice>
            )}
            {preview.replaces && (
              <Notice>
                {en
                  ? 'The current version will stay in history. Existing profile references follow the new version.'
                  : '当前版本会保留在历史记录中。已有配置引用会切换到新版本。'}
              </Notice>
            )}
            {!!preview.references.length && (
              <p className="ui-description">
                {en ? 'These profiles or presets will load matching files · ' : '以下方案或预设将加载对应文件 · '}
                {preview.references.join(' · ')}
              </p>
            )}
            {canEnableInstall(preview) && preview.enableProfile ? (
              <label className="install-activation">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={!!edit.enable}
                  onChange={(event) => change({ enable: event.target.checked })}
                />
                <span>{t('lib.enableAfter', { profile: preview.enableProfile })}</span>
              </label>
            ) : !preview.replaces && !preview.references.length && !preview.conflictingRegulations?.length ? (
              <Notice>
                {en
                  ? 'New Mods start disabled. Enable them later in Mods.'
                  : '新 Mod 默认停用，可稍后在 Mod 管理中启用。'}
              </Notice>
            ) : null}
            {!!preview.dlls.length && (
              <div className="review-dlls">
                <strong>{en ? 'DLLs can run code. Check every path.' : 'DLL 会执行代码，请核对以下路径。'}</strong>
                <pre tabIndex={0}>{preview.dlls.join('\n')}</pre>
                {consent && (
                  <label className="install-activation dll-consent">
                    <input
                      type="checkbox"
                      checked={trusted}
                      disabled={busy}
                      onChange={(event) => setTrusted(event.target.checked)}
                    />
                    <span>
                      {en ? 'I trust all listed DLLs and allow them to load' : '我信任上述全部 DLL，允许加载'}
                    </span>
                  </label>
                )}
              </div>
            )}
            {(preview.replaces || edit.remember) && (
              <div className="ui-option-line">
                <span>
                  {preview.replaces
                    ? (en ? 'Merge compatible settings' : '合并同名配置的兼容选项') + ' · ' + preview.configs.length
                    : en
                      ? 'Merge compatible settings on future updates'
                      : '以后更新时合并兼容配置'}
                </span>
                <Toggle
                  label={en ? 'Merge settings' : '合并配置'}
                  checked={edit.merge}
                  disabled={busy}
                  onChange={(merge) => change({ merge })}
                />
              </div>
            )}
            <div className="ui-option-line">
              <span>{en ? 'Remember this choice for this Mod' : '记住此 Mod 的安装选项'}</span>
              <Toggle
                label={en ? 'Remember install rule' : '记住安装规则'}
                checked={edit.remember}
                disabled={busy}
                onChange={(remember) => change({ remember })}
              />
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}
