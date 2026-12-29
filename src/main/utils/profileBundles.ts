import * as fs from 'fs-extra'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { ZipFile } from 'yazl'
import { getDefaultModsDir, getGameWorkspaceDir, getModsDir } from './paths'
import { currentGameId } from './gameContext'
import { addImportedProfile, getProfile } from './profileManager'
import { exportInterchange, parseProfile, stringifyProfile, type ProfileDocument } from './profileCodec'
import { parseImportedProfile, profileRequirements } from './profileDependencies'
import { createModPathInspector } from './modPathAccess'
import { readProfileText } from './boundedText'
import { currentJob, progress } from './managerJobs'
import { child, listModFiles } from './modFiles'
import { unpack } from './modLibrary'

const MiB = 1024 * 1024
const safeLabel = (name: string) =>
  name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 75) || 'Profile'
const slash = (value: string) => value.replace(/\\/g, '/')
const internal = (relative: string) =>
  relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
export interface ExportPlan {
  files: number
  bytes: number
  skipped: string[]
  target: string
}

/** Stream referenced local assets only. Externals are explained in the preview and
 * omitted. Do not publish local absolute paths, backups, or manager metadata. */
export async function exportBundle(
  id: unknown,
  destination: string,
  v2: boolean,
  confirm: (plan: ExportPlan) => Promise<boolean>
) {
  const inspect = await createModPathInspector()
  if (!path.isAbsolute(destination) || !/\.zip$/i.test(destination)) throw Error('Select a ZIP destination')
  const existing = await inspect(destination)
  if (existing && !existing.isFile()) throw Error('Invalid ZIP destination')
  const item = await getProfile(id)
  const doc = parseProfile(item.content, currentGameId())
  const root = item.modsPath || getDefaultModsDir()
  if (internal(path.relative(root, destination)))
    throw Error('Export outside the Mods directory / 请导出到 Mod 目录之外')
  const files = new Map<string, { file: string; name: string; size: number }>()
  const skipped: string[] = []
  let total = 0
  const include = async (file: string) => {
    const name = slash(path.relative(root, file))
    const key = name.toLowerCase()
    if (files.has(key) || /(?:^|\/)(?:\.|external_mods\.json$|current\.me3$)|\.(bak|tmp|old|log|dmp)$/i.test(name))
      return
    child(root, name)
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size > 512 * MiB || (total += stat.size) > 1536 * MiB || files.size >= 19999)
      throw Error('Archive size or entry limit exceeded')
    files.set(key, { file, name: 'mods/' + name, size: stat.size })
  }
  async function tree(dir: string) {
    const result = await listModFiles(dir, 20000)
    if (result.truncated) throw Error('Too many Mod files or subdirectories')
    for (const file of result.files) await include(child(dir, file.name))
  }
  for (const section of ['packages', 'natives']) {
    const kept = []
    for (const entry of doc[section]) {
      if (entry.enabled === false && !entry.nmodm_pending) continue
      const location = path.resolve(path.dirname(item.path), entry.path)
      const relative = path.relative(root, location)
      const stat = internal(relative) && (await inspect(location))
      if (!stat || !(section === 'packages' ? stat.isDirectory() : stat.isFile())) {
        skipped.push(path.basename(location))
        if (entry.nexus_link) {
          const label = 'Nexus-' + skipped.length
          kept.push({
            ...entry,
            path: 'mods/' + label + (section === 'natives' ? '/' + label + '.dll' : ''),
            nmodm_pending: true,
            enabled: false,
          })
        }
        continue
      }
      progress('inspect', relative)
      if (section === 'packages') await tree(location)
      else {
        await include(location)
        const stem = location.slice(0, -path.extname(location).length)
        if ((await inspect(stem))?.isDirectory()) await tree(stem)
        for (const ext of ['.ini', '.toml', '.cfg', '.json'])
          if ((await inspect(stem + ext))?.isFile()) await include(stem + ext)
      }
      entry.path = 'mods/' + slash(relative)
      if (typeof entry.id === 'string' && path.isAbsolute(entry.id)) delete entry.id
      kept.push(entry)
    }
    doc[section] = kept
  }
  const plan = { files: files.size, bytes: total, skipped, target: destination }
  const content = v2 ? exportInterchange(doc, currentGameId()) : stringifyProfile(doc)
  if (!(await confirm(plan))) return null
  progress('pack', item.name, 0, total)
  const temporary = path.join(path.dirname(destination), '.nmodm-' + randomUUID() + '.zip.tmp')
  const archive = new ZipFile(),
    stream = archive.outputStream as Readable
  const job = currentJob()
  archive.on('error', (error) => stream.destroy(error))
  let bytes = 0
  const budget = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      done(bytes > 384 * MiB ? Error('ZIP exceeds 384 MiB') : null, chunk)
    },
  })
  const output = pipeline(stream, budget, fs.createWriteStream(temporary, { flags: 'wx' }), {
    signal: job?.controller.signal,
  })
  try {
    archive.addBuffer(Buffer.from(content), safeLabel(item.name || currentGameId()) + '.me3')
    if (!files.size) archive.addEmptyDirectory('mods/')
    let processed = 0
    for (const entry of files.values()) {
      archive.addReadStreamLazy(entry.name, { size: entry.size }, (callback) => {
        if (job?.controller.signal.aborted) {
          callback(Error('Cancelled'), null as any)
          return
        }
        const input = fs.createReadStream(entry.file)
        const cancel = () => input.destroy(Error('Cancelled'))
        input.once('error', (error) => stream.destroy(error))
        job?.controller.signal.addEventListener('abort', cancel, { once: true })
        input.once('close', () => job?.controller.signal.removeEventListener('abort', cancel))
        input.on('data', (chunk) => {
          processed += chunk.length
          if (job) {
            job.view.done = processed
            job.view.name = entry.name
          }
        })
        callback(null, input)
      })
    }
    archive.end()
    await output
    progress('commit', path.basename(destination))
    await fs.rename(temporary, destination)
    return plan
  } finally {
    stream.destroy()
    await output.catch(() => {})
    await fs.unlink(temporary).catch(() => {})
  }
}

export interface ImportPlan {
  name: string
  packages: number
  natives: number
  unresolved: number
  online: boolean
  script: boolean
  bundled: boolean
}
export type ImportChoice = (plan: ImportPlan) => Promise<'new' | 'merge' | null>
export async function importDocument(source: string, name: string, choose: ImportChoice, restricted = false) {
  const doc = parseImportedProfile(await readProfileText(source))
  return commitDocument(doc, source, name, choose, restricted)
}
async function commitDocument(
  doc: ProfileDocument,
  source: string,
  name: string,
  choose: ImportChoice,
  restricted: boolean
) {
  const inspect = await createModPathInspector()
  const sourceDir = path.dirname(source)
  const bundled = restricted && (await inspect(path.join(sourceDir, 'mods')))?.isDirectory() === true
  const destination = bundled ? path.join(getGameWorkspaceDir(), 'profile-mods', randomUUID()) : getModsDir()
  const pending = profileRequirements(doc).filter((r) => r.pending)
  for (const entry of [...doc.packages, ...doc.natives]) {
    if (restricted || entry.nmodm_pending) {
      const relative = slash(entry.path)
        .replace(/^(?:\.\/)?mods\//i, '')
        .replace(/^\.\//, '')
      entry.path = child(destination, relative)
      if (!bundled) {
        entry.enabled = false
        if (entry.nexus_link) entry.nmodm_pending = true
      }
    }
  }
  const decision = await choose({
    name,
    packages: doc.packages.length,
    natives: doc.natives.length,
    unresolved: pending.length,
    online: doc.start_online === true,
    script: !!doc.metadata?.install_script,
    bundled,
  })
  if (!decision) return null
  if (restricted) {
    doc.start_online = false
    if (doc.metadata?.install_script) delete doc.metadata.install_script
  }
  progress('commit', name)
  let copied = false
  if (bundled) {
    if (await inspect(destination)) throw Error('The new profile folder is already in use')
    await fs.ensureDir(path.dirname(destination))
    const sourceMods = path.join(sourceDir, 'mods')
    try {
      await fs.rename(sourceMods, destination)
    } catch (error: any) {
      // An archive can be staged under a custom Mods path on another drive.
      if (error.code !== 'EXDEV') throw error
      await fs.mkdir(destination)
      try {
        await fs.copy(sourceMods, destination, { overwrite: false, errorOnExist: true })
        copied = true
      } catch (cause) {
        await fs.remove(destination)
        throw cause
      }
    }
  }
  try {
    return await addImportedProfile(
      safeLabel(name),
      doc,
      sourceDir,
      bundled || destination !== getDefaultModsDir() ? destination : undefined,
      decision === 'merge'
    )
  } catch (error) {
    if (copied) await fs.remove(destination)
    else if (bundled) await fs.rename(destination, path.join(sourceDir, 'mods'))
    throw error
  }
}
export async function importBundle(source: string, choose: ImportChoice, resources?: string) {
  const inspect = await createModPathInspector()
  if (!(await inspect(source))?.isFile()) throw Error('Invalid import file')
  if (/\.(me3|toml)$/i.test(source)) return importDocument(source, path.parse(source).name, choose)
  if (!/\.(zip|7z|rar)$/i.test(source)) throw Error('Unsupported profile file')
  const workspace = getGameWorkspaceDir()
  await inspect(workspace)
  await fs.ensureDir(workspace)
  const folder = await fs.mkdtemp(path.join(workspace, '.profile-import-'))
  try {
    await unpack(source, folder, resources)
    const entries = await listModFiles(folder, 20000)
    const matches = entries.files.filter((f) => /\.me3$/i.test(f.name) && !/(^|\/)mods\//i.test(f.name))
    if (matches.length !== 1) throw Error('Select a bundle with one .me3 file / 压缩包需包含一个 .me3 文件')
    const file = child(folder, matches[0].name)
    return await importDocument(file, path.parse(file).name, choose, true)
  } finally {
    await fs.remove(folder).catch(() => {})
  }
}
