import { useTranslation } from 'react-i18next'
import { LibraryBig, ListMusic } from 'lucide-react'
import { Segments } from '../UI'
import type { PageProps } from '../../hooks/useManager'

export default function PlanTabs({
  value,
  onNavigate,
  disabled,
}: Pick<PageProps, 'onNavigate'> & { value: 'profiles' | 'quicklaunch'; disabled: boolean }) {
  const { t } = useTranslation('desk')
  return (
    <Segments
      tabs
      label={t('plans')}
      disabled={disabled}
      value={value}
      onChange={(next) => {
        if (next !== value) onNavigate(next)
      }}
      items={[
        { value: 'profiles', label: t('profiles'), icon: LibraryBig },
        { value: 'quicklaunch', label: t('presets'), icon: ListMusic },
      ]}
    />
  )
}
