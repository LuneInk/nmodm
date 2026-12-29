import * as fs from 'fs-extra'
import * as path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { ProfileSummary } from '../../shared/profiles'
import { randomUUID } from 'node:crypto'
import { getGameWorkspaceDir, getModsDir, getDefaultModsDir } from './paths'
import { createModPathInspector } from './modPathAccess'
import { currentJob, progress } from './managerJobs'
import { child, mergeCandidates } from './modFiles'
import {
  packageFolders,
  containsAssets,
  TYPICAL_MOD_FOLDERS,
  detectModType,
  scanDllFiles,
  loadSavedModsState,
} from './modManager'
import { safeExtractZipDetailed } from './zipUtils'
import { replaceFiles, withDataLock } from './fileTransaction'
import { stageRecord, nexusRecord, matchingDownload, manualDownloads, type NexusRecord } from './nexusTracking'
import { archiveClosed } from './downloadReadiness'
import { modReferenceChanges, modUsers } from './modReferences'
import { writeFileAtomically } from './configFiles'

const MiB = 1024 * 1024
const archivePattern = /\.(zip|7z|rar)$/i
const assetWorkspace = () =>
  getModsDir() === getDefaultModsDir() ? getGameWorkspaceDir() : path.join(getModsDir(), '.nmodm')
const backupRoot = () => path.join(assetWorkspace(), 'mod-backups')
const watchConfig = () => path.join(getGameWorkspaceDir(), 'downloads.json')
type Inspector = Awaited<ReturnType<typeof createModPathInspector>>
export interface InstallPlan {
  source: string
  name: string
  replaces: boolean
  dlls: string[]
  kind: string
  configs?: string[]
  merged?: number
  references?: string[]
  profile?: ProfileSummary
}
export function safeModName(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 140 ||
    /^[. ]|[. ]$|[<>:"/\\|?*\x00-\x1f\ufffd]/.test(value) ||
    /^(list|__pycache__|__proto__|constructor|prototype|con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(
      value
    )
  )
    throw Error('Invalid Mod name')
  return value
}
async function ensureLocal(dir: string, inspect: Inspector) {
  const stat = await inspect(dir)
  if (stat && !stat.isDirectory()) throw Error('Expected a folder')
  if (!stat) await fs.ensureDir(dir)
}
export async function unpack(source: string, destination: string, resources: string | undefined) {
  const job = currentJob()
  progress('extract', path.basename(source))
  if (/\.zip$/i.test(source)) {
    const result = await safeExtractZipDetailed(
      source,
      destination,
      false,
      {
        compressedBytes: 384 * MiB,
        entryBytes: 512 * MiB,
        totalBytes: 1536 * MiB,
        entries: 20000,
        timeoutMs: 120000,
      },
      job
        ? {
            signal: job.controller.signal,
            progress: (done, total) => {
              job.view.done = done
              job.view.total = total
            },
          }
        : undefined
    )
    if (!result.success) throw Error(result.error)
    return
  }
  const script = path.join(resources || path.resolve('resources'), 'mod-archive.cjs')
  const library = resources ? path.join(resources, 'mod-archive') : path.resolve('node_modules/7z-wasm')
  const worker = new Worker(script, { workerData: { source, destination, library } })
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    void worker.terminate()
  }
  job?.controller.signal.addEventListener('abort', cancel, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Extraction timed out')), 120000)
      worker.once('message', (result) => (result.ok ? resolve() : reject(Error(result.error))))
      worker.once('error', reject)
      worker.once('exit', () => reject(Error('Archive worker exited early')))
    })
  } finally {
    clearTimeout(timer)
    job?.controller.signal.removeEventListener('abort', cancel)
    await worker.terminate()
  }
}

async function copyFolder(source: string, destination: string) {
  let count = 0,
    total = 0
  async function visit(from: string, to: string, depth: number) {
    if (depth > 32 || ++count > 20000) throw Error('Too many files or nested folders')
    progress('copy', path.basename(from), count)
    const stat = await fs.lstat(from)
    if (stat.isSymbolicLink()) throw Error('Linked files cannot be installed')
    if (stat.isDirectory()) {
      await fs.mkdir(to)
      for (const name of await fs.readdir(from)) await visit(path.join(from, name), path.join(to, name), depth + 1)
    } else {
      if (!stat.isFile() || stat.size > 512 * MiB || (total += stat.size) > 1536 * MiB)
        throw Error('Mod exceeds copy limits')
      await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL)
    }
  }
  await visit(source, destination, 0)
}

interface InstallOptions {
  choose?: (folders: string[]) => Promise<number>
  merge?: (names: string[]) => Promise<boolean>
  group?: string[]
  importProfile?: (file: string) => Promise<ProfileSummary | null>
  onReady?: (folder: string, plan: InstallPlan) => Promise<void>
  suggestedName?: string
  nexus?: NexusRecord
}
// Recognize an interchange bundle before stripping "mods" as a wrapper. Only
// unwrap a single directory and never promote sample profiles inside normal Mods.
async function bundledProfile(folder: string) {
  for (let depth = 0; depth <= 16; depth++) {
    const entries = (await fs.readdir(folder, { withFileTypes: true })).filter(
      (e) => !e.name.startsWith('.') && e.name !== '__MACOSX'
    )
    const folders = entries.filter((e) => e.isDirectory())
    const files = entries.filter((e) => e.isFile() && !/\.(?:txt|md|png|jpg|url)$/i.test(e.name))
    const profiles = files.filter((e) => /\.me3$/i.test(e.name))
    if (
      profiles.length &&
      (folders.some((e) => /^mods$/i.test(e.name)) || (!folders.length && files.length === profiles.length))
    ) {
      if (profiles.length !== 1) throw Error('Select one .me3 profile / 压缩包中有多个配置方案，请单独选择')
      return child(folder, profiles[0].name)
    }
    if (folders.length !== 1 || files.length || /^mods$/i.test(folders[0].name)) break
    folder = path.join(folder, folders[0].name)
  }
}
async function packageRoot(folder: string, options: InstallOptions): Promise<string | null> {
  // Only normalize inside the disposable staging directory. Never overwrite a sibling.
  for (let depth = 0; depth < 32; depth++) {
    progress('inspect', path.basename(folder))
    const entries = await fs.readdir(folder, { withFileTypes: true })
    const folders = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== '__MACOSX')
    const wrapper = folders.find((e) => /^(mod|mods)$/i.test(e.name))
    if (wrapper) {
      const dir = path.join(folder, wrapper.name)
      if (containsAssets(await fs.readdir(dir, { withFileTypes: true }))) {
        for (const name of await fs.readdir(dir)) {
          if (await fs.pathExists(path.join(folder, name))) throw Error('Conflicting Mod wrapper: ' + name)
          await fs.rename(path.join(dir, name), path.join(folder, name))
        }
        await fs.rmdir(dir)
        continue
      }
    }
    const hasAssets = containsAssets(entries)
    const dlls = scanDllFiles(folder, 'mod')
    const hasOwnDll = dlls.some((f) => f.split('/').length === 2)
    if (hasAssets || hasOwnDll) return folder
    const candidates = folders.filter(
      (e) =>
        detectModType(path.join(folder, e.name)) !== 'unknown' ||
        packageFolders(path.join(folder, e.name), e.name).length
    )
    if (candidates.length > 1) {
      const names = candidates.map((e) => e.name)
      if (!options.choose) throw Error('Multiple variants / 包含多个可选版本，请选择其中一个文件夹')
      const selected = await options.choose(names)
      if (selected === -1) return null
      if (!Number.isInteger(selected) || !names[selected]) throw Error('Invalid Mod choice')
      folder = child(folder, names[selected])
      continue
    }
    if (folders.length === 1 && !entries.some((e) => e.isFile() && !/\.(txt|md|png|jpg|url)$/i.test(e.name))) {
      folder = path.join(folder, folders[0].name)
      continue
    }
    if (dlls.length > 0) return folder
    break
  }
  throw Error('Select a single Mod folder containing game assets or a DLL / 请选择含有游戏资源或 DLL 的 Mod 目录')
}

export const looseAsset = (file: string) =>
  /^(?:regulation\.bin|.+\.(?:dll|dcx|pak|bnd|bhd|bdt|emevd|tpf|hkx))$/i.test(path.basename(file))
async function copyLoose(files: string[], folder: string, inspect: Inspector) {
  if (!files.length || files.length > 500) throw Error('Invalid number of files')
  await fs.mkdir(folder)
  let total = 0
  for (const [index, file] of files.entries()) {
    progress('copy', path.basename(file), index, files.length)
    const meta = await inspect(file)
    if (!meta?.isFile() || !looseAsset(file) || meta.size > 512 * MiB || (total += meta.size) > 1536 * MiB)
      throw Error('Unsupported or oversized loose asset')
    await fs.copyFile(file, child(folder, path.basename(file)), fs.constants.COPYFILE_EXCL)
  }
}
async function saveBackup(name: string, inspect: Inspector) {
  await ensureLocal(backupRoot(), inspect)
  const folder = path.join(backupRoot(), randomUUID())
  await fs.mkdir(folder)
  const to = path.join(folder, name)
  await fs.rename(path.join(getModsDir(), name), to)
  return to
}
async function swap(name: string, incoming: string, updating: boolean, inspect: Inspector) {
  const target = path.join(getModsDir(), name)
  if (!!(await inspect(target)) !== updating) throw Error('Mod changed, please retry')
  const references = updating ? await modReferenceChanges(name, incoming) : []
  progress('commit', name)
  const previous = updating ? await saveBackup(name, inspect) : null
  try {
    await fs.rename(incoming, target)
    try {
      if (references.length) await replaceFiles(references)
    } catch (error) {
      await fs.rename(target, incoming)
      throw error
    }
  } catch (error) {
    if (previous) {
      try {
        await fs.rename(previous, target)
      } catch {
        throw Error('Restore backup manually: ' + previous)
      }
    }
    throw error
  }
}

export async function installMod(
  source: string,
  override: string | undefined,
  confirm: (plan: InstallPlan) => Promise<boolean>,
  resources?: string,
  options: InstallOptions = {}
) {
  const inspect = await createModPathInspector()
  const info = await inspect(source)
  if (!info || (!info.isDirectory() && !info.isFile())) throw Error('Invalid Mod source')
  const dir = getModsDir()
  const workspace = assetWorkspace()
  if (
    info.isDirectory() &&
    [workspace, dir].some((root) => {
      const rel = path.relative(source, root)
      return !rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
    })
  )
    throw Error('Choose a single Mod, not its parent directory')
  await ensureLocal(workspace, inspect)
  await ensureLocal(dir, inspect)
  const staging = await fs.mkdtemp(path.join(workspace, '.install-'))
  try {
    const contents = path.join(staging, 'files')
    if (options.group) await copyLoose(options.group, contents, inspect)
    else if (info.isDirectory()) {
      if (TYPICAL_MOD_FOLDERS.includes(path.basename(source).toLowerCase())) {
        await fs.mkdir(contents)
        await copyFolder(source, path.join(contents, path.basename(source)))
      } else await copyFolder(source, contents)
    } else if (archivePattern.test(source)) await unpack(source, contents, resources)
    else if (looseAsset(source)) await copyLoose([source], contents, inspect)
    else throw Error('Select a folder, game asset, DLL, ZIP, 7z or RAR')
    if (options.importProfile && !options.group && info.isFile() && archivePattern.test(source)) {
      const file = await bundledProfile(contents)
      if (file) {
        if (override) throw Error('Cannot replace a Mod with a profile / 不能用配置方案替换 Mod')
        const profile = await options.importProfile(file)
        if (!profile) return null
        const result: InstallPlan = {
          name: profile.name,
          source,
          profile,
          kind: 'profile',
          replaces: false,
          dlls: [],
        }
        return result
      }
    }
    const incoming = await packageRoot(contents, options)
    if (!incoming) return null
    const base = info.isDirectory() ? path.basename(source) : path.parse(source).name
    const name = safeModName(override ?? options.suggestedName ?? base)
    const destination = path.join(dir, name)
    const existing = await inspect(destination)
    if (existing && (!existing.isDirectory() || installedKind(destination) === 'unknown'))
      throw Error('Destination is not a recognized Mod')
    if (override && !existing) throw Error('Update target is missing')
    const configs = existing ? await mergeCandidates(destination, incoming) : []
    const plan: InstallPlan = {
      name,
      source,
      replaces: !!existing,
      kind: detectModType(incoming),
      dlls: scanDllFiles(incoming, name),
      configs: configs.map((item) => item.name),
      references: existing ? await modUsers(name) : [],
    }
    if (!(await confirm(plan))) return null
    if (configs.length && (await options.merge?.(plan.configs!))) {
      for (const config of configs) await fs.writeFile(child(incoming, config.name), config.data)
      plan.merged = configs.length
    }
    await stageRecord(incoming, source, existing ? destination : null, options.nexus)
    await options.onReady?.(incoming, plan)
    await withDataLock(() => swap(name, incoming, !!existing, inspect))
    return plan
  } finally {
    await fs.remove(staging).catch(() => {})
  }
}

/** Use the same test for nested asset roots in listing and every mutation. */
function installedKind(directory: string) {
  const kind = detectModType(directory)
  if (kind === 'folder' || kind === 'mixed') return kind
  if (packageFolders(directory, path.basename(directory)).length) return kind === 'dll' ? 'mixed' : 'folder'
  return kind
}
export async function installedMods() {
  const inspect = await createModPathInspector()
  const root = getModsDir()
  const installed = []
  if ((await inspect(root))?.isDirectory()) {
    for (const name of await fs.readdir(root)) {
      try {
        safeModName(name)
      } catch {
        continue
      }
      const dir = path.join(root, name)
      if (!(await fs.lstat(dir)).isDirectory()) continue
      const kind = installedKind(dir)
      const nexus = await nexusRecord(dir)
      if (kind !== 'unknown') installed.push({ name, kind, ...(nexus ? { nexus } : {}) })
    }
  }
  const backups = []
  if ((await inspect(backupRoot()))?.isDirectory()) {
    for (const id of await fs.readdir(backupRoot())) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue
      const folder = path.join(backupRoot(), id)
      const stat = await inspect(folder)
      if (!stat?.isDirectory()) continue
      const names = await fs.readdir(folder)
      if (names.length === 1) backups.push({ id, name: safeModName(names[0]), date: stat.mtimeMs })
    }
  }
  return { installed, backups: backups.sort((a, b) => b.date - a.date) }
}

export async function removeInstalled(value: unknown) {
  const name = safeModName(value)
  const inspect = await createModPathInspector()
  const dir = path.join(getModsDir(), name)
  if (!(await inspect(dir))?.isDirectory() || installedKind(dir) === 'unknown') throw Error('Mod not found')
  const { packages, natives } = await loadSavedModsState()
  const inside = (file: string) => {
    const relative = path.relative(dir, path.resolve(getModsDir(), file))
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  }
  if (packages.some((p) => p.enabled && inside(p.source)) || natives.some((n) => n.enabled && inside(n.path))) {
    throw Error('请先在 Mod 管理中禁用此 Mod 及其 DLL / Disable this Mod and its DLLs first')
  }
  return withDataLock(() => saveBackup(name, inspect))
}

export async function restoreInstalled(id: unknown, name: unknown) {
  const item = (await installedMods()).backups.find((b) => b.id === id && b.name === name)
  if (!item) throw Error('Backup not found')
  const inspect = await createModPathInspector()
  const incoming = path.join(backupRoot(), item.id, item.name)
  const target = path.join(getModsDir(), item.name)
  await ensureLocal(getModsDir(), inspect)
  if (!(await inspect(incoming))?.isDirectory()) throw Error('Invalid backup')
  const existing = await inspect(target)
  if (existing && (!existing.isDirectory() || installedKind(target) === 'unknown'))
    throw Error('Destination is not a recognized Mod')
  await withDataLock(() => swap(item.name, incoming, !!existing, inspect))
  await fs.rmdir(path.dirname(incoming)).catch(() => {})
}

export async function setDownloads(folder: string | null) {
  const inspect = await createModPathInspector()
  if (folder !== null && !(await inspect(folder))?.isDirectory()) throw Error('Invalid download folder')
  await ensureLocal(getGameWorkspaceDir(), inspect)
  await writeFileAtomically(watchConfig(), JSON.stringify({ folder }))
}
export async function downloads() {
  const inspect = await createModPathInspector()
  const config = await inspect(watchConfig())
  if (!config) return { folder: null, files: [] }
  if (config.size > 8192) throw Error('Invalid download settings')
  const { folder } = await fs.readJson(watchConfig())
  if (!folder) return { folder: null, files: [] }
  if (!(await inspect(folder))?.isDirectory()) throw Error('Download folder unavailable')
  const files = []
  const pending = await manualDownloads()
  for (const name of await fs.readdir(folder)) {
    if (!archivePattern.test(name) || name.startsWith('.')) continue
    const stat = await fs.lstat(path.join(folder, name)).catch(() => null)
    if (
      stat?.isFile() &&
      (await archiveClosed(path.join(folder, name), stat.size, stat.mtimeMs).catch(() => false))
    ) {
      const match = matchingDownload(pending, name, stat.mtimeMs)
      files.push({ name, date: stat.mtimeMs, size: stat.size, ...(match ? { nexus: match } : {}) })
    }
  }
  return { folder, files: files.sort((a, b) => b.date - a.date).slice(0, 100) }
}

export function renameInstalled(value: unknown, nextName: unknown) {
  return withDataLock(async () => {
    const old = safeModName(value),
      next = safeModName(nextName)
    const source = child(getModsDir(), old),
      target = child(getModsDir(), next)
    const inspect = await createModPathInspector()
    if (!(await inspect(source))?.isDirectory() || installedKind(source) === 'unknown') throw Error('Mod not found')
    if (await inspect(target)) throw Error('Another Mod already uses that name / 名称已被占用')
    const changes = await modReferenceChanges(old, source, next)
    await fs.rename(source, target)
    try {
      if (changes.length) await replaceFiles(changes)
    } catch (error) {
      try {
        await fs.rename(target, source)
      } catch {
        throw Error('Restore manually / 请手动恢复目录: ' + target)
      }
      throw error
    }
    return { name: next, updated: changes.length }
  })
}
