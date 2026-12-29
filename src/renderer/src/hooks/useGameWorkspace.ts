import { useCallback, useEffect, useState } from 'react'
import { readableError } from '../components/UI'
import type { GameId } from '../../../shared/games'
import type { GameWorkspace } from '../../../shared/gameApi'

export function useGameWorkspace(gameId: GameId) {
  const [workspace, setWorkspace] = useState<GameWorkspace | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useEffect(() => {
    let alive = true
    setWorkspace(null); setError(''); setLoading(true)
    window.electronAPI.invokeGame(gameId, 'game:workspace', []).then(result => {
      if (!result.success || !result.data) throw new Error(result.error || 'Unable to read the active Profile')
      if (alive) setWorkspace(result.data)
    }).catch(error => { if (alive) setError(readableError(error)) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [gameId, revision])
  return { workspace, error, loading, refresh }
}
