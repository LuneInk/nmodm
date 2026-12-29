import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { CircleAlert } from 'lucide-react'
import type { DiagnosticTarget, DiagnosticTrial, DiagnosticInvoke } from '../../../shared/diagnostics'
import { invoke, type PageProps } from '../hooks/useManager'
import { useGameWorkspace } from '../hooks/useGameWorkspace'
import { notifyLaunch } from '../hooks/useLaunch'
import { Busy, Button, EmptyState, readableError, useUI } from '../components/UI'
import DiagnosticsPanel from '../components/diagnostics/DiagnosticsPanel'

export default function NativeToolsPage({ gameId, graphKind, onNavigate, onBusyChange }: PageProps) {
  const { t } = useTranslation('desk')
  const { workspace, error, refresh } = useGameWorkspace(gameId)
  const ui = useUI()
  const id = workspace?.profileId
  const check = useCallback<DiagnosticInvoke>(
    (action, payload) => invoke(gameId, 'game:diagnostics', id, action, payload),
    [gameId, id],
  )
  const trial = useCallback(
    async (selection: DiagnosticTrial) => {
      window.dispatchEvent(new Event('show-launch-log'))
      try {
        const info = await invoke<{ warning?: string }>(gameId, 'game:trial', id, selection)
        notifyLaunch(ui, t('home.prepared'), info?.warning)
      } finally {
        window.dispatchEvent(new Event('refresh-launch-log'))
      }
    },
    [gameId, id, t, ui],
  )
  const fix = (target: DiagnosticTarget) => {
    if (target === 'none') return
    if (target === 'backup') return onNavigate(gameId === 'nightreign' ? 'misc' : 'profiles')
    if (target === 'launch') return onNavigate('mods', { gameSetup: true })
    if (target === 'engines') return onNavigate('mods', { focusEngine: true })
    return onNavigate(target)
  }
  if (error)
    return (
      <EmptyState icon={CircleAlert} title={t('failed')} detail={readableError(error)}>
        <Button onClick={refresh}>{t('retry')}</Button>
      </EmptyState>
    )
  if (!workspace || !id) return <Busy />
  return (
    <DiagnosticsPanel
      gameId={gameId}
      initialKind={graphKind}
      profileId={id}
      profileName={workspace.profileName}
      invoke={check}
      onTrial={trial}
      onFix={fix}
      onBusyChange={onBusyChange}
    />
  )
}
