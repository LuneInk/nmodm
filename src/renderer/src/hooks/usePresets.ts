import type { GameWorkspace } from '../../../shared/gameApi'
import type { EngineStatus } from '../../../shared/engines'
import { nativeDesktop } from '../platform'
import { useLaunch } from './useLaunch'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { readableError, useUI } from '../components/UI'
import { invoke, manager, useLeaveGuard, useOperation, type PageProps } from './useManager'
import { useGameWorkspace } from './useGameWorkspace'
import { legacyEditor, legacySummary, splitFlags, type State, type Draft, type RecordInfo } from '../utils/presetDraft'
import type { LaunchPreset } from '../types'

function check<T extends { success: boolean; error?: string }>(result: T): T {
  if (!result.success) throw Error(result.error || 'Operation failed')
  return result
}
export async function readPresets(gameId: PageProps['gameId']) {
  const legacy = gameId === 'nightreign'
  const scan = legacy ? check(await window.electronAPI.scanPresets()) : null
  const presets: LaunchPreset[] = scan?.presets ?? []
  const rows = legacy ? presets.map(legacySummary) : await invoke<RecordInfo[]>(gameId, 'game:presets-list')
  return { presets, rows, warnings: scan?.errors ?? [] }
}

export function usePresets({ gameId, onBusyChange, presetId }: PageProps) {
  const { t } = useTranslation('desk')
  const ui = useUI()
  const { busy, run } = useOperation(onBusyChange)
  const requestLaunch = useLaunch(gameId)
  const legacy = gameId === 'nightreign'
  const [list, setList] = useState<RecordInfo[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [reading, setReading] = useState(true)
  const [error, setError] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const ticket = useRef(0)
  const workspace = useGameWorkspace(gameId)
  const previous = useRef<Draft | null>(null)
  const dirty = JSON.stringify(draft) !== JSON.stringify(previous.current)
  useLeaveGuard(dirty)
  const call = <T>(method: string, ...data: unknown[]) => invoke<T>(gameId, 'game:presets-' + method, ...data)
  const current = async (): Promise<State> => {
    const { packages, natives } = await manager<State>(gameId, 'inventory')
    return { packages, natives }
  }
  const load = async (pick?: string | null) => {
    const generation = ++ticket.current
    setReading(true)
    setError('')
    try {
      const { presets, rows, warnings } = await readPresets(gameId)
      if (ticket.current !== generation) return false
      setWarnings(warnings)
      setList(rows)
      const row =
        pick === undefined ? rows.find((r) => !r.differentRoot && !r.unreadable) : rows.find((r) => r.id === pick)
      const id = row?.id || null
      const data =
        row?.differentRoot || row?.unreadable
          ? null
          : legacy
            ? legacyEditor(
                presets.find((p) => p.id === id),
                await current(),
              )
            : await call<Draft>('editor', id)
      if (ticket.current !== generation) return false
      setSelected(id)
      previous.current = data
      setDraft(data)
      return true
    } catch (e) {
      if (ticket.current === generation) setError(readableError(e))
      return false
    } finally {
      if (ticket.current === generation) setReading(false)
    }
  }
  useEffect(() => {
    void load(presetId)
    return () => {
      ticket.current++
    }
  }, [gameId, presetId])
  const locked = busy || reading
  const discard = async () =>
    !dirty || ui.ask({ title: t('leave'), detail: t('dirty'), confirm: t('discard'), danger: true })
  const choose = async (id: string | null) => {
    if (locked || !(await discard())) return
    await load(id)
  }
  const patch = (value: Partial<Draft>) => setDraft((d) => d && { ...d, ...value })
  const reset = () => setDraft(previous.current)
  const refresh = async () => {
    if (!locked && (await discard())) {
      workspace.refresh()
      await load(selected)
    }
  }
  const seed = async () => {
    if (!draft || locked || !(await ui.ask({ title: t('pre.seed'), detail: t('pre.seedHint') }))) return
    void run(async () => patch({ state: await current() }))
  }
  const save = async (asNew = false) => {
    if (!draft || locked) return
    const name = asNew
      ? await ui.prompt({
          title: t('common:editor.saveAs'),
          field: t('name'),
          initial: (draft.name.slice(0, 67) + ' · ' + t('common:editor.copy')).trim(),
          limit: 80,
        })
      : draft.name.trim()
    if (!name?.trim()) return
    void run(async () => {
      const id = asNew ? null : draft.id
      const saved = legacy
        ? check(
            await window.electronAPI.savePreset({
              id: id || undefined,
              revision: id ? draft.revision : undefined,
              name: name.trim(),
              description: draft.description,
              filename: asNew ? undefined : draft.filename?.trim() || undefined,
              icon: draft.icon,
              params: draft.arguments === undefined ? undefined : splitFlags(draft.arguments),
              ...draft.state,
            }),
          )
        : await call<{ id: string }>('write', {
            id,
            revision: id ? draft.revision : undefined,
            name: name.trim(),
            description: draft.description,
            state: draft.state,
          })
      if (!saved.id) throw Error(t('failed'))
      return load(saved.id)
    }, t('saved'))
  }
  const target = workspace.workspace?.profileName || t('default')
  const act = async (method: 'delete' | 'apply' | 'launch') => {
    const id = draft?.id
    if (!id || locked || dirty) return
    if (nativeDesktop && method === 'launch') {
      return run(() => requestLaunch(workspace.workspace?.profileId, { id, revision: draft.revision }))
    }
    const remove = method === 'delete'
    if (remove) {
      if (
        !(await ui.ask({
          title: t('common:presets.confirmDelete'),
          detail: draft.name,
          confirm: t('delete'),
          danger: true,
        }))
      )
        return
    }
    return run(
      async () => {
        if (!remove && !legacy) {
          // The profile can change outside the window while the confirmation
          // is open. The preset revision alone only identifies the source.
          const expected = workspace.workspace
          if (!expected) throw Error(workspace.error || t('mod.planChanged'))
          const stamp = () => manager<string>(gameId, 'inventory-stamp')
          const before = await stamp()
          if (
            !(await ui.ask({
              title: t('common:presets.' + method),
              detail: t('pre.replace', { name: draft.name, target }),
              confirm: t('common:presets.' + method),
            }))
          )
            return false
          const current = await invoke<GameWorkspace>(gameId, 'game:workspace')
          if (
            current.profileId !== expected.profileId ||
            current.profilePath !== expected.profilePath ||
            current.modsPath !== expected.modsPath ||
            before !== (await stamp())
          ) {
            workspace.refresh()
            throw Error(t('mod.planChanged'))
          }
          if (nativeDesktop && current.profileId) {
            const selected = await invoke<EngineStatus>(gameId, 'game:engine', current.profileId, { op: 'status' })
            if (selected.packPath) throw Error(t('mod.unlinkPackFirst'))
          }
        }
        if (method === 'launch') window.dispatchEvent(new Event('show-launch-log'))
        try {
          if (legacy)
            check(
              await (remove
                ? window.electronAPI.deletePreset(id, draft.revision)
                : window.electronAPI.launchPreset(id, draft.revision)),
            )
          else await call(method, id, draft.revision)
        } finally {
          if (method === 'launch') window.dispatchEvent(new Event('refresh-launch-log'))
          // Applying the preset can succeed even when process creation fails.
          if (!legacy && !remove) await load(id)
        }
        if (remove) await load()
        return true
      },
      t(method === 'launch' ? 'common:launchLog.submitted' : 'common:presets.done_' + method),
    )
  }
  const launchCurrent = () => void run(() => requestLaunch(workspace.workspace?.profileId))
  return {
    legacy,
    list,
    selected,
    draft,
    reading,
    error,
    warnings,
    dirty,
    locked,
    workspace,
    target,
    choose,
    refresh,
    patch,
    reset,
    seed,
    save,
    act,
    launchCurrent,
  }
}
