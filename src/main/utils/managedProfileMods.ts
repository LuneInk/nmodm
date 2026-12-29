import { checkedProfileText, readProfileText } from './boundedText'
import * as path from 'node:path'
import type { ModPackage, ModNative } from './modManager'
import { currentGameId } from './gameContext'
import { getMe3ConfigTomlPath, getModsDir } from './paths'
import { parseProfile, stringifyProfile, type ProfileDocument } from './profileCodec'
import { replaceFiles } from './fileTransaction'
import { nativeInitializer } from '../../shared/nativeInitializer'

const key = (file: string) => path.resolve(file).toLowerCase()
function uiPath(location: string, profile: string) {
  const absolute = path.resolve(path.dirname(profile), location)
  const relative = path.relative(getModsDir(), absolute)
  const internal = !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  return { location: internal ? relative.replace(/\\/g, '/') : absolute, isExternal: !internal }
}
export function resolveManagedMod(location: string, external: boolean): string {
  if (typeof location !== 'string' || !location || /[\x00-\x1f]/.test(location)) throw new Error('Invalid Mod path')
  if (external) {
    if (!path.isAbsolute(location)) throw new Error('External Mod path must be absolute')
    return path.resolve(location)
  }
  const parts = location.replace(/\\/g, '/').split('/')
  if (path.isAbsolute(location) || location.includes(':') || parts.some(p => !p || p === '.' || p === '..')) throw new Error('Mod path escapes the game directory')
  return path.resolve(getModsDir(), location)
}
export async function readManagedDocument(): Promise<ProfileDocument> {
  return parseProfile(await readProfileText(getMe3ConfigTomlPath()), currentGameId())
}
/** Caller holds the data lock. Keep advanced options in the TOML document. */
export async function readManagedMods(): Promise<{ packages: ModPackage[]; natives: ModNative[] }> {
  const profile = getMe3ConfigTomlPath(), document = await readManagedDocument()
  const rules = (entry: any) => ({ loadAfter: entry.load_after, loadBefore: entry.load_before, comment: typeof entry.comment === 'string' ? entry.comment : undefined })
  return {
    packages: (document.packages || []).map((entry: any) => {
      const location = uiPath(entry.path, profile)
      return { id: entry.id || path.resolve(path.dirname(profile), entry.path), source: location.location, isExternal: location.isExternal, enabled: entry.enabled !== false, ...rules(entry) }
    }),
    natives: (document.natives || []).map((entry: any) => {
      const location = uiPath(entry.path, profile)
      return { path: location.location, isExternal: location.isExternal, enabled: entry.enabled !== false, optional: entry.optional, loadEarly: entry.load_early, initializer: entry.initializer?.function, initializerDelayMs: entry.initializer?.delay?.ms, finalizer: entry.finalizer, ...rules(entry) }
    }),
  }
}
export async function saveManagedMods(packages: ModPackage[], natives: ModNative[]): Promise<void> {
  if (!Array.isArray(packages) || !Array.isArray(natives)) throw new Error('Invalid Mod state')
  const profile = getMe3ConfigTomlPath(), base = path.dirname(profile), document = await readManagedDocument()
  const merge = (item: ModPackage | ModNative, previous: any[]) => {
    if (!item || typeof item.enabled !== 'boolean' || typeof item.isExternal !== 'boolean') throw new Error('Invalid Mod entry')
    const location = resolveManagedMod('source' in item ? item.source : item.path, item.isExternal)
    const old = previous.find(entry => key(path.resolve(base, entry.path)) === key(location) && (!('source' in item) || !entry.id || entry.id === item.id))
    const entry = { ...old, path: path.relative(base, location).replace(/\\/g, '/') || '.', enabled: item.enabled }
    for (const [field, value] of [['load_after', item.loadAfter], ['load_before', item.loadBefore]] as const) {
      if (value === undefined) delete entry[field]
      else {
        if (!Array.isArray(value)) throw new Error('Invalid load dependency')
        entry[field] = value.map(dep => ({ optional: false, ...dep }))
      }
    }
    if (item.comment !== undefined) entry.comment = item.comment
    if ('source' in item) {
      if (typeof item.id !== 'string' || !item.id) throw new Error('Invalid package ID')
      if (!old || old.id) entry.id = item.id
    } else {
      for (const [field, value] of [['optional', item.optional], ['load_early', item.loadEarly], ['finalizer', item.finalizer]] as const) {
        if (value !== undefined) entry[field] = value
        else delete entry[field]
      }
      const initializer = nativeInitializer(item)
      if (initializer !== undefined) entry.initializer = initializer
      else delete entry.initializer
    }
    return entry
  }
  document.packages = packages.map(item => merge(item, document.packages || []))
  document.natives = natives.map(item => merge(item, document.natives || []))
  const content = checkedProfileText(stringifyProfile(document))
  parseProfile(content, currentGameId())
  await replaceFiles([{ file: profile, data: content }])
}
