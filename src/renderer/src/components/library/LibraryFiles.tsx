import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { File, FileCog, FolderOpen, Save } from 'lucide-react'
import type { GameId } from '../../../../shared/games'
import { library, useLeaveGuard, useOperation } from '../../hooks/useManager'
import { Busy, Button, EmptyState, IconButton, Modal, Notice, Toggle, readableError, useUI } from '../UI'
import { Pager, usePages } from '../ModFilters'
import { SearchBox } from './Common'
import { prettySize, type ModFiles } from './model'

type Editor = { file: string; content: string; version: string }
export default function LibraryFiles({
  name,
  gameId,
  onClose,
  onBusyChange,
}: {
  name: string
  gameId: GameId
  onClose: () => void
  onBusyChange: (b: boolean) => void
}) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const { busy, run } = useOperation(onBusyChange)
  const [data, setData] = useState<ModFiles | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [editor, setEditor] = useState<Editor | null>(null)
  const [draft, setDraft] = useState('')
  const [only, setOnly] = useState(false)
  const dirty = !!editor && draft !== editor.content
  useLeaveGuard(dirty)
  const beginEdit = (value: Editor) => {
    // A textarea reports LF even for Windows files. Compare the same representation
    // when an edit is undone. The native writer preserves the file's line endings.
    const content = value.content.replace(/\r\n?/g, '\n')
    setEditor({ ...value, content })
    setDraft(content)
  }
  useEffect(() => {
    let active = true
    void library<ModFiles>(gameId, 'files', name)
      .then(async (result) => {
        if (!active) return
        const configs = result.files.filter((entry) => entry.config)
        if (!result.truncated && configs.length === 1) {
          const file = name + '/' + configs[0].name
          try {
            const value = await library<Omit<Editor, 'file'>>(gameId, 'config', file)
            if (!active) return
            beginEdit({ ...value, file })
          } catch (error) {
            if (active) ui.fail(error)
          }
        }
        if (active) setData(result)
      })
      .catch((e) => {
        if (active) setError(readableError(e))
      })
    return () => {
      active = false
    }
  }, [name, gameId])
  const pages = usePages(
    (data?.files || []).filter((f) => (!only || f.config) && f.name.toLowerCase().includes(query.trim().toLowerCase())),
    60,
  )
  const open = (file: string) =>
    run(async () => {
      const selected = await library<Omit<Editor, 'file'>>(gameId, 'config', file)
      beginEdit({ ...selected, file })
    })
  const close = async () => {
    if (busy) return
    if (!editor) return onClose()
    if (!dirty || (await ui.ask({ title: t('leave'), detail: t('dirty'), confirm: t('discard'), danger: true })))
      setEditor(null)
  }
  const save = () =>
    run(async () => {
      if (!editor || !dirty) return
      const saved = await library<{ version: string }>(gameId, 'config-save', editor.file, editor.version, draft)
      setEditor({ ...editor, version: saved.version, content: draft })
      ui.toast(t('saved'))
    })
  return (
    <Modal
      open
      title={editor ? t('lib.config') : name}
      wide
      onClose={() => void close()}
      locked={busy}
      footer={
        <>
          <Button onClick={() => void close()} disabled={busy}>
            {editor ? t('back') : t('close')}
          </Button>
          {editor && (
            <Button variant="primary" icon={Save} disabled={!dirty} loading={busy} onClick={save}>
              {t('save')}
            </Button>
          )}
        </>
      }
    >
      {editor ? (
        <div className="ui-stack">
          <span className="ui-description can-copy">{editor.file}</span>
          <textarea
            className="ui-input code-view file-editor"
            aria-label={t('lib.config')}
            readOnly={busy}
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <p className="ui-muted">{t('lib.configHint')}</p>
        </div>
      ) : error ? (
        <Notice tone="danger">{error}</Notice>
      ) : !data ? (
        <Busy />
      ) : (
        <div className="ui-stack">
          <div className="ui-row">
            <SearchBox
              label={t('lib.fileSearch')}
              query={query}
              onChange={(value) => {
                setQuery(value)
                pages.setIndex(0)
              }}
            />
            <span className="ui-muted">{t('lib.configOnly')}</span>
            <Toggle
              label={t('lib.configOnly')}
              checked={only}
              onChange={(value) => {
                setOnly(value)
                pages.setIndex(0)
              }}
            />
          </div>
          {data.truncated && <Notice tone="warn">{t('lib.truncated')}</Notice>}
          {pages.count > 0 ? <Pager {...pages} /> : <EmptyState title={t('lib.match')} />}
          <div>
            {pages.items.map((item) => {
              const file = name + '/' + item.name
              const Icon = item.config ? FileCog : File
              return (
                <div key={file} className="library-row can-copy">
                  <Icon size={17} />
                  <span className="tree-path" title={item.name}>
                    {item.name}
                  </span>
                  <small>{prettySize(item.size)}</small>
                  {item.config && (
                    <Button small icon={FileCog} disabled={busy} onClick={() => void open(file)}>
                      {t('edit')}
                    </Button>
                  )}
                  <IconButton
                    small
                    icon={FolderOpen}
                    label={t('lib.show') + ' · ' + item.name}
                    onClick={() => void library(gameId, 'show', file).catch(ui.fail)}
                  />
                </div>
              )
            })}
          </div>
        </div>
      )}
    </Modal>
  )
}
