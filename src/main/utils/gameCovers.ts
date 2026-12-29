import * as path from 'node:path'
import { opendir, unlink } from 'node:fs/promises'
import { dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import type { GameCover } from '../../shared/gameApi'
import { gameDefinition, type BuiltinGameId, type GameId } from '../../shared/games'
import { artwork, STEAM_COVER_BYTES } from '../../shared/steamArtwork.mts'
import { readBoundedFile } from './boundedText'
import { writeFileAtomically } from './configFiles'
import { COVER_BYTES, decodeCover, invalidCover, resizedJpeg, type CoverImage } from './coverImage'
import { managerSettings } from './managerSettings'
import { createModPathInspector } from './modPathAccess'
import { getUserDataPath } from './paths'
import { steamRoot } from './steamLibrary'

type Inspector = Awaited<ReturnType<typeof createModPathInspector>>
type Found = { source: GameCover['source']; picture: CoverImage }
const customPath = (id: GameId) => path.join(getUserDataPath(), 'Covers', 'custom', id + '.jpg')

async function fromFile(inspect: Inspector, file: string, hero: boolean) {
  const limit = hero ? STEAM_COVER_BYTES : COVER_BYTES
  const stat = await inspect(file)
  if (!stat?.isFile() || stat.size < 33 || stat.size > limit) return null
  const data = await readBoundedFile(file, limit, invalidCover)
  return decodeCover(data, hero)
}

async function fromLibrary(inspect: Inspector, steam: string, id: BuiltinGameId) {
  const root = path.join(steam, 'appcache', 'librarycache')
  const { appId, folder } = artwork[id]
  const dir = path.join(root, appId)
  const candidates = [
    path.join(dir, 'library_hero.jpg'),
    path.join(dir, 'library_hero_2x.jpg'),
    path.join(root, appId + '_library_hero.jpg'),
    path.join(dir, 'library_hero.png'),
    path.join(root, appId + '_library_hero.png'),
  ]
  if (folder) candidates.push(path.join(dir, folder, 'library_hero.jpg'), path.join(dir, folder + '.jpg'))
  for (const file of candidates) {
    const found = await fromFile(inspect, file, true).catch(() => null)
    if (found) return found
  }
  // Some Steam clients use content hashes as filenames. Limit this search to
  // the one requested app, without walking accounts or the rest of the library.
  if (!(await inspect(dir))?.isDirectory()) return null
  let checked = 0
  for await (const entry of await opendir(dir)) {
    if (++checked > 32) break
    const hashedFolder = entry.isDirectory() && /^[a-f0-9]{40}$/i.test(entry.name)
    if (!hashedFolder && (!entry.isFile() || !/^[a-f0-9]{40}\.(?:jpg|png)$/i.test(entry.name))) continue
    const target = path.join(dir, entry.name)
    const files = hashedFolder
      ? ['library_hero.jpg', 'library_hero.png'].map((name) => path.join(target, name))
      : [target]
    for (const file of files) {
      const picture = await fromFile(inspect, file, true).catch(() => null)
      if (picture) return picture
    }
  }
  return null
}

// Multiple visible custom games may share a base game. Share only the pending
// lookup so local Steam library files are rechecked on later visits.
const pending = new Map<string, Promise<Found | null>>()
let registryRoot: Promise<string> | undefined
async function defaultPicture(id: BuiltinGameId, inspect: Inspector) {
  const settings = await managerSettings()
  const key = JSON.stringify([getUserDataPath(), id, settings.steamPath])
  const existing = pending.get(key)
  if (existing) return existing
  const request = (async (): Promise<Found | null> => {
    const steam =
      settings.steamPath ??
      (await (registryRoot ??= steamRoot(settings).finally(() => {
        registryRoot = undefined
      })))
    const local = await fromLibrary(inspect, steam, id).catch(() => null)
    return local ? { source: 'library', picture: local } : null
  })().finally(() => pending.delete(key))
  pending.set(key, request)
  return request
}

export async function readGameCover(target: unknown, thumbnail = false): Promise<GameCover | null> {
  const game = gameDefinition(target)
  const inspect = await createModPathInspector()
  const personal = await fromFile(inspect, customPath(game.id), false).catch(() => null)
  const result: Found | null = personal
    ? { source: 'custom', picture: personal }
    : await defaultPicture(game.baseGame ?? (game.id as BuiltinGameId), inspect)
  if (!result) return null
  const { source, picture } = result
  const data = thumbnail ? resizedJpeg(picture, 360, 144) : picture.bytes
  const mime = thumbnail ? 'image/jpeg' : picture.mime
  return { source, image: 'data:' + mime + ';base64,' + data.toString('base64') }
}

// Mutations stay in the serialized active-game operation. Never change the
// user's original image, Steam's librarycache or another game's override.
export async function changeGameCover(
  window: BrowserWindow | null | undefined,
  target: unknown,
  action: unknown,
  english: boolean
) {
  const game = gameDefinition(target)
  const destination = customPath(game.id)
  const inspect = await createModPathInspector()
  if (action === 'reset') {
    const stat = await inspect(destination)
    if (stat?.isFile()) await unlink(destination)
    return true
  }
  if (action !== 'choose') throw Error('Unknown cover operation')
  const options: OpenDialogOptions = {
    title: english ? 'Choose a game cover' : '选择游戏封面',
    properties: ['openFile'],
    filters: [{ name: 'JPG / PNG', extensions: ['jpg', 'jpeg', 'png'] }],
  }
  const choice = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
  if (choice.canceled || !choice.filePaths[0]) return false
  const file = choice.filePaths[0]
  if (!/\.(?:jpe?g|png)$/i.test(file)) throw Error(invalidCover)
  const selected = await fromFile(inspect, file, false)
  if (!selected) throw Error(invalidCover)
  const jpeg = resizedJpeg(selected, 3840, 2160)
  if (!jpeg.length || jpeg.length > COVER_BYTES) throw Error(invalidCover)
  const current = await inspect(destination)
  if (current && !current.isFile()) throw Error(invalidCover)
  await writeFileAtomically(destination, jpeg)
  return true
}
