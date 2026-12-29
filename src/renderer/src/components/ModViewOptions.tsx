import { useTranslation } from 'react-i18next'
import { useRef } from 'react'
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, FolderTree, ListOrdered } from 'lucide-react'
import { Button, IconButton, Modal, Segments, Select } from './UI'
import { listSizes, type ListView } from '../utils/modList'

export function ModPager({
  page,
  pages,
  count,
  go,
}: {
  page: number
  pages: number
  count: number
  go: (value: number) => void
}) {
  const { t } = useTranslation('desk')
  const previous = useRef<HTMLButtonElement>(null)
  const next = useRef<HTMLButtonElement>(null)
  const last = pages - 1
  const change = (value: number) => {
    if (value < 0 || value > last || value === page) return
    go(value)
    // On the first and last pages the originating control becomes disabled.
    if (value === last || value === 0) {
      const target = value === last ? previous : next
      requestAnimationFrame(() => target.current?.focus({ preventScroll: true }))
    }
  }
  return (
    <div
      className="mod-pager ui-row"
      onKeyDown={(e) => {
        if (e.key !== 'Home' && e.key !== 'End') return
        e.preventDefault()
        change(e.key === 'Home' ? 0 : last)
      }}
    >
      {pages > 3 && (
        <IconButton small icon={ChevronsLeft} label={t('mod.firstPage')} disabled={!page} onClick={() => change(0)} />
      )}
      <IconButton
        ref={previous}
        small
        icon={ChevronLeft}
        disabled={!page}
        label={t('common:library.prev')}
        onClick={() => change(page - 1)}
      />
      <span role="status">
        {page + 1} / {pages} · {count}
      </span>
      <IconButton
        ref={next}
        small
        icon={ChevronRight}
        disabled={page === last}
        label={t('common:library.next')}
        onClick={() => change(page + 1)}
      />
      {pages > 3 && (
        <IconButton
          small
          icon={ChevronsRight}
          label={t('mod.lastPage')}
          disabled={page === last}
          onClick={() => change(last)}
        />
      )}
    </div>
  )
}

export function ModViewOptions({
  value,
  onChange,
  close,
}: {
  value: ListView
  onChange: (next: ListView) => void
  close: () => void
}) {
  const { t } = useTranslation('desk')
  return (
    <Modal
      title={t('mod.view')}
      open
      onClose={close}
      footer={
        <Button variant="primary" onClick={close}>
          {t('close')}
        </Button>
      }
    >
      <div className="ui-stack">
        <Segments
          label={t('mod.view')}
          value={value.folders ? 'folder' : 'order'}
          onChange={(v) => onChange({ ...value, folders: v === 'folder' })}
          items={[
            { value: 'order', icon: ListOrdered, label: t('mod.sequence') },
            { value: 'folder', icon: FolderTree, label: t('mod.folder') },
          ]}
        />
        <p className="ui-muted">{t(value.folders ? 'mod.groupExplain' : 'mod.orderHint')}</p>
        <div className="ui-option-line">
          <span>{t('mod.perPage')}</span>
          <Select
            value={String(value.size)}
            label={t('mod.perPage')}
            onChange={(size) => onChange({ ...value, size: Number(size) })}
            items={listSizes.map((num) => ({ value: String(num), label: num ? String(num) : t('mod.continuous') }))}
          />
        </div>
      </div>
    </Modal>
  )
}
