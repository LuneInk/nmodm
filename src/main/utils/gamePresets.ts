import { MAX_PROFILE_TEXT_BYTES, readProfileText } from './boundedText'
import { orderedMods } from './modOrder'
import { createModPathInspector } from './modPathAccess'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { currentGameId } from './gameContext'
import { getGameWorkspaceDir, getModsDir, getDefaultModsDir } from './paths'
import { presetMatchesActiveProfile, type PresetDraft } from '../../shared/gamePresets'
import { readGameModsState, renderGameProfile, saveGameMods } from './gameProfile'
import { writeFileAtomically } from './configFiles'
import { scanModsDirectory } from './modManager'

type ModState = Awaited<ReturnType<typeof readGameModsState>>
interface Preset {
  version: 1
  modsRoot?: string
  gameId: ReturnType<typeof currentGameId>
  id: string
  name: string
  description?: string
  createdAt: string
  state: ModState
}
const directory = () => {
  if (currentGameId() === 'nightreign') throw new Error('Use Nightreign presets for this game')
  return path.join(getGameWorkspaceDir(), 'presets')
}
const file = (id: unknown) => {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
    throw new Error('Invalid preset ID')
  return path.join(directory(), `${id}.json`)
}
function sameDirectory(preset: Preset) {
  return (
    path.resolve(preset.modsRoot || getDefaultModsDir()).toLowerCase() === path.resolve(getModsDir()).toLowerCase()
  )
}
const summary = (preset: Preset) => ({
  modsRoot: preset.modsRoot || getDefaultModsDir(),
  differentRoot: !sameDirectory(preset),
  id: preset.id,
  name: preset.name,
  description: preset.description || '',
  createdAt: preset.createdAt,
  packages: preset.state.packages.filter((p) => p.enabled).length,
  natives: preset.state.natives.filter((p) => p.enabled).length,
})
async function read(id: unknown, listing = false): Promise<Preset> {
  const target = file(id)
  await (
    await createModPathInspector()
  )(target)
  const preset = JSON.parse((await readProfileText(target)).replace(/^\uFEFF/, '')) as Preset
  if (
    preset.version !== 1 ||
    preset.gameId !== currentGameId() ||
    preset.id !== id ||
    typeof preset.name !== 'string' ||
    typeof preset.createdAt !== 'string'
  )
    throw new Error('Invalid preset; original file preserved')
  if (typeof preset.description !== 'string' && preset.description !== undefined)
    throw Error('Invalid preset description')
  if (preset.modsRoot !== undefined && typeof preset.modsRoot !== 'string') throw Error('Invalid preset path')
  if (!listing && !sameDirectory(preset))
    throw Error(
      'This preset uses a different Mods directory. Switch profiles first / 请先切换到预设对应的 Mod 目录'
    )
  renderGameProfile(preset.state)
  return preset
}
export async function listGamePresets() {
  await (
    await createModPathInspector()
  )(directory())
  await fs.ensureDir(directory())
  const result = []
  for (const name of await fs.readdir(directory())) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -5)
    try {
      file(id)
    } catch {
      continue
    }
    try {
      result.push(summary(await read(id, true)))
    } catch {
      result.push({ id, name, createdAt: '', packages: 0, natives: 0, unreadable: true })
    }
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}
async function write(preset: Preset) {
  const destination = file(preset.id),
    data = JSON.stringify(preset, null, 2)
  await (
    await createModPathInspector()
  )(destination)
  if (Buffer.byteLength(data, 'utf8') > MAX_PROFILE_TEXT_BYTES) throw Error('Preset too large / 预设超过 2 MiB')
  await writeFileAtomically(destination, data)
}
export async function saveGamePreset(name: unknown) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\x00-\x1f]/.test(name))
    throw new Error('Preset name must contain 1–80 characters')
  const preset: Preset = {
    version: 1,
    modsRoot: getModsDir() === getDefaultModsDir() ? undefined : getModsDir(),
    gameId: currentGameId(),
    id: randomUUID(),
    name: name.trim(),
    createdAt: new Date().toISOString(),
    state: await readGameModsState(),
  }
  await write(preset)
  return summary(preset)
}
export async function applyGamePreset(id: unknown) {
  const preset = await read(id)
  const current = await scanModsDirectory()
  const packages = [
    ...preset.state.packages,
    ...current.packages
      .filter(
        (p) =>
          !preset.state.packages.some((saved) => saved.source === p.source && saved.isExternal === p.isExternal)
      )
      .map((p) => ({ ...p, enabled: false })),
  ]
  const natives = [
    ...preset.state.natives,
    ...current.natives
      .filter(
        (n) => !preset.state.natives.some((saved) => saved.path === n.path && saved.isExternal === n.isExternal)
      )
      .map((n) => ({ ...n, enabled: false })),
  ]
  await saveGameMods(packages, natives)
}
export async function deleteGamePreset(id: unknown) {
  await read(id)
  await fs.unlink(file(id))
}

export async function getPresetEditor(id: unknown): Promise<PresetDraft> {
  const inspect = await createModPathInspector()
  directory()
  const saved = id == null ? null : await read(id)
  const inventory = await scanModsDirectory()
  const state: ModState = saved ? structuredClone(saved.state) : { packages: [], natives: [] }
  state.packages.push(
    ...inventory.packages
      .filter((p) => !state.packages.some((s) => s.source === p.source && s.isExternal === p.isExternal))
      .map((p) => ({ ...p, enabled: false }))
  )
  state.natives.push(
    ...inventory.natives
      .filter((n) => !state.natives.some((s) => s.path === n.path && s.isExternal === n.isExternal))
      .map((n) => ({ ...n, enabled: false }))
  )
  for (const item of [
    ...state.packages.map((p) => ({ item: p, location: p.source, folder: true })),
    ...state.natives.map((n) => ({ item: n, location: n.path, folder: false })),
  ]) {
    if (!item.item.enabled && item.item.isExternal) {
      item.item.missing = undefined
      continue
    }
    const target = item.item.isExternal ? item.location : path.join(getModsDir(), item.location)
    const stat = await inspect(target).catch(() => null)
    item.item.missing = !stat || (item.folder ? !stat.isDirectory() : !stat.isFile())
  }
  return {
    id: saved?.id || null,
    name: saved?.name || '',
    description: saved?.description || '',
    state,
    matchesActiveProfile: !!saved && presetMatchesActiveProfile(saved.state, await readGameModsState()),
  }
}

export async function writePresetDraft(input: unknown) {
  directory()
  const draft = input as PresetDraft
  if (
    !draft ||
    typeof draft.name !== 'string' ||
    !draft.name.trim() ||
    draft.name.trim().length > 80 ||
    /[\x00-\x1f]/.test(draft.name)
  )
    throw new Error('Preset name must contain 1–80 characters')
  if (typeof draft.description !== 'string' || draft.description.length > 2000)
    throw new Error('Invalid preset description')
  renderGameProfile(draft.state)
  orderedMods(draft.state.packages)
  orderedMods(draft.state.natives)
  const packageIds = draft.state.packages.filter((p) => p.enabled).map((p) => p.id)
  const nativeIds = draft.state.natives.filter((n) => n.enabled).map((n) => path.basename(n.path).toLowerCase())
  if (new Set(packageIds).size !== packageIds.length || new Set(nativeIds).size !== nativeIds.length)
    throw new Error('Duplicate Mod or DLL identifiers')
  const previous = draft.id == null ? null : await read(draft.id)
  const clean = <T extends { missing?: boolean }>(item: T) => {
    const { missing: _missing, ...data } = item
    return data
  }
  const preset: Preset = {
    version: 1,
    modsRoot: getModsDir() === getDefaultModsDir() ? undefined : getModsDir(),
    gameId: currentGameId(),
    id: previous?.id || randomUUID(),
    createdAt: previous?.createdAt || new Date().toISOString(),
    name: draft.name.trim(),
    description: draft.description.trim(),
    state: { packages: draft.state.packages.map(clean), natives: draft.state.natives.map(clean) },
  }
  await write(preset)
  return summary(preset)
}

export async function validatePresetLaunch(id: unknown) {
  const draft = await getPresetEditor(id)
  const missing = [
    ...draft.state.packages.filter((p) => p.enabled && p.missing).map((p) => p.source),
    ...draft.state.natives.filter((n) => n.enabled && n.missing && !n.optional).map((n) => n.path),
  ]
  if (missing.length) throw new Error(`Missing preset dependencies: ${missing.join(', ')}`)
  return draft.name
}
