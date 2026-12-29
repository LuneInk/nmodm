import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ModItem, NativeItem, ModFileConflict } from '../types'

export function usePages<T>(items: T[], size = 20) {
  const [index, setIndex] = useState(0)
  const pages = Math.max(1, Math.ceil(items.length / size))
  const page = Math.min(index, pages - 1)
  return { items: items.slice(page * size, (page + 1) * size), count: items.length, page, pages, setIndex }
}
export function Pager({ page, pages, count, setIndex }: ReturnType<typeof usePages>) {
  const { t } = useTranslation('common', { keyPrefix: 'library' })
  if (count === 0) return <p className="py-3 text-xs text-center text-subtext1">{t('match')}</p>
  if (pages === 1) return null
  return <div className="flex items-center justify-center gap-3 text-xs text-subtext1 py-1">
    <button className="home-text-action" disabled={!page} onClick={() => setIndex(page-1)}>{t('prev')}</button>
    <span>{page+1} / {pages} · {count}</span>
    <button className="home-text-action" disabled={page+1 >= pages} onClick={() => setIndex(page+1)}>{t('next')}</button>
  </div>
}

export function modMatches(item: ModItem | NativeItem, query: string, filter: string, alias?: string) {
  const text = 'source' in item ? [item.source,item.id,item.name,item.comment] : [item.path,item.comment]
  const matches =
    filter === 'all' ||
    (filter === 'missing' && item.missing) ||
    (filter === 'enabled' && item.enabled) ||
    (filter === 'activePackages' && 'source' in item && item.enabled) ||
    (filter === 'activeNatives' && 'path' in item && item.enabled) ||
    (filter === 'disabled' && !item.enabled)
  return matches && [...text, alias].join(' ').toLowerCase().includes(query.trim().toLowerCase())
}

export function conflictMatches(file: ModFileConflict, query: string, category: string) {
  return (!category || category === file.category) && [file.relativePath, file.winningModName,
    ...file.overwrittenMods.map(m => m.modName)].join(' ').toLowerCase().includes(query.trim().toLowerCase())
}
