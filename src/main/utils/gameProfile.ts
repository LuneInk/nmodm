import * as fs from 'fs-extra'
import { checkedProfileText, readProfileText } from './boundedText'
import * as path from 'node:path'
import { assertRevision } from './modRevision'
import { orderedMods } from './modOrder'
import type { ModPackage, ModNative } from './modManager'
import { currentGameId } from './gameContext'
import { gameDefinition } from '../../shared/games'
import { getModsDir, getModsStatePath, getMe3ConfigTomlPath, hasManagedProfile } from './paths'
import { replaceFiles, withDataLock } from './fileTransaction'
import { readManagedMods, saveManagedMods } from './managedProfileMods'
import { renderNativeInitializer } from '../../shared/nativeInitializer'

interface State { packages: ModPackage[]; natives: ModNative[] }
const quote = (value: string) => JSON.stringify(value)
function modPath(value: string, external: boolean): string {
  if (typeof value !== 'string' || !value || /[\x00-\x1f]/.test(value)) throw new Error('Invalid Mod path')
  if (external) {
    if (!path.isAbsolute(value)) throw new Error('External Mod path must be absolute')
    return value.replace(/\\/g, '/')
  }
  const relative = value.replace(/\\/g, '/')
  if (path.isAbsolute(value) || relative.split('/').some(part => part === '..' || part === '.' || !part) || relative.includes(':')) {
    throw new Error('Mod path escapes the game directory')
  }
  return (gameDefinition(currentGameId()).modsDir || 'Mods') + '/' + relative
}
export function renderGameProfile(state: State, previous?: string): string {
  if (!Array.isArray(state.packages) || !Array.isArray(state.natives)) throw new Error('Invalid game Mod state')
  const legacy = previous?.startsWith('profileVersion = "v1"\nstart_online = false\n\n[[supports]]')
  const policy = gameDefinition(currentGameId()).profileGame === 'eldenring' && !legacy ? 'mem_patch = false\n' : ''
  let result = `profileVersion = "v1"\nstart_online = false\n${policy}\n[[supports]]\ngame = ${quote(gameDefinition(currentGameId()).profileGame)}\n`
  const packageIds = new Set(state.packages.filter(item => item.enabled).map(item => item.id))
  const nativeIds = new Set(state.natives.filter(item => item.enabled).map(item => path.basename(item.path)))
  const writeDeps = (item: ModPackage | ModNative, allowed: Set<string>) => {
    for (const [field, deps] of [['load_after', item.loadAfter], ['load_before', item.loadBefore]] as const) {
      if (deps !== undefined) {
        if (!Array.isArray(deps) || deps.some(d => typeof d.id !== 'string')) throw new Error('Invalid load dependency')
        const enabledDeps = deps.filter(dep => allowed.has(dep.id))
        if (enabledDeps.length) result += `${field} = [${enabledDeps.map(d => `{ id = ${quote(d.id)}, optional = ${d.optional === true} }`).join(', ')}]\n`
      }
    }
  }
  for (const item of state.packages) {
    if (typeof item.id !== 'string' || !item.id || typeof item.enabled !== 'boolean' || typeof item.isExternal !== 'boolean') throw new Error('Invalid package')
    const location = modPath(item.source, item.isExternal)
    if (!item.enabled) continue
    result += `\n[[packages]]\nid = ${quote(item.id)}\npath = ${quote(location)}\n`
    writeDeps(item, packageIds)
  }
  for (const item of state.natives) {
    if (typeof item.enabled !== 'boolean' || typeof item.isExternal !== 'boolean') throw new Error('Invalid native')
    const location = modPath(item.path, item.isExternal)
    if (!item.enabled) continue
    result += `\n[[natives]]\npath = ${quote(location)}\n`
    for (const [key, value] of [['optional', item.optional], ['load_early', item.loadEarly]] as const) {
      if (value !== undefined) {
        if (typeof value !== 'boolean') throw new Error('Invalid DLL option')
        result += `${key} = ${value}\n`
      }
    }
    const initializer = renderNativeInitializer(item)
    if (initializer !== undefined) result += `initializer = ${initializer}\n`
    if (item.finalizer !== undefined) {
      if (typeof item.finalizer !== 'string') throw new Error('Invalid DLL function')
      result += `finalizer = ${quote(item.finalizer)}\n`
    }
    writeDeps(item, nativeIds)
  }
  return checkedProfileText(result)
}
/** Stage 2 owns its default Profile. Imported/edited profiles are preserved for explicit import in stage 3. */
async function readStateUnlocked(): Promise<State> {
  if (hasManagedProfile()) return readManagedMods()
  const data = JSON.parse(await readProfileText(getModsStatePath()))
  const original = await readProfileText(getMe3ConfigTomlPath())
  const expected = renderGameProfile(data, original)
  if (original !== expected) {
    throw new Error('Default Profile was modified outside Nmodm. Original file preserved; import it from the Profiles page to edit it.')
  }
  return data
}
export function readGameModsState(): Promise<State> { return withDataLock(readStateUnlocked) }
export async function validateExternalGameRegistry(): Promise<void> {
  const file = path.join(getModsDir(), 'external_mods.json')
  if (!(await fs.pathExists(file))) return
  const data = await fs.readJson(file)
  for (const key of ['packages', 'natives', 'mod_comments', 'native_comments']) {
    const values = data?.[key]
    if (!values || typeof values !== 'object' || Array.isArray(values) || Object.values(values).some(value => typeof value !== 'string')) throw new Error('Invalid external Mod registry; original file preserved')
  }
}
export async function ensureGameProfile(): Promise<void> {
  await withDataLock(async () => {
    if (hasManagedProfile()) { await readManagedMods(); return }
    if (await fs.pathExists(getModsStatePath()) || await fs.pathExists(getMe3ConfigTomlPath())) {
      await readStateUnlocked()
      return
    }
    const state: State = { packages: [], natives: [] }
    await fs.ensureDir(getModsDir())
    await replaceFiles([
      { file: getModsStatePath(), data: JSON.stringify(state, null, 2) },
      { file: getMe3ConfigTomlPath(), data: renderGameProfile(state) },
    ])
  })
}
export async function saveGameMods(packages: ModPackage[], natives: ModNative[], revision?: unknown): Promise<void> {
  orderedMods(packages)
  orderedMods(natives)
  if (hasManagedProfile()) return withDataLock(async () => { await assertRevision(revision); await saveManagedMods(packages, natives) })
  const data = { packages, natives }
  await withDataLock(async () => {
    await assertRevision(revision)
    await readStateUnlocked()
    const profile = renderGameProfile(data, await readProfileText(getMe3ConfigTomlPath()))
    await validateExternalGameRegistry()
    // External registration and enabled state commit together, without deleting source files.
    const external = {
      packages: Object.fromEntries(packages.filter(p => p.isExternal).map(p => [p.id, p.source])),
      natives: Object.fromEntries(natives.filter(n => n.isExternal).map(n => [path.basename(n.path), n.path])),
      mod_comments: Object.fromEntries(packages.filter(p => p.isExternal).map(p => [p.id, p.comment || ''])),
      native_comments: Object.fromEntries(natives.filter(n => n.isExternal).map(n => [path.basename(n.path), n.comment || ''])),
    }
    await replaceFiles([
      { file: getModsStatePath(), data: checkedProfileText(JSON.stringify(data, null, 2)) },
      { file: path.join(getModsDir(), 'external_mods.json'), data: checkedProfileText(JSON.stringify(external, null, 2)) },
      { file: getMe3ConfigTomlPath(), data: profile },
    ])
  })
}
