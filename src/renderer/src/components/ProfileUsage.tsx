import { useTranslation } from 'react-i18next'
import type { useGameWorkspace } from '../hooks/useGameWorkspace'

export default function ProfileUsage({ state, children }: { state: ReturnType<typeof useGameWorkspace>; children?: React.ReactNode }) {
  const { t } = useTranslation('profiles_page')
  const { workspace, error, loading, refresh } = state
  return <section aria-label={t('usage_title')} className="rounded-xl border border-blue/20 bg-blue/[0.04] px-4 py-3 space-y-2">
    <div className="flex flex-wrap items-center gap-2 text-sm"><span className="text-subtext0">{t('usage_title')}</span><strong className="break-all">{loading ? t('loading') : workspace ? workspace.profileName?.trim() || t('default_name') : '—'}</strong></div>
    {error && <div role="alert" className="text-xs text-red">{error} <button onClick={refresh} className="home-text-action ml-2">{t('common:home.retry')}</button></div>}
    {workspace && <><p className="text-xs text-subtext1">{t('usage_hint')}</p>{children}<details className="text-xs text-subtext1"><summary className="cursor-pointer w-fit">{t('usage_file')}</summary><p className="pt-2 font-mono break-all">{workspace.profilePath}</p></details></>}
  </section>
}
