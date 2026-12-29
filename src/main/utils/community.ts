import * as path from 'node:path'
import { createHash } from 'node:crypto'
import * as fs from 'fs-extra'
import { gameDefinition } from '../../shared/games'
import { currentGameId } from './gameContext'
import { getHttpsJson, downloadHttpsFile } from './boundedHttps'
import { getGameWorkspaceDir } from './paths'
import { createModPathInspector } from './modPathAccess'
import { importDocument, type ImportChoice } from './profileBundles'
import { progress } from './managerJobs'

const repo = 'me3-manager/me3-profiles'
export const communityURL = 'https://github.com/' + repo
const headers = { 'User-Agent': 'Nmodm', Accept: 'application/vnd.github+json' }
interface Entry {
  name: string
  file: string
  blob: string
  size: number
  script: boolean
}
interface Cache {
  revision: string
  time: number
  entries: Entry[]
}
const pages = new Map<string, Cache>()
export function communityEntries(tree: any, game: string): Cache {
  const prefix = 'contents/' + game + '/'
  if (!/^[a-f0-9]{40}$/.test(tree?.sha) || !Array.isArray(tree.tree) || tree.truncated)
    throw Error('Community catalog unavailable')
  const entries: Entry[] = []
  for (const item of tree.tree) {
    if (
      item?.type !== 'blob' ||
      !/^[a-f0-9]{40}$/.test(item.sha) ||
      (item.mode !== undefined && !['100644', '100755'].includes(item.mode)) ||
      typeof item.path !== 'string' ||
      !item.path.startsWith(prefix) ||
      !/\.me3$/i.test(item.path) ||
      !Number.isInteger(item.size) ||
      item.size <= 0 ||
      item.size > 2 * 1024 * 1024 ||
      /[\\\x00-\x1f]/.test(item.path) ||
      item.path.split('/').some((part: string) => !part || part.startsWith('.'))
    )
      continue
    const folder = path.posix.dirname(item.path)
    const script =
      folder !== prefix.slice(0, -1) &&
      tree.tree.some(
        (f: any) => typeof f?.path === 'string' && f.path.startsWith(folder + '/') && /\.py$/i.test(f.path)
      )
    entries.push({
      file: item.path,
      blob: item.sha,
      name: path.posix.parse(item.path).name.slice(0, 150),
      size: item.size,
      script,
    })
    if (entries.length >= 300) break
  }
  return { revision: tree.sha, time: Date.now(), entries }
}
export async function communityCatalog(refresh = false) {
  const game = gameDefinition(currentGameId()).profileGame
  const saved = pages.get(game)
  if (!refresh && saved && Date.now() - saved.time < 600000) return saved
  try {
    const tree = await getHttpsJson(
      'https://api.github.com/repos/' + repo + '/git/trees/main?recursive=1',
      10000,
      headers
    )
    const catalog = communityEntries(tree, game)
    pages.set(game, catalog)
    return catalog
  } catch (error) {
    if (saved) return { ...saved, stale: true }
    throw error
  }
}
export async function importCommunity(file: unknown, revision: unknown, choose: ImportChoice) {
  const current = pages.get(gameDefinition(currentGameId()).profileGame)
  const item = current?.entries.find((e) => e.file === file)
  if (!current || current.revision !== revision || !item)
    throw Error('Refresh the community list first / 请刷新社区列表')
  // Address the exact blob from the catalog. A second DNS host and branch resolution
  // are unnecessary, including when the file name contains spaces or a plus sign.
  const url = 'https://api.github.com/repos/' + repo + '/git/blobs/' + item.blob
  const workspace = getGameWorkspaceDir()
  await (
    await createModPathInspector()
  )(workspace)
  await fs.ensureDir(workspace)
  const staging = await fs.mkdtemp(path.join(workspace, '.community-'))
  try {
    progress('download', item.name)
    const local = path.join(staging, 'community.me3')
    await downloadHttpsFile(url, local, item.size, 15000, { ...headers, Accept: 'application/vnd.github.raw+json' })
    const bytes = await fs.readFile(local)
    const blob = createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex')
    if (bytes.length !== item.size || blob !== item.blob)
      throw Error('Profile content differs from catalog / 方案内容与社区列表不符，请刷新后重试')
    return await importDocument(
      local,
      item.name,
      (plan) => choose({ ...plan, script: plan.script || item.script }),
      true
    )
  } finally {
    await fs.remove(staging).catch(() => {})
  }
}
