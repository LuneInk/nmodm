import { useTranslation } from 'react-i18next'
import type { GameId } from '../../../shared/games'
import type { DiagnosticReport } from '../../../shared/diagnostics'
import { readableError, useUI } from '../components/UI'
import { nativeDesktop } from '../platform'
import { invoke } from './useManager'

interface LaunchReview {
  token: string
  report: DiagnosticReport
  game: string
  profile: string
  label?: string
}

export function notifyLaunch(ui: Pick<ReturnType<typeof useUI>, 'toast'>, summary: string, warning?: string) {
  // Toast messages replace one another. A second success must not erase
  // a backup retention warning or a failed write of the launch baseline.
  if (!warning) return ui.toast(summary)
  ui.toast([summary, ...warning.split('\n').map(readableError)].join(' · '), 'warn')
}

/** Review the exact on-disk inputs at click time. No paths, commands, DLLs,
 * or engine flags are supplied by the renderer. */
export function useLaunch(game: GameId) {
  const { t, i18n } = useTranslation('desk')
  const ui = useUI()
  return async (profileId?: string, preset?: { id: string; revision?: string }) => {
    let token: string | undefined
    if (nativeDesktop) {
      if (!profileId) throw Error(t('retry'))
      const result = await invoke<LaunchReview>(game, 'game:launch-review', profileId, preset ?? null)
      const { report } = result
      const lang = i18n.language.startsWith('en') ? 'en' : 'zh'
      const issues = report.issues.filter((issue) => issue.severity !== 'info')
      if (!report.ok) {
        const errors = issues.filter((issue) => issue.severity === 'error')
        throw Error(
          errors
            .map((issue) => issue[lang])
            .slice(0, 6)
            .join('\n') || t('home.checkFailed'),
        )
      }
      token = result.token
      if (issues.length || preset) {
        const summary = [result.game, result.label || result.profile || t('default'), report.engine.toUpperCase()].join(
          ' · ',
        )
        const detail = [summary, preset && t('temporaryPreset'), ...issues.map((issue) => issue[lang])]
          .filter(Boolean)
          .join('\n')
        const accepted = await ui.ask({
          title: issues.length ? t('checkWarnings', { count: issues.length }) : t('home.LAUNCH'),
          detail,
          confirm: t('home.LAUNCH'),
          danger: !!issues.length,
        })
        if (!accepted) {
          await invoke(game, 'game:launch-cancel', token)
          return false
        }
      }
    }
    window.dispatchEvent(new Event('show-launch-log'))
    try {
      const args = nativeDesktop ? [profileId, token] : []
      const info = await invoke<{ warning?: string } | undefined>(game, 'game:launch', ...args)
      notifyLaunch(ui, t('home.prepared'), info?.warning)
      return true
    } finally {
      window.dispatchEvent(new Event('refresh-launch-log'))
    }
  }
}
