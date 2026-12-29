import { Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { IconButton, Select } from '../UI'
import type { Installed } from './model'

export function SearchBox({
  query,
  onChange,
  label,
  placeholder,
  shortcut,
}: {
  query: string
  onChange: (q: string) => void
  label?: string
  placeholder?: string
  shortcut?: string
}) {
  const { t } = useTranslation('desk')
  return (
    <label className="search-control">
      <Search size={16} />
      <input
        className="ui-input"
        aria-label={label || t('search')}
        aria-keyshortcuts={shortcut}
        placeholder={placeholder || label || t('search')}
        value={query}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          onChange('')
        }}
        onChange={(e) => onChange(e.target.value)}
      />
      {query && <IconButton small label={t('clear')} icon={X} onClick={() => onChange('')} />}
    </label>
  )
}
export function UpdateTarget({
  label,
  targets,
  name,
  onChange,
  disabled,
}: {
  label?: string
  targets: Installed[]
  name: string
  onChange: (v: string) => void
  disabled?: boolean
}) {
  const { t } = useTranslation('desk')
  if (!targets.length) return null
  const title = label ?? t('lib.destination')
  return (
    <div className="ui-row install-destination">
      <span className="ui-muted">{title}</span>
      <Select
        className="library-target"
        label={title}
        disabled={disabled}
        value={name}
        onChange={onChange}
        items={[
          { label: t('lib.useName'), value: '' },
          ...targets.map((m) => ({ label: t('lib.target') + ' · ' + m.name, value: m.name })),
        ]}
      />
    </div>
  )
}
