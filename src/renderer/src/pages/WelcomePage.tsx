import { PROJECT_REPOSITORY_URL } from '../../../shared/projectInfo'
import { useTranslation } from 'react-i18next'

interface WelcomePageProps {
  onCleanup: () => void
  statusMessage: string
  onNavigate: (tab: string) => void
  gamePath?: string | null
}

export default function WelcomePage({ onCleanup, statusMessage, onNavigate, gamePath }: WelcomePageProps) {
  const { t } = useTranslation('welcome_page')
  const steps = [
    { id: 'config', icon: 'M4 6h16 M4 12h16 M4 18h16 M8 3v6 M16 9v6 M10 15v6', title: t('workbench.configure'), desc: t('workbench.configure_desc') },
    { id: 'me3', icon: 'M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5', title: t('workbench.tools'), desc: t('workbench.tools_desc') },
    { id: 'mods', icon: 'm12 3 9 5-9 5-9-5Z M3 12l9 5 9-5 M3 16l9 5 9-5', title: t('workbench.mods'), desc: t('workbench.mods_desc') },
  ]
  return (
    <div className="home-workspace w-full space-y-8">
      <section className="home-hero p-6 md:p-8 space-y-6">
        <div className="text-[11px] font-semibold tracking-widest text-blue">NMODM / MOD ENGINE 3</div>
        <div className="space-y-3 max-w-2xl">
          <h1 className="text-3xl font-bold text-text tracking-tight">{t('common:games.nightreign')}</h1>
          <p className="text-sm leading-relaxed text-subtext0">{t('workbench.description')}</p>
        </div>
        <div className="flex flex-wrap gap-3">
          <button onClick={() => onNavigate('mods')} className="btn-primary px-5 py-3 text-sm">{t('workbench.manage_mods')}</button>
          <button onClick={() => onNavigate('quicklaunch')} className="btn-secondary px-5 py-3 text-sm">{t('workbench.launch_presets')}</button>
        </div>
        <div className="home-path pt-5 text-xs text-subtext0 space-y-2">
          <p className="font-medium text-text">{gamePath ? t('workbench.path_configured') : t('workbench.path_missing')}</p>
          <p className="break-all">{gamePath || t('workbench.path_hint')}</p>
        </div>
      </section>
      {!gamePath && <section className="space-y-3">
        <h2 className="text-sm font-semibold text-text">{t('workbench.workflow')}</h2>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          {steps.map((step, index) => (
            <button key={step.id} onClick={() => onNavigate(step.id)} className="feature-card p-5 text-left group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue hover:border-blue/30 transition-colors">
              <div className="flex items-center justify-between text-blue mb-3">
                <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={step.icon} /></svg>
                <span className="font-mono text-[11px] text-subtext1">0{index + 1}</span>
              </div>
              <h3 className="text-sm font-semibold text-text mb-2">{step.title}<span aria-hidden="true" className="float-right text-subtext1 group-hover:text-blue">→</span></h3>
              <p className="text-xs leading-relaxed text-subtext0">{step.desc}</p>
            </button>
          ))}
        </div>
      </section>}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        <section className="py-2 space-y-3">
          <h2 className="text-sm font-semibold text-text">{t('workbench.utilities')}</h2>
          <p className="text-xs leading-relaxed text-subtext0">{t('workbench.utilities_desc')}</p>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => onNavigate('vlan')} className="btn-secondary px-3 py-2 text-xs">{t('workbench.network')}</button>
            <button onClick={() => onNavigate('misc')} className="btn-secondary px-3 py-2 text-xs">{t('workbench.save_tools')}</button>
            <button onClick={onCleanup} className="btn-secondary px-3 py-2 text-xs">{t('cleanup_btn', '一键清理')}</button>
          </div>
          {statusMessage && <div role="status" className="rounded-lg border border-yellow/20 bg-yellow/5 p-3 text-xs text-yellow whitespace-pre-wrap break-words">{statusMessage}</div>}
        </section>
        <section className="py-2 space-y-2">
          <h2 className="text-xs font-semibold text-subtext1">{t('workbench.compatibility')}</h2>
          <p className="text-xs leading-relaxed text-subtext0">{t('workbench.compatibility_desc')}</p>
          <a href={PROJECT_REPOSITORY_URL} target="_blank" rel="noopener noreferrer" className="inline-flex text-xs text-blue underline underline-offset-4 hover:text-lavender">{t('workbench.repository')} ↗</a>
        </section>
      </div>
    </div>
  )
}
