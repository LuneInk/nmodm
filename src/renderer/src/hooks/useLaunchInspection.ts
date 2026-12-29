import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { GameWorkspace } from '../../../shared/gameApi'
import type { GameId } from '../../../shared/games'
import type { DiagnosticReport } from '../../../shared/diagnostics'
import type { EngineStatus } from '../../../shared/engines'
import type { ProfileEditor } from '../../../shared/profiles'
import { readableError } from '../components/UI'
import { invoke, manager } from './useManager'
import { nativeDesktop } from '../platform'

interface Check {
  gameId: GameId
  activeId: string
  gamePath: string | null
  snapshot: number
  revision: number
}

type Result = {
  check: Check
  workspace?: GameWorkspace
  engine?: Pick<EngineStatus, 'version' | 'selected'>
  selection?: EngineStatus
  report?: DiagnosticReport
  savefile?: string
  error?: string
}

/** Read the save preference, engine and diagnostic result for one committed
 * inventory revision. No late response can update a different plan. */
export function useLaunchInspection(
  { gameId, activeId, gamePath, snapshot }: Omit<Check, 'revision'>,
  visible: boolean,
) {
  const { t } = useTranslation('desk')
  const [revision, refresh] = useState(0)
  const [result, setResult] = useState<Result>()
  // Compute pending status in render. Deferring this to an effect would open
  // a diagnostic's one-shot engine picker and close it again the next frame.
  const check = useMemo(
    () => ({ gameId, activeId, gamePath, snapshot, revision }),
    [gameId, activeId, gamePath, snapshot, revision],
  )
  useEffect(() => {
    if (!visible || !snapshot || !activeId) return
    let alive = true
    const next: Result = { check }
    const inspect = async () => {
      const workspace = await invoke<GameWorkspace>(gameId, 'game:workspace')
      if (!alive) return
      if (workspace.profileId && workspace.profileId !== activeId) throw Error(t('mod.planChanged'))
      next.workspace = workspace
      if (!nativeDesktop) {
        next.engine = await manager<EngineStatus>(gameId, 'me3-status')
        return
      }
      const status = await invoke<EngineStatus>(gameId, 'game:engine', activeId, { op: 'status' })
      if (!alive) return
      next.engine = next.selection = status
      next.report = await invoke<DiagnosticReport>(gameId, 'game:diagnostics', activeId, 'preflight')
    }
    const profile = manager<ProfileEditor>(gameId, 'profile', activeId).then(({ options }) => {
      next.savefile = options.savefile
    })
    void Promise.allSettled([inspect(), profile]).then((outcomes) => {
      if (!alive) return
      const failure = outcomes.find((item): item is PromiseRejectedResult => item.status === 'rejected')
      if (failure) next.error = readableError(failure.reason)
      setResult(next)
    })
    return () => {
      alive = false
    }
  }, [gameId, activeId, snapshot, check, visible, t])
  const current = result?.check.gameId === gameId && result.check.activeId === activeId ? result : undefined
  return {
    revision,
    refresh,
    acceptSelection: (selection: EngineStatus) => {
      // The native write has already completed. Never expose the old editable
      // inventory during the follow-up preflight, even for a slow pack.
      setResult({ check, selection, engine: selection, workspace: current?.workspace })
      refresh((value) => value + 1)
    },
    checking: !visible || current?.check !== check,
    workspace: current?.workspace,
    engine: current?.engine,
    selection: current?.selection ?? null,
    report: current?.report,
    savefile: current?.savefile,
    error: current?.error,
  }
}
