import * as fs from 'fs-extra'
import { createHash } from 'node:crypto'
import * as path from 'node:path'
import { getGameWorkspaceDir, getModsDir } from './paths'
import { currentGameId, runForGame, serializeGameOperation } from './gameContext'
import { nexusAuth } from './nexusAccount'
import { managerSettings } from './managerSettings'
import type { GameId } from '../../shared/games'
import { gameDefinition } from '../../shared/games'
import { nexusMods, nexusId, type NexusFile } from './nexusMods'
import { createModPathInspector } from './modPathAccess'
import { child } from './modFiles'
import { progress } from './managerJobs'
import { replaceFiles, withDataLock } from './fileTransaction'
import { writeFileAtomically } from './configFiles'
import { readProfileText } from './boundedText'

export interface NexusRecord {
  id: string
  domain: string
  version: string
  fileId?: number
  filename?: string
  latest?: string
  checked?: number
  inferred?: boolean
}
const domain = () => gameDefinition(currentGameId()).nexus
const file = (dir: string) => path.join(dir, '.nmodm-nexus.json')
const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 80) : '')
function normalize(value: any): NexusRecord {
  if (value?.domain !== domain()) throw Error('Invalid Nexus game')
  return {
    id: nexusId(value.id, domain()),
    domain: domain(),
    version: text(value.version),
    ...(Number.isSafeInteger(value.fileId) ? { fileId: value.fileId } : {}),
    ...(typeof value.filename === 'string' ? { filename: value.filename.slice(0, 160) } : {}),
    ...(value.latest ? { latest: text(value.latest) } : {}),
    ...(Number.isSafeInteger(value.checked) ? { checked: value.checked } : {}),
    ...(value.inferred === true ? { inferred: true } : {}),
  }
}
export async function nexusRecord(dir: string): Promise<NexusRecord | null> {
  const source = file(dir)
  try {
    const stat = await fs.lstat(source)
    if (!stat.isFile() || stat.size > 8192) return null
    return normalize(JSON.parse(await fs.readFile(source, 'utf8')))
  } catch {
    return null
  }
}
export function inferSource(filename: string): NexusRecord | null {
  const match = path
    .basename(filename)
    .match(/^.+?-(\d{1,9})-(\d[\da-z.-]*?)-(\d{10})(?: \(\d+\))?\.(?:zip|7z|rar)$/i)
  if (!match || match[1].startsWith('0')) return null
  return {
    id: match[1],
    domain: domain(),
    version: match[2].replace(/-/g, '.').slice(0, 80),
    inferred: true,
    filename: path.basename(filename).slice(0, 160),
  }
}
export async function stageRecord(incoming: string, source: string, previous: string | null, linked?: NexusRecord) {
  const metadata = file(incoming)
  const existing = await fs.lstat(metadata).catch(() => null)
  if (existing && !existing.isFile()) throw Error('Invalid Mod metadata')
  if (existing) await fs.unlink(metadata)
  const old = previous ? await nexusRecord(previous) : null
  const detected = inferSource(source)
  const entry =
    linked ||
    (old && (!detected || old.id !== detected.id) ? { domain: old.domain, id: old.id, version: '' } : detected)
  if (entry) await fs.writeJson(metadata, normalize(entry), { flag: 'wx' })
}
export async function linkSource(name: string, id: unknown, version: unknown) {
  const dir = child(getModsDir(), name)
  if (!(await (await createModPathInspector())(dir))?.isDirectory()) throw Error('Missing Mod')
  const record = id ? normalize({ id, version, domain: domain() }) : null
  const existing = await (await createModPathInspector())(file(dir))
  if (existing && !existing.isFile()) throw Error('Invalid Mod metadata')
  await withDataLock(() => replaceFiles([{ file: file(dir), data: record ? JSON.stringify(record) : null }]))
  return record
}
type StartupCheck = { root: string; enabled: () => Promise<boolean> }
export async function checkUpdates(
  installed: Array<{ name: string; nexus?: NexusRecord }>,
  key: string,
  automatic = false,
  startup?: StartupCheck
) {
  const candidates = installed.filter(
    (item) =>
      item.nexus && !(automatic && (item.nexus.inferred || (item.nexus.checked || 0) > Date.now() - 3600000))
  )
  const versions = new Map<string, string>()
  const failed: string[] = [],
    changed: string[] = []
  let checked = 0
  for (const [index, item] of candidates.entries()) {
    if (startup && (!(await startup.enabled()) || getModsDir() !== startup.root)) break
    progress('check', item.name, index, candidates.length)
    const ref = item.nexus!
    try {
      let version = versions.get(ref.id)
      if (!version) {
        const [result] = await nexusMods(domain(), ref.id, key)
        if (!result || !result.version || result.id !== ref.id) throw Error('No version supplied')
        version = result.version
        versions.set(ref.id, version)
      }
      const meta = normalize({ ...ref, latest: version, checked: Date.now() })
      const commit = () =>
        withDataLock(async () => {
          if (startup && (getModsDir() !== startup.root || !(await startup.enabled())))
            throw Error('Library changed')
          const target = child(getModsDir(), item.name)
          const inspect = await createModPathInspector()
          if (
            !(await inspect(target))?.isDirectory() ||
            JSON.stringify(await nexusRecord(target)) !== JSON.stringify(ref)
          )
            throw Error('Mod changed')
          await writeFileAtomically(file(target), JSON.stringify(meta))
        })
      // Manual calls already hold the per-game queue. Startup checks release
      // it during every network request so a slow API cannot stall navigation.
      if (startup) await serializeGameOperation(currentGameId(), commit)
      else await commit()
      if (ref.version && version.toLowerCase() !== ref.version.toLowerCase()) changed.push(item.name)
      checked++
    } catch (error: any) {
      failed.push(item.name)
      if (/HTTP (401|403|429)/.test(error.message)) throw error
    }
  }
  progress('check', '', candidates.length, candidates.length)
  return { checked, changed, failed }
}

/** One shallow lookup per visible game, using its active Mod root. Never infer
 * an association from a filename or expose a key to the renderer here. */
export async function checkStartupUpdates(games: readonly GameId[]) {
  const changed: string[] = []
  if (!(await managerSettings()).checkMods) return { changed }
  const key = await nexusAuth().catch(() => null)
  if (!key) return { changed }
  const enabled = async () => (await managerSettings()).checkMods && (await nexusAuth().catch(() => null)) === key
  for (const game of new Set(games)) {
    if (!(await enabled())) break
    try {
      await runForGame(game, async () => {
        const { root, entries } = await serializeGameOperation(game, async () => {
          const root = getModsDir()
          const entries: Array<{ name: string; nexus: NexusRecord }> = []
          const inspect = await createModPathInspector()
          if ((await inspect(root))?.isDirectory()) {
            for (const dir of await fs.readdir(root, { withFileTypes: true })) {
              if (!dir.isDirectory() || dir.name.startsWith('.')) continue
              const record = await nexusRecord(path.join(root, dir.name))
              if (record && !record.inferred) entries.push({ name: dir.name, nexus: record })
            }
          }
          return { root, entries }
        })
        const result = await checkUpdates(entries, key, true, { root, enabled })
        changed.push(...result.changed.map((name) => game + '/' + name))
      })
    } catch (error) {
      // A disconnected disk should not abort the other libraries. Stop
      // immediately on account errors and rate limits.
      if (error instanceof Error && /HTTP (401|403|429)/.test(error.message)) break
    }
  }
  return { changed }
}

interface ManualDownload extends NexusRecord {
  started: number
  filename: string
  root: string
}
const pendingFile = () =>
  path.join(
    getGameWorkspaceDir(),
    'pending-downloads-' +
      createHash('sha256').update(getModsDir().toLowerCase()).digest('hex').slice(0, 16) +
      '.json'
  )
export async function manualDownloads(): Promise<ManualDownload[]> {
  try {
    const rows = JSON.parse(await readProfileText(pendingFile()))
    if (!Array.isArray(rows)) throw Error('Invalid download history')
    return rows
      .slice(0, 100)
      .filter(
        (row) =>
          Number.isSafeInteger(row.started) &&
          typeof row.root === 'string' &&
          typeof row.filename === 'string' &&
          row.started > Date.now() - 7 * 86400000
      )
      .map((row) => ({ ...normalize(row), filename: row.filename, started: row.started, root: row.root }))
      .filter((row) => row.root === getModsDir())
  } catch (error: any) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}
export function matchingDownload(rows: ManualDownload[], name: string, date: number) {
  const normalizeName = (input: string) => input.toLowerCase().replace(/ \(\d+\)(?=\.[^.]+$)/, '')
  return rows.find((row) => normalizeName(row.filename) === normalizeName(name) && date >= row.started - 3000)
}
export async function trackManual(id: string, item: NexusFile) {
  const rows = await manualDownloads()
  const record = {
    ...normalize({ id, domain: domain(), filename: item.name, version: item.version, fileId: item.id }),
    filename: item.name,
    started: Date.now(),
    root: getModsDir(),
  }
  await writeFileAtomically(
    pendingFile(),
    JSON.stringify([record, ...rows.filter((row) => row.filename !== item.name)].slice(0, 100))
  )
}
export async function untrackManual(filename: string) {
  const rows = await manualDownloads()
  await writeFileAtomically(pendingFile(), JSON.stringify(rows.filter((row) => row.filename !== filename)))
}
