import * as fs from 'fs-extra'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import {
  getModsDir,
  getMe3ConfigTomlPath,
  getModsStatePath,
  getCurrentMe3ConfigPath,
  hasManagedProfile,
} from './paths'
import { currentGameId } from './gameContext'
import { readProfileText } from './boundedText'
import { createModPathInspector } from './modPathAccess'

/** Include profile identity even when two files have identical contents. */
export async function modRevision() {
  const digest = createHash('sha256').update(getModsDir())
  const files = [getMe3ConfigTomlPath()]
  if (!hasManagedProfile()) {
    files.push(getModsStatePath(), path.join(getModsDir(), 'external_mods.json'))
    if (currentGameId() === 'nightreign') files.push(getCurrentMe3ConfigPath())
  }
  const inspect = await createModPathInspector()
  for (const file of files) {
    digest.update('\0' + file + '\0')
    if (await inspect(file)) digest.update('1' + (await readProfileText(file)))
    else digest.update('0')
  }
  return digest.digest('hex')
}
export async function assertRevision(expected: unknown) {
  if (expected !== undefined && expected !== (await modRevision())) {
    throw Error('Profile changed. Reload before saving / 配置已变更，请先刷新再保存')
  }
}
export async function inventoryStamp() {
  const root = getModsDir(),
    digest = createHash('sha256').update(await modRevision())
  const inspect = await createModPathInspector()
  if ((await inspect(root))?.isDirectory()) {
    const entries = (await fs.readdir(root, { withFileTypes: true })).filter(
      (e) => !e.name.startsWith('.') && !e.isSymbolicLink()
    )
    for (const entry of entries) {
      const stat = await fs.lstat(path.join(root, entry.name)).catch(() => null)
      digest.update(JSON.stringify([entry.name, stat?.size, stat?.mtimeMs]))
    }
  }
  return digest.digest('hex')
}
