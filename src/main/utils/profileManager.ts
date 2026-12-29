import { MAX_PROFILE_TEXT_BYTES, checkedProfileText, readProfileText } from './boundedText'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { parseImportedProfile } from './profileDependencies'
import { createModPathInspector } from './modPathAccess'
import { orderedMods } from './modOrder'
import { recoverNightreignDefault } from './modManager'
import { createHash, randomUUID } from 'node:crypto'
import type {
  ProfileCatalog,
  ProfileDetail,
  ProfileSummary,
  ProfileOptions,
  ProfileDifference,
  ProfileEditor,
} from '../../shared/profiles'
import { gameDefinition, allGameIds } from '../../shared/games'
import { currentGameId, runForGame } from './gameContext'
import {
  getDefaultMe3ConfigPath,
  getGameWorkspaceDir,
  getModsStatePath,
  getDefaultModsDir,
  getUserDataPath,
} from './paths'
import {
  profileFilePath,
  profileIndexPath,
  readProfileIndex,
  validateProfileName,
  type ProfileIndex,
} from './profilePaths'
import {
  exportInterchange,
  parseProfile,
  relocateProfile,
  stringifyProfile,
  type ProfileDocument,
} from './profileCodec'
import { replaceFiles, withDataLock, type FileChange } from './fileTransaction'

const index = () => readProfileIndex(getGameWorkspaceDir(), currentGameId())
const indexChange = (data: ProfileIndex): FileChange => ({
  file: profileIndexPath(getGameWorkspaceDir()),
  data: JSON.stringify(data, null, 2),
})
const blank = () =>
  `profileVersion = "v1"\nstart_online = false\n${gameDefinition(currentGameId()).profileGame === 'eldenring' ? 'mem_patch = false\n' : ''}\n[[supports]]\ngame = ${JSON.stringify(gameDefinition(currentGameId()).profileGame)}\n`
function summary(data: ProfileIndex, id: unknown): ProfileSummary {
  if (id === 'default') return { id, name: '', path: getDefaultMe3ConfigPath(), active: data.activeId === id }
  const file = profileFilePath(getGameWorkspaceDir(), id)
  const item = data.profiles.find((p) => p.id === id)
  if (!item) throw new Error('Profile not found')
  return { ...item, path: file, active: data.activeId === id }
}
async function read(data: ProfileIndex, id: unknown): Promise<ProfileDetail> {
  const item = summary(data, id)
  let content: string
  try {
    content = await readProfileText(item.path)
  } catch (error: any) {
    if (id !== 'default' || error.code !== 'ENOENT') throw error
    content = currentGameId() === 'nightreign' ? ((await recoverNightreignDefault()) ?? blank()) : blank()
    if (Buffer.byteLength(content) > MAX_PROFILE_TEXT_BYTES) throw Error('Recovered profile exceeds 2 MiB')
  }
  const document = parseProfile(content, currentGameId())
  // Older Nmodm inline files mixed paths relative to the app root and Mods/.
  // Read these paths correctly for copy/export without rewriting the original.
  if (
    id === 'default' &&
    currentGameId() === 'nightreign' &&
    /^packages\s*=\s*\[/m.test(content) &&
    /^natives\s*=\s*\[/m.test(content)
  ) {
    let changed = false
    for (const pkg of document.packages) {
      if (/^Mods[\\/]/i.test(pkg.path)) {
        pkg.path = '../' + pkg.path
        changed = true
      }
    }
    for (const native of document.natives) {
      if (!path.isAbsolute(native.path) && !/^\.\.?[\\/]/.test(native.path)) {
        native.path = '../Mods/' + native.path
        changed = true
      }
    }
    if (changed) content = stringifyProfile(document)
  }
  return { ...item, content }
}
export async function listProfiles(): Promise<ProfileCatalog> {
  return withDataLock(async () => {
    const data = index()
    return {
      activeId: data.activeId,
      profiles: ['default', ...data.profiles.map((p) => p.id)].map((id) => summary(data, id)),
    }
  })
}
export const getActiveProfile = () =>
  withDataLock(() => {
    const data = index()
    return read(data, data.activeId)
  })
export const getProfile = (id: unknown): Promise<ProfileDetail> => withDataLock(() => read(index(), id))
async function add(
  data: ProfileIndex,
  name: unknown,
  document: ProfileDocument,
  sourceDir: string,
  modsPath?: string
): Promise<ProfileSummary> {
  const item = { id: randomUUID(), name: validateProfileName(name), ...(modsPath ? { modsPath } : {}) }
  const file = profileFilePath(getGameWorkspaceDir(), item.id)
  const content = checkedProfileText(stringifyProfile(relocateProfile(document, sourceDir, path.dirname(file))))
  parseProfile(content, currentGameId())
  data.profiles.push(item)
  await replaceFiles([{ file, data: content }, indexChange(data)])
  return summary(data, item.id)
}
export const createProfile = (name: unknown): Promise<ProfileSummary> =>
  withDataLock(() => add(index(), name, parseProfile(blank(), currentGameId()), getGameWorkspaceDir()))
export const duplicateProfile = (id: unknown, name: unknown): Promise<ProfileSummary> =>
  withDataLock(async () => {
    const data = index(),
      source = await read(data, id)
    return add(
      data,
      name,
      parseProfile(source.content, currentGameId()),
      path.dirname(source.path),
      source.modsPath
    )
  })
export const renameProfile = (id: unknown, name: unknown): Promise<void> =>
  withDataLock(async () => {
    const data = index()
    summary(data, id)
    if (id === 'default') throw new Error('The default Profile cannot be renamed')
    data.profiles.find((p) => p.id === id)!.name = validateProfileName(name)
    await replaceFiles([indexChange(data)])
  })
export const deleteProfile = (id: unknown): Promise<void> =>
  withDataLock(async () => {
    const data = index(),
      item = summary(data, id)
    if (id === 'default' || data.activeId === id)
      throw new Error('Select another Profile before deleting; the default Profile cannot be deleted')
    data.profiles = data.profiles.filter((p) => p.id !== id)
    await replaceFiles([{ file: item.path, data: null }, indexChange(data)])
  })
export const activateProfile = (id: unknown): Promise<void> =>
  withDataLock(async () => {
    const data = index(),
      item = await read(data, id)
    const changes: FileChange[] = []
    if (id === 'default' && !(await fs.pathExists(item.path))) {
      // Initialize only absent defaults; never replace an existing legacy configuration.
      if (currentGameId() !== 'nightreign') {
        if (await fs.pathExists(getModsStatePath()))
          throw new Error('Default Profile is missing; original Mod state preserved')
        changes.push({ file: getModsStatePath(), data: JSON.stringify({ packages: [], natives: [] }, null, 2) })
      }
      changes.push({ file: item.path, data: item.content })
    }
    data.activeId = item.id
    await replaceFiles([...changes, indexChange(data)])
  })
export const importProfile = (source: string, name?: unknown): Promise<ProfileSummary> =>
  withDataLock(async () => {
    if (!path.isAbsolute(source)) throw new Error('Import path must be absolute')
    const document = parseImportedProfile(await readProfileText(source))
    return add(index(), name ?? path.basename(source, path.extname(source)), document, path.dirname(source))
  })
export const exportProfile = (id: unknown, destination: string, format: 'v1' | 'v2' = 'v1'): Promise<void> =>
  withDataLock(async () => {
    if (!path.isAbsolute(destination)) throw new Error('Export path must be absolute')
    const data = index(),
      source = await read(data, id)
    const target = path.resolve(destination).toLowerCase()
    const protectedTarget = allGameIds.some((id) =>
      runForGame(id, () => {
        const directory = path.resolve(getGameWorkspaceDir(), 'profiles').toLowerCase()
        return (
          target === path.resolve(getDefaultMe3ConfigPath()).toLowerCase() ||
          target === directory ||
          target.startsWith(directory + path.sep)
        )
      })
    )
    if (protectedTarget) throw new Error('Export cannot overwrite a managed Profile; choose another location')
    const document = relocateProfile(
      parseProfile(source.content, currentGameId()),
      path.dirname(source.path),
      path.dirname(destination)
    )
    await replaceFiles([
      {
        file: destination,
        data: checkedProfileText(
          format === 'v2' ? exportInterchange(document, currentGameId()) : stringifyProfile(document)
        ),
      },
    ])
  })

const optionFields: (keyof ProfileOptions)[] = [
  'savefile',
  'start_online',
  'mem_patch',
  'mem_patch_heap_size',
  'debug_properties',
  'supports',
]
const revision = (detail: ProfileDetail) =>
  createHash('sha256')
    .update(JSON.stringify([detail.id, detail.modsPath, detail.content]))
    .digest('hex')
function editorState(item: ProfileDetail): ProfileEditor {
  const doc = parseProfile(item.content, currentGameId())
  return {
    ...item,
    version: revision(item),
    defaultMods: getDefaultModsDir(),
    options: Object.fromEntries(optionFields.filter((key) => doc[key] !== undefined).map((key) => [key, doc[key]])),
  }
}
export const profileEditor = (id: unknown) => withDataLock(async () => editorState(await read(index(), id)))
export function validateEdit(doc: ProfileDocument, file: string) {
  if (
    doc.savefile &&
    (typeof doc.savefile !== 'string' ||
      /[\\/:*?"<>|\x00-\x1f]|^[. ]|[. ]$/.test(doc.savefile) ||
      doc.savefile.length > 128)
  )
    throw Error('Invalid save filename / 存档文件名无效')
  const base = path.dirname(file)
  for (const kind of ['packages', 'natives']) {
    const paths = new Set<string>()
    orderedMods(
      doc[kind].map((entry: ProfileDocument) => {
        const absolute = path.resolve(base, entry.path)
        if (paths.has(absolute.toLowerCase())) throw Error('Duplicate Mod path / 重复路径: ' + entry.path)
        paths.add(absolute.toLowerCase())
        const common = {
          enabled: entry.enabled !== false,
          isExternal: true,
          loadAfter: entry.load_after,
          loadBefore: entry.load_before,
        }
        return kind === 'packages'
          ? { ...common, source: absolute, id: entry.id || absolute }
          : { ...common, path: absolute }
      })
    )
  }
}
export function saveProfileEditor(id: unknown, version: unknown, input: unknown, preview = false) {
  return withDataLock(async () => {
    if (id === 'default') throw Error('Duplicate the default profile before editing / 请先复制默认配置')
    const item = await read(index(), id)
    if (version !== revision(item))
      throw Error('Profile changed on disk. Reload before saving / 配置已在磁盘上改变，请重新加载')
    const raw = typeof input === 'string'
    if (raw && (!input.trim() || Buffer.byteLength(input) > MAX_PROFILE_TEXT_BYTES || input.includes('\0')))
      throw Error('Invalid profile size or contents')
    const document = parseProfile(raw ? input : item.content, currentGameId())
    if (!raw) {
      if (typeof input !== 'object' || !input || Array.isArray(input)) throw Error('Invalid profile settings')
      for (const [key, value] of Object.entries(input)) {
        if (!optionFields.includes(key as keyof ProfileOptions)) throw Error('Unsupported option: ' + key)
        if (value == null || value === '') delete document[key]
        else document[key] = value
      }
    }
    const content = stringifyProfile(document)
    if (Buffer.byteLength(content) > MAX_PROFILE_TEXT_BYTES) throw Error('Profile exceeds 2 MiB')
    const validated = parseProfile(content, currentGameId())
    validateEdit(validated, item.path)
    if (!preview)
      await replaceFiles([
        { file: item.path + '.bak', data: item.content },
        { file: item.path, data: content },
      ])
    return editorState({ ...item, content })
  })
}

/** Only a directory selected in the native picker can cross this boundary. Paths in the
 *  TOML keep their original targets. Changing the inventory root never moves a user's files. */
export function setProfileDirectory(id: unknown, value: string | null, expected?: unknown) {
  return withDataLock(async () => {
    const data = index()
    const item = await read(data, id)
    if (id === 'default') throw Error('Duplicate the default profile first / 请先复制默认配置')
    if (expected !== undefined && expected !== revision(item)) throw Error('Profile changed on disk / 配置已更改')
    const record = data.profiles.find((p) => p.id === id)!
    if (value !== null) {
      const inspect = await createModPathInspector()
      if (!path.isAbsolute(value) || !(await inspect(value))?.isDirectory())
        throw Error('Select a local folder / 选择本机目录')
      const root = path.resolve(value)
      const lower = root.toLowerCase()
      const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + path.sep)
      const protectedFolders = [
        process.env.SystemRoot,
        process.env.ProgramFiles,
        process.env['ProgramFiles(x86)'],
        path.join(getUserDataPath(), 'Games'),
        getDefaultModsDir(),
      ]
      if (
        root === path.parse(root).root ||
        inside(lower, getUserDataPath().toLowerCase()) ||
        protectedFolders.some((folder) => folder && inside(path.resolve(folder).toLowerCase(), lower))
      ) {
        throw Error('Choose a separate local Mod folder / 请选择独立的本机 Mod 目录')
      }
      record.modsPath = root
    } else delete record.modsPath
    await replaceFiles([indexChange(data)])
    return editorState(await read(data, id))
  })
}
export async function compareProfiles(first: unknown, second: unknown): Promise<ProfileDifference[]> {
  return withDataLock(async () => {
    const data = index()
    const entries = async (id: unknown) => {
      const item = await read(data, id)
      const doc = parseProfile(item.content, currentGameId())
      const rows = new Map<string, { section: ProfileDifference['section']; key: string; value: string }>()
      const put = (section: ProfileDifference['section'], key: string, value: unknown) => {
        let ref = section + ':' + key.toLowerCase()
        while (rows.has(ref)) ref += '#'
        rows.set(ref, { section, key, value: JSON.stringify(value) })
      }
      for (const section of ['packages', 'natives'] as const) {
        doc[section].forEach((entry: ProfileDocument, position: number) => {
          const absolute = path.resolve(path.dirname(item.path), entry.path)
          put(section, entry.id || path.basename(absolute), {
            position: position + 1,
            enabled: true,
            ...entry,
            path: absolute,
          })
        })
      }
      put('settings', 'Mods', item.modsPath || getDefaultModsDir())
      for (const [key, value] of Object.entries(doc))
        if (key !== 'packages' && key !== 'natives') put('settings', key, value)
      return rows
    }
    const left = await entries(first),
      right = await entries(second)
    const diff: ProfileDifference[] = []
    for (const ref of new Set([...left.keys(), ...right.keys()])) {
      const a = left.get(ref),
        b = right.get(ref)
      const { section, key } = (a || b)!
      if (a?.value !== b?.value) diff.push({ section, key, left: a?.value, right: b?.value })
    }
    return diff
  })
}

/** Both strategies produce a new profile. The active one (including manual TOML
 * and disabled entries) is never overwritten by a downloaded profile. */
export function addImportedProfile(
  name: string,
  document: ProfileDocument,
  sourceDir: string,
  modsPath?: string,
  merge = false
) {
  return withDataLock(async () => {
    const data = index()
    const base = path.join(getGameWorkspaceDir(), 'profiles')
    const incoming = relocateProfile(document, sourceDir, base)
    if (merge) {
      const active = await read(data, data.activeId)
      const previous = relocateProfile(
        parseProfile(active.content, currentGameId()),
        path.dirname(active.path),
        base
      )
      for (const section of ['packages', 'natives']) {
        const key = (entry: ProfileDocument) => path.resolve(base, entry.path).toLowerCase()
        const present = new Set(incoming[section].map(key))
        incoming[section] = [
          ...previous[section].filter((entry: ProfileDocument) => !present.has(key(entry))),
          ...incoming[section],
        ]
      }
      for (const [key, value] of Object.entries(previous)) if (!(key in incoming)) incoming[key] = value
    }
    validateEdit(incoming, path.join(base, 'import.me3'))
    return add(data, name, incoming, base, modsPath)
  })
}

/** A launch-only sibling keeps older mixed-base Nightreign paths valid without
 * overwriting a hand-edited default. Modern defaults keep their original path. */
export async function nightreignLaunchFile() {
  return withDataLock(async () => {
    const detail = await read(index(), 'default')
    const document = parseProfile(detail.content, 'nightreign')
    validateEdit(document, detail.path)
    const inspect = await createModPathInspector()
    for (const section of ['packages', 'natives']) {
      for (const entry of document[section]) {
        if (entry.enabled === false) continue
        const file = path.resolve(path.dirname(detail.path), entry.path)
        const stat = await inspect(file)
        if (!stat && section === 'natives' && entry.optional === true) continue
        if (!stat || (section === 'natives' ? !stat.isFile() : !stat.isDirectory()))
          throw Error('Missing Mod / 缺少文件或目录: ' + file)
      }
    }
    if (!(await fs.pathExists(detail.path))) {
      await replaceFiles([{ file: detail.path, data: detail.content }])
      return detail.path
    }
    const raw = await readProfileText(detail.path)
    if (detail.content === raw && !/load_(before|after)\s*=/.test(raw)) return detail.path
    const file = path.join(path.dirname(detail.path), 'nmodm-compatibility.me3')
    await replaceFiles([{ file, data: stringifyProfile(document) }])
    return file
  })
}
