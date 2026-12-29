import * as fs from 'fs-extra'
import * as path from 'node:path'
import { isLocalPathSyntax } from './modPathAccess'
import type { GameId } from '../../shared/games'

export interface ProfileIndex {
  version: 1
  gameId: GameId
  activeId: string
  profiles: Array<{ id: string; name: string; modsPath?: string }>
}
export function validateProfileId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error('Invalid Profile ID')
}
export function validateProfileName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\x00-\x1f]/.test(name)) throw new Error('Profile name must contain 1–80 characters')
  return name.trim()
}
export const profileIndexPath = (workspace: string) => path.join(workspace, 'profiles', 'index.json')
export function profileFilePath(workspace: string, id: unknown): string {
  validateProfileId(id)
  return path.join(workspace, 'profiles', `${id}.me3`)
}
/** Resolve from the immutable game request, never a mutable global selection/cache. */
export function readProfileIndex(workspace: string, gameId: GameId): ProfileIndex {
  let data: ProfileIndex
  try { data = fs.readJsonSync(profileIndexPath(workspace)) }
  catch (error: any) {
    if (error.code === 'ENOENT') return { version: 1, gameId, activeId: 'default', profiles: [] }
    throw new Error(`Cannot read Profile index; original file preserved: ${error.message}`)
  }
  if (!data || data.version !== 1 || data.gameId !== gameId || !Array.isArray(data.profiles)) throw new Error('Invalid Profile index; original file preserved')
  const ids = new Set<string>()
  for (const item of data.profiles) {
    if (!item) throw new Error('Invalid Profile index')
    validateProfileId(item.id); validateProfileName(item.name)
    if (item.modsPath !== undefined && (!isLocalPathSyntax(item.modsPath) || path.normalize(item.modsPath) !== item.modsPath || path.parse(item.modsPath).root === item.modsPath || /[\x00-\x1f]/.test(item.modsPath))) throw new Error('Invalid profile Mods directory')
    if (ids.has(item.id)) throw new Error('Duplicate Profile ID')
    ids.add(item.id)
  }
  if (data.activeId !== 'default' && !ids.has(data.activeId)) throw new Error('Invalid active Profile; original index preserved')
  return data
}
