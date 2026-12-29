import { useCallback, useEffect, useState } from 'react'
import { readableError } from '../components/UI'
import type { Source } from '../components/library/model'
import type { GameId } from '../../../shared/games'

export interface Inbox {
  folder: string | null
  files: {
    name: string
    size: number
    date: number
    nexus?: Source
    tooLarge?: boolean
    mismatch?: { filename: string; expectedBytes: number }
  }[]
}
const empty: Inbox = { folder: null, files: [] }

export function useDownloads(gameId?: GameId) {
  const [state, setState] = useState<{ id?: GameId; inbox: Inbox; error?: string }>({ inbox: empty })
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((n) => n + 1), [])
  const update = useCallback((inbox: Inbox) => {
    setState({ id: gameId, inbox })
    refresh()
  }, [gameId, refresh])
  useEffect(() => {
    if (!gameId) return
    let alive = true
    let timer: number
    const check = async () => {
      try {
        const result = await window.electronAPI.invokeGame(gameId, 'game:library', ['downloads'])
        if (!result.success) throw Error(result.error)
        if (!alive) return
        setState({ id: gameId, inbox: result.data })
        if (result.data.folder) timer = window.setTimeout(check, 10000)
      } catch (e) {
        if (!alive) return
        setState({ id: gameId, inbox: empty, error: readableError(e) })
        timer = window.setTimeout(check, 30000)
      }
    }
    void check()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [gameId, revision])
  return { inbox: state.id === gameId ? state.inbox : empty, refresh, update, error: state.id === gameId ? state.error : '' }
}
