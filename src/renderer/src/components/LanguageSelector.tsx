import { useTranslation } from 'react-i18next'
import { Globe, Languages } from 'lucide-react'
import { Select, useUI } from './UI'
import { useState } from 'react'

export default function LanguageSelector() {
  const { t, i18n } = useTranslation('sidebar')
  const [busy, setBusy] = useState(false)
  const ui = useUI()
  const change = async (language: 'zh_CN' | 'en_US') => {
    setBusy(true)
    try {
      const result = await window.electronAPI.setLanguage(language)
      if (!result.success) throw Error(result.error || t('misc_page:switch_language_failed'))
      await i18n.changeLanguage(language)
    } catch (error) {
      ui.fail(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Select
      label={t('language_switcher.tooltip')}
      align="end"
      value={i18n.language as 'zh_CN' | 'en_US'}
      disabled={busy}
      className="desk-language"
      trigger={<Globe aria-hidden size={18} />}
      items={[
        { value: 'zh_CN', label: '简体中文', prefix: <Languages size={15} /> },
        { value: 'en_US', label: 'English', prefix: <Languages size={15} /> },
      ]}
      onChange={change}
    />
  )
}
