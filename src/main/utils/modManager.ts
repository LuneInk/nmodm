import type { ModNative, ModPackage } from '../../shared/modSelection'
export type { ModNative, ModPackage } from '../../shared/modSelection'
import { managerSettings, customMe3 } from './managerSettings'
import { hasToolFiles } from './toolArchive'
import { fullMe3Executable, queryToolVersion } from './me3Executable'
import { createModPathInspector } from './modPathAccess'
import { currentGameId } from './gameContext'
import { readGameModsState, validateExternalGameRegistry } from './gameProfile'
/**
 * modManager.ts
 * Mod 配置管理（对应 Python mod_config_manager.py）
 * - 智能检测 mod 类型（folder/dll/mixed）
 * - 递归扫描 DLL（排除 libzstd/oo2core/steam_api64）
 * - 外部 mod 注册表（external_mods.json）
 * - load 依赖引擎（load_after/load_before/load_early/initializer/finalizer）
 * - ME3 路径智能选择（版本对比）
 * - Python 原版 current.me3 双向兼容与无损持久化
 */
import * as fs from 'fs-extra'
import { replaceFiles, withDataLock, RecoveryError, type FileChange } from './fileTransaction'
import * as path from 'path'
import {
  getModsDir,
  getMe3pDir,
  getMe3ConfigTomlPath,
  getCurrentMe3ConfigPath,
  getModsStatePath,
  hasManagedProfile,
  getDefaultMe3ConfigPath,
} from './paths'
import { assertRevision, modRevision } from './modRevision'
import { orderedMods } from './modOrder'
import { resolveManagedMod } from './managedProfileMods'
import { parseProfile, relocateProfile, stringifyProfile } from './profileCodec'
import { stringify, parse } from 'smol-toml'
import { readProfileText, checkedProfileText, MAX_PROFILE_TEXT_BYTES } from './boundedText'
import { newerRelease } from '../../shared/releaseVersion'
import { renderNativeInitializer } from '../../shared/nativeInitializer'

// 排除的非 mod DLL
const EXCLUDED_DLLS = new Set([
  'libzstd.dll', 'oo2core_9_win64.dll', 'steam_api64.dll',
  'dinput8.dll', 'modengine2.dll', 'mod_loader.dll', 'lua.dll',
  'zlib1.dll', 'hooklibraryx64.dll', 'minhook.x64.dll', 'me3_mod_host.dll'
])

// 典型 mod 文件夹结构
export const TYPICAL_MOD_FOLDERS = [
  'msg',
  'param',
  'chr',
  'cutscene',
  'other',
  'script',
  'sfx',
  'map',
  'parts',
  'menu',
  'movie',
  'sd',
  'event',
  'obj',
  'asset',
  'action',
  'gparam',
  'sound',
  'material',
  'font',
  'shader',
  'mtd',
  'mapstudio',
]

// Mod 特征文件
const MOD_FILE_EXTENSIONS = ['.pak', '.bnd', '.bhd', '.bdt', '.dcx', '.emevd', '.tpf', '.hkx']

export type ModType = 'folder' | 'dll' | 'mixed' | 'unknown'

export interface ScanResult {
  packages: ModPackage[]
  natives: ModNative[]
}

export interface ExternalModsConfig {
  packages: Record<string, string> // { mod_name: full_path }
  natives: Record<string, string> // { dll_name: full_path }
  modComments: Record<string, string>
  nativeComments: Record<string, string>
}

interface SavedModsState {
  packages: ModPackage[]
  natives: ModNative[]
}

/**
 * 智能检测 mod 类型
 * 对应 Python _detect_mod_type
 */
export function containsAssets(entries: fs.Dirent[]) {
  return entries.some(
    (entry) =>
      !entry.isSymbolicLink() &&
      (entry.isDirectory()
        ? TYPICAL_MOD_FOLDERS.includes(entry.name.toLowerCase())
        : entry.isFile() &&
          (entry.name.toLowerCase() === 'regulation.bin' ||
            MOD_FILE_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())))
  )
}
export function detectModType(modPath: string): ModType {
  try {
    if (!fs.lstatSync(modPath).isDirectory()) return 'unknown'
    const assets = containsAssets(fs.readdirSync(modPath, { withFileTypes: true }))
    const dlls = scanDllFiles(modPath, '', true).length > 0
    return assets ? (dlls ? 'mixed' : 'folder') : dlls ? 'dll' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Only regular local files, deterministic parents-first order, bounded traversal. */
export function scanDllFiles(modPath: string, modName: string, firstOnly = false): string[] {
  const files: string[] = []
  let visited = 0
  function visit(directory: string, relative: string, depth: number) {
    if (depth > 16 || ++visited > 20000 || (firstOnly && files.length)) return
    let entries: fs.Dirent[]
    try {
      if (!fs.lstatSync(directory).isDirectory()) return
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isFile() && /\.dll$/i.test(entry.name) && !EXCLUDED_DLLS.has(entry.name.toLowerCase())) {
        files.push(relative + '/' + entry.name)
        if (firstOnly) return
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '__MACOSX') {
        visit(path.join(directory, entry.name), relative + '/' + entry.name, depth + 1)
      }
    }
  }
  visit(modPath, modName, 0)
  return files
}

/** Discover nested package roots without presenting every game asset directory as a Mod. */
export function packageFolders(folder: string, name: string): string[] {
  const paths: string[] = []
  let visited = 0
  function walk(dir: string, relative: string, depth: number) {
    if (depth > 12 || ++visited > 5000 || paths.length >= 1000) return
    let entries: fs.Dirent[]
    try {
      if (!fs.lstatSync(dir).isDirectory()) return
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (containsAssets(entries)) paths.push(relative)
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        entry.name !== '__MACOSX' &&
        !TYPICAL_MOD_FOLDERS.includes(entry.name.toLowerCase())
      ) {
        walk(path.join(dir, entry.name), relative + '/' + entry.name, depth + 1)
      }
    }
  }
  walk(folder, name, 0)
  return paths
}

/** Both legacy table arrays and inline arrays use the same bounded TOML parser. */
export function parseTomlContent(content: string, fromPreset = false): ScanResult {
  if (Buffer.byteLength(content, 'utf8') > MAX_PROFILE_TEXT_BYTES) throw new Error('Profile 文件超过 2 MiB 上限')
  const profile = parseProfile(content, currentGameId())
  const internal = (file: string) =>
    path.isAbsolute(file)
      ? file
      : file
          .replace(/\\/g, '/')
          .replace(fromPreset ? /^(?:\.\.\/|\.\/|Mods\/)/i : /^(?:\.\.\/Mods\/|\.\/|Mods\/)/i, '')
  const deps = (entries?: Array<{ id: string; optional?: boolean }>) =>
    entries?.length ? entries.map(({ id, optional }) => (optional ? { id, optional } : { id })) : undefined
  return {
    packages: profile.packages.map((entry: any) => {
      const isExternal = path.isAbsolute(entry.path)
      return {
        id: entry.id || path.basename(entry.path),
        source: internal(entry.path),
        enabled: entry.enabled !== false,
        isExternal,
        loadAfter: deps(entry.load_after),
        loadBefore: deps(entry.load_before),
      }
    }),
    natives: profile.natives.map((entry: any) => ({
      path: internal(entry.path),
      enabled: entry.enabled !== false,
      isExternal: path.isAbsolute(entry.path),
      optional: entry.optional === true,
      initializer: entry.initializer?.function,
      initializerDelayMs: entry.initializer?.delay?.ms,
      finalizer: entry.finalizer,
      loadEarly: entry.load_early === true,
      loadAfter: deps(entry.load_after),
      loadBefore: deps(entry.load_before),
    })),
  }
}

/** Validate before filtering: a corrupt state must never become an empty launch. */
async function legacyNightreignState(): Promise<SavedModsState | null> {
  let source: string
  try {
    source = await readProfileText(getModsStatePath())
  } catch (error: any) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const state = JSON.parse(source) as SavedModsState
  validateLegacyState(state)
  return state
}
function validateLegacyState(state: SavedModsState) {
  const invalid = () => new Error('Invalid mods-state.json / 旧版 Mod 状态文件损坏，原文件已保留')
  if (!Array.isArray(state?.packages) || !Array.isArray(state?.natives)) throw invalid()
  for (const entries of [state.packages, state.natives]) {
    for (const entry of entries) {
      if (!entry || typeof entry.enabled !== 'boolean' || typeof entry.isExternal !== 'boolean') throw invalid()
      if (entries === state.packages) {
        if (!('source' in entry) || typeof entry.id !== 'string' || !entry.id.trim()) throw invalid()
        resolveManagedMod(entry.source, entry.isExternal)
      } else {
        if (!('path' in entry) || 'source' in entry) throw invalid()
        resolveManagedMod(entry.path, entry.isExternal)
        for (const flag of [entry.optional, entry.loadEarly]) {
          if (flag !== undefined && typeof flag !== 'boolean') throw invalid()
        }
        if (entry.finalizer !== undefined && typeof entry.finalizer !== 'string') throw invalid()
        renderNativeInitializer(entry)
      }
      for (const deps of [entry.loadAfter, entry.loadBefore]) {
        if (
          deps !== undefined &&
          (!Array.isArray(deps) ||
            deps.some(
              (dep) =>
                typeof dep?.id !== 'string' ||
                !dep.id.trim() ||
                (dep.optional !== undefined && typeof dep.optional !== 'boolean')
            ))
        )
          throw invalid()
      }
    }
  }
}

/** Keep settings outside the Mod editor's remit and a byte-for-byte first
 * backup of user-authored TOML. Use the original Python source/path keys. */
async function legacyProfileChange(file: string, generated: string, fallback?: string): Promise<FileChange[]> {
  const changes: FileChange[] = []
  let original: string | undefined
  try {
    original = await readProfileText(file)
  } catch (error: any) {
    if (error.code !== 'ENOENT') throw error
  }
  let content = generated
  if (original !== generated) {
    let source = original
    if (source === undefined && fallback) {
      try {
        source = await readProfileText(fallback)
      } catch (error: any) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    if (source !== undefined) {
      const previous = parseProfile(source, 'nightreign')
      const settings = Object.fromEntries(
        Object.entries(previous).filter(([key]) => !['profileVersion', 'packages', 'natives'].includes(key))
      )
      if (Object.keys(settings).length) {
        const next = { ...parse(generated), ...settings }
        content = stringify(next)
      }
      if (original !== undefined && content !== original) {
        const backup = file + '.nmodm-original.bak'
        try {
          await fs.lstat(backup)
        } catch (error: any) {
          if (error.code !== 'ENOENT') throw error
          changes.push({ file: backup, data: original })
        }
      }
    }
  }
  parseProfile(checkedProfileText(content), 'nightreign')
  changes.push({ file, data: content })
  return changes
}

/** Restore the missing default in memory, including when another profile is active. */
export async function recoverNightreignDefault(): Promise<string | null> {
  const state = await legacyNightreignState()
  if (state) {
    updateLoadDependencies(state.packages, state.natives)
    orderedMods(state.packages)
    orderedMods(state.natives)
    return generateTomlConfig(state.packages, state.natives)
  }
  const source = getCurrentMe3ConfigPath()
  let content: string
  try {
    content = await readProfileText(source)
  } catch (error: any) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const doc = parseProfile(content, 'nightreign')
  for (const entry of [...doc.packages, ...doc.natives]) {
    // Older Python configurations sometimes included the Mods/ prefix even
    // though current.me3 already lives inside that directory.
    entry.path = entry.path.replace(/^Mods[\\/]/i, './')
  }
  return stringifyProfile(relocateProfile(doc, path.dirname(source), path.dirname(getDefaultMe3ConfigPath())))
}

/**
 * 加载已保存的 Mod 状态
 * 优先读取 me3p/mods-state.json；回退读取 Mods/current.me3（兼容 Python 原版）；回退读取 me3p/config.toml
 */
export async function loadSavedModsState(): Promise<SavedModsState> {
  if (currentGameId() !== 'nightreign' || hasManagedProfile()) return readGameModsState()
  const state = await legacyNightreignState()
  if (state) return state
  for (const file of [getCurrentMe3ConfigPath(), getMe3ConfigTomlPath()]) {
    try {
      return parseTomlContent(await readProfileText(file))
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return { packages: [], natives: [] }
}

/**
 * A scan is a read-only inventory. The profile owns order and enabled flags.
 * Keep paths (including directory names) distinct even for identical DLL names.
 */
export async function scanModsDirectory(): Promise<ScanResult> {
  const modsDir = getModsDir()
  const inspect = await createModPathInspector()
  const managed = hasManagedProfile()
  const registry = managed ? null : await loadExternalMods()
  const saved = await loadSavedModsState()
  const packages: ModPackage[] = [],
    natives: ModNative[] = []
  const seen = new Set<string>(),
    ids = new Set<string>()
  const add = async (item: ModPackage | ModNative) => {
    const isPackage = 'source' in item
    const file = resolveManagedMod(isPackage ? item.source : item.path, item.isExternal)
    const key = (isPackage ? 'p:' : 'n:') + file.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    let missing: boolean | undefined
    if (!(managed && !item.enabled && item.isExternal)) {
      const stat = await inspect(file).catch(() => null)
      missing = !stat || (isPackage ? !stat.isDirectory() : !stat.isFile())
    }
    if (isPackage) {
      let id = item.id,
        counter = 1
      while (ids.has(id.toLowerCase())) id = item.id + ' (' + ++counter + ')'
      ids.add(id.toLowerCase())
      packages.push({ ...item, id, missing })
    } else natives.push({ ...item, missing })
  }
  // The file actually used for launch can contain external entries even when
  // the separate Python registry was never created. Unlink updates both.
  for (const item of saved.packages) await add(item)
  for (const item of saved.natives) await add(item)
  if (registry) {
    for (const [id, source] of Object.entries(registry.packages)) {
      await add({ id, source, isExternal: true, enabled: false, comment: registry.modComments[id] || '' })
    }
    for (const [id, file] of Object.entries(registry.natives)) {
      await add({ path: file, isExternal: true, enabled: false, comment: registry.nativeComments[id] || '' })
    }
  }
  if ((await inspect(modsDir))?.isDirectory()) {
    for (const item of await fs.readdir(modsDir)) {
      if (item.startsWith('.') || ['__pycache__', 'list'].includes(item.toLowerCase())) continue
      const dir = path.join(modsDir, item)
      const stat = await inspect(dir).catch(() => null)
      if (stat?.isDirectory()) {
        for (const source of packageFolders(dir, item)) {
          await add({ id: source, source, enabled: false, isExternal: false })
        }
        for (const file of scanDllFiles(dir, item)) {
          await add({ path: file, enabled: false, isExternal: false })
        }
      } else if (stat?.isFile() && /\.dll$/i.test(item) && !EXCLUDED_DLLS.has(item.toLowerCase())) {
        await add({ path: item, enabled: false, isExternal: false })
      }
    }
  }
  return { packages, natives }
}

/**
 * 加载外部 mod 配置
 * 对应 Python load_external_mods
 */
function registryMap(value: unknown): Record<string, string> {
  if (value === undefined) return Object.create(null)
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !Object.values(value).every((item) => typeof item === 'string')
  )
    throw new Error('外部 Mod 登记文件格式无效，请修复该文件后重试')
  return Object.assign(Object.create(null), value)
}

export async function loadExternalMods(): Promise<ExternalModsConfig> {
  if (currentGameId() !== 'nightreign') await validateExternalGameRegistry()
  const configFile = path.join(getModsDir(), 'external_mods.json')
  try {
    const data = await fs.readJson(configFile)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('登记内容必须是 JSON 对象')
    return {
      packages: registryMap(data.packages),
      natives: registryMap(data.natives),
      modComments: registryMap(data.mod_comments),
      nativeComments: registryMap(data.native_comments),
    }
  } catch (error: any) {
    if (error.code !== 'ENOENT')
      throw new Error(`无法读取外部 Mod 登记文件 ${configFile}，原文件已保留: ${error.message}`)
    return {
      packages: Object.create(null),
      natives: Object.create(null),
      modComments: Object.create(null),
      nativeComments: Object.create(null),
    }
  }
}

// Caller owns the data lock across read, modification and commit.
async function writeExternalMods(config: ExternalModsConfig): Promise<void> {
  await replaceFiles([
    {
      file: path.join(getModsDir(), 'external_mods.json'),
      data: JSON.stringify(
        {
          packages: registryMap(config.packages),
          natives: registryMap(config.natives),
          mod_comments: registryMap(config.modComments),
          native_comments: registryMap(config.nativeComments),
        },
        null,
        2
      ),
    },
  ])
}

export async function saveExternalMods(config: ExternalModsConfig): Promise<boolean> {
  return withDataLock(async () => {
    try {
      await loadExternalMods() // Never overwrite unreadable existing registration data.
      await writeExternalMods(config)
      return true
    } catch (error) {
      if (error instanceof RecoveryError) throw error
      return false
    }
  })
}

/**
 * 添加外部 mod 包
 * 对应 Python add_external_package
 */
export async function addExternalPackage(modPath: string): Promise<{ success: boolean; message: string }> {
  return withDataLock(async () => {
    try {
      const inspect = await createModPathInspector()
      const stat = await inspect(modPath)
      if (!stat) {
        return { success: false, message: '文件夹不存在' }
      }
      if (!stat.isDirectory()) {
        return { success: false, message: '不是有效目录' }
      }

      const resolvedPath = path.resolve(modPath)
      const modsDir = path.resolve(getModsDir())

      // 检查是否在内部 Mods 目录内
      if (resolvedPath === modsDir || resolvedPath.startsWith(modsDir + path.sep)) {
        return { success: false, message: '不能添加内部 Mods 目录内的文件夹' }
      }

      const config = await loadExternalMods()

      // 检查是否已存在相同路径
      for (const [name, existingPath] of Object.entries(config.packages)) {
        if (path.resolve(existingPath) === resolvedPath) {
          return { success: false, message: `该路径已作为外部 mod '${name}' 添加` }
        }
      }

      const modName = path.basename(resolvedPath)
      if (config.packages[modName] && config.packages[modName] !== resolvedPath) {
        return { success: false, message: `已存在同名外部 mod '${modName}'` }
      }

      config.packages[modName] = resolvedPath
      await writeExternalMods(config)
      return { success: true, message: `外部 mod '${modName}' 添加成功` }
    } catch (e: any) {
      return { success: false, message: e.message }
    }
  })
}

/**
 * 添加外部 Native DLL
 */
export async function addExternalNative(dllPath: string): Promise<{ success: boolean; message: string }> {
  return withDataLock(async () => {
    try {
      if (typeof dllPath !== 'string' || path.extname(dllPath).toLowerCase() !== '.dll')
        throw new Error('请选择 .dll 文件')
      const inspect = await createModPathInspector()
      if (!(await inspect(dllPath))?.isFile()) {
        return { success: false, message: 'DLL 文件不存在' }
      }
      const resolvedPath = path.resolve(dllPath)

      // 检查是否为内部 Mods 目录中的 DLL（拒绝）
      const modsDir = path.resolve(getModsDir())
      if (resolvedPath === modsDir || resolvedPath.startsWith(modsDir + path.sep)) {
        return { success: false, message: '不能添加内部 Mods 目录中的 DLL，请直接在 Mods 页面启用' }
      }

      const config = await loadExternalMods()
      const dllName = path.basename(resolvedPath)

      // 检查是否已存在（按路径去重）
      for (const [name, existingPath] of Object.entries(config.natives)) {
        if (path.resolve(existingPath) === resolvedPath) {
          return { success: false, message: `该路径已作为外部 DLL '${name}' 添加` }
        }
      }

      // 检查 DLL 名称是否与已有 DLL 冲突
      for (const [name] of Object.entries(config.natives)) {
        if (name.toLowerCase() === dllName.toLowerCase()) {
          return { success: false, message: `名称 '${dllName}' 已注册为外部 DLL '${name}'，请先移除再添加` }
        }
      }

      config.natives[dllName] = resolvedPath
      await writeExternalMods(config)
      return { success: true, message: `外部 DLL '${dllName}' 添加成功` }
    } catch (e: any) {
      return { success: false, message: e.message }
    }
  })
}

/** Legacy IPC callers must unlink an entry from the launch files and the
 * external registry together. Never remove the original file or directory. */
async function unlinkExternal(name: string, native: boolean) {
  try {
    if (currentGameId() !== 'nightreign' || hasManagedProfile())
      throw Error('Select the default Nightreign profile')
    const revision = await modRevision()
    const state = await scanModsDirectory()
    const display = name.replace(/ \(外部\)$/, '')
    const entries = native ? state.natives : state.packages
    const target = entries.filter(
      (item) =>
        item.isExternal &&
        ('source' in item
          ? item.id === display
          : path.isAbsolute(display)
            ? path.resolve(item.path).toLowerCase() === path.resolve(display).toLowerCase()
            : path.basename(item.path).toLowerCase() === display.toLowerCase())
    )
    if (target.length !== 1) throw Error('请选择唯一的外部 Mod 或 DLL')
    const removed = target[0]
    state.packages = state.packages.filter((item) => item !== removed)
    state.natives = state.natives.filter((item) => item !== removed)
    const success = await saveModsWithDependencies(state.packages, state.natives, revision)
    return { success, message: success ? '已取消外部登记' : '无法保存外部 Mod 登记' }
  } catch (error: any) {
    return { success: false, message: error.message }
  }
}
export const removeExternalPackage = (name: string) => unlinkExternal(name, false)
export const removeExternalNative = (name: string) => unlinkExternal(name, true)

// ─── TOML 序列化 ─────────────────────────────────

function escapeTomlString(s: string): string {
  return JSON.stringify(s).slice(1, -1)
}
function renderDependency(d: { id: string; optional?: boolean }): string {
  if (!d || typeof d.id !== 'string' || !d.id || (d.optional !== undefined && typeof d.optional !== 'boolean'))
    throw Error('Invalid load dependency')
  return '{ id = ' + JSON.stringify(d.id) + ', optional = ' + (d.optional === true) + ' }'
}

/**
 * 生成 ME3 config.toml 内容（内联数组格式）
 */
export function generateTomlConfig(packages: ModPackage[], natives: ModNative[]): string {
  let toml = `profileVersion = "v1"\n\n`

  const enabledPkgs = packages.filter((p) => p.enabled)
  if (enabledPkgs.length > 0) {
    toml += `packages = [\n`
    for (const pkg of enabledPkgs) {
      const fields: string[] = [
        `id = "${escapeTomlString(pkg.id)}"`,
        `source = "${escapeTomlString(pkg.isExternal ? pkg.source : `../Mods/${pkg.source}`)}"`,
      ]
      if (pkg.loadAfter && pkg.loadAfter.length > 0) {
        fields.push(`load_after = [${pkg.loadAfter.map(renderDependency).join(', ')}]`)
      }
      if (pkg.loadBefore && pkg.loadBefore.length > 0) {
        fields.push(`load_before = [${pkg.loadBefore.map(renderDependency).join(', ')}]`)
      }
      toml += `  { ${fields.join(', ')} },\n`
    }
    toml += `]\n\n`
  } else {
    toml += `packages = []\n\n`
  }

  const enabledNatives = natives.filter((n) => n.enabled)
  if (enabledNatives.length > 0) {
    toml += `natives = [\n`
    for (const nat of enabledNatives) {
      const fields: string[] = [`path = "${escapeTomlString(nat.isExternal ? nat.path : `../Mods/${nat.path}`)}"`]
      if (nat.optional) fields.push(`optional = true`)
      const initializer = renderNativeInitializer(nat)
      if (initializer !== undefined) fields.push(`initializer = ${initializer}`)
      if (nat.finalizer) fields.push(`finalizer = "${escapeTomlString(nat.finalizer)}"`)
      if (nat.loadEarly) fields.push(`load_early = true`)
      if (nat.loadAfter && nat.loadAfter.length > 0) {
        fields.push(`load_after = [${nat.loadAfter.map(renderDependency).join(', ')}]`)
      }
      if (nat.loadBefore && nat.loadBefore.length > 0) {
        fields.push(`load_before = [${nat.loadBefore.map(renderDependency).join(', ')}]`)
      }
      toml += `  { ${fields.join(', ')} },\n`
    }
    toml += `]\n`
  } else {
    toml += `natives = []\n`
  }

  return toml
}

/**
 * 生成 Python 原版兼容的 TOML 格式（表数组格式）
 */
export function generatePythonToml(packages: ModPackage[], natives: ModNative[], fromPreset = false): string {
  let toml = `profileVersion = "v1"\n\n`
  toml += `[[supports]]\ngame = "nightreign"\n\n`

  const enabledPkgs = packages.filter((p) => p.enabled)
  for (const pkg of enabledPkgs) {
    toml += `[[packages]]\n`
    toml += `id = "${escapeTomlString(pkg.id)}"\n`
    const sourcePath = pkg.isExternal ? pkg.source : (fromPreset ? '../' : './') + pkg.source
    toml += `source = "${escapeTomlString(sourcePath)}"\n`
    if (pkg.loadAfter && pkg.loadAfter.length > 0) {
      toml += `load_after = [${pkg.loadAfter.map(renderDependency).join(', ')}]\n`
    }
    if (pkg.loadBefore && pkg.loadBefore.length > 0) {
      toml += `load_before = [${pkg.loadBefore.map(renderDependency).join(', ')}]\n`
    }
    toml += `\n`
  }

  const enabledNatives = natives.filter((n) => n.enabled)
  for (const nat of enabledNatives) {
    toml += `[[natives]]\n`
    toml += `path = "${escapeTomlString(nat.isExternal || !fromPreset ? nat.path : '../' + nat.path)}"\n`
    if (nat.optional) toml += `optional = true\n`
    const initializer = renderNativeInitializer(nat)
    if (initializer !== undefined) toml += `initializer = ${initializer}\n`
    if (nat.finalizer) toml += `finalizer = "${escapeTomlString(nat.finalizer)}"\n`
    if (nat.loadEarly) toml += `load_early = true\n`
    if (nat.loadAfter && nat.loadAfter.length > 0) {
      toml += `load_after = [${nat.loadAfter.map(renderDependency).join(', ')}]\n`
    }
    if (nat.loadBefore && nat.loadBefore.length > 0) {
      toml += `load_before = [${nat.loadBefore.map(renderDependency).join(', ')}]\n`
    }
    toml += `\n`
  }

  return toml
}

/**
 * 保存配置到 config.toml
 */
export async function saveModsConfig(packages: ModPackage[], natives: ModNative[]): Promise<boolean> {
  try {
    const tomlContent = generateTomlConfig(packages, natives)
    const configPath = getMe3ConfigTomlPath()
    await fs.ensureDir(path.dirname(configPath))
    await fs.writeFile(configPath, tomlContent, 'utf-8')
    return true
  } catch {
    return false
  }
}

/**
 * 清空配置
 * 将 me3p/config.toml 与 Mods/current.me3 清空为默认空列表，删除 mods-state.json
 * 绝不删除任何 Mods 目录下的实际文件
 */
export async function clearModsConfig(): Promise<boolean> {
  try {
    const me3ConfigTomlPath = getMe3ConfigTomlPath()
    const currentMe3Path = getCurrentMe3ConfigPath()
    const stateFile = getModsStatePath()

    const emptyToml = `profileVersion = "v1"\n\npackages = []\n\nnatives = []\n`
    await withDataLock(() =>
      replaceFiles([
        { file: me3ConfigTomlPath, data: emptyToml },
        { file: currentMe3Path, data: emptyToml },
        { file: stateFile, data: null },
      ])
    )
    return true
  } catch (error) {
    if (error instanceof RecoveryError) throw error
    return false
  }
}

// ─── 依赖与排序引擎 ────────────────────────────

export function setForceLoadLast(packages: ModPackage[], modId: string): boolean {
  const cleanId = modId.replace(/ \(外部\)$/, '')
  const target = packages.find((p) => p.id === cleanId)
  if (!target) return false

  const otherModIds = packages.filter((p) => p.id !== cleanId).map((p) => p.id)
  target.loadAfter = otherModIds.map((id) => ({ id }))
  target.loadBefore = undefined

  for (const pkg of packages) {
    if (pkg.id !== cleanId && pkg.loadAfter) {
      pkg.loadAfter = pkg.loadAfter.filter((dep) => dep.id !== cleanId)
      if (pkg.loadAfter.length === 0) pkg.loadAfter = undefined
    }
  }
  return true
}

export function clearForceLoadLast(packages: ModPackage[], modId: string): boolean {
  const cleanId = modId.replace(/ \(外部\)$/, '')
  const target = packages.find((p) => p.id === cleanId)
  if (!target) return false
  target.loadAfter = undefined
  return true
}

export function isForceLoadLast(packages: ModPackage[], modId: string): boolean {
  const cleanId = modId.replace(/ \(外部\)$/, '')
  const target = packages.find((p) => p.id === cleanId)
  if (!target || !target.loadAfter || target.loadAfter.length === 0) return false

  const otherModIds = packages.filter((p) => p.id !== cleanId).map((p) => p.id)
  if (otherModIds.length === 0) return false

  const targetDependencies = new Set(target.loadAfter.map((dep) => dep.id))
  return otherModIds.every((id) => targetDependencies.has(id))
}

export function setForceLoadFirstNative(natives: ModNative[], dllName: string): boolean {
  const cleanName = path.basename(dllName.replace(/ \(外部\)$/, ''))
  const target = natives.find((n) => path.basename(n.path) === cleanName || n.path === cleanName)
  if (!target) return false

  const otherDllNames = natives
    .filter((n) => path.basename(n.path) !== cleanName && n.path !== cleanName)
    .map((n) => path.basename(n.path))

  target.loadBefore = otherDllNames.map((id) => ({ id }))
  target.loadAfter = undefined

  for (const native of natives) {
    const nativeBase = path.basename(native.path)
    if (nativeBase !== cleanName && native.loadBefore) {
      native.loadBefore = native.loadBefore.filter((dep) => dep.id !== cleanName)
      if (native.loadBefore.length === 0) native.loadBefore = undefined
    }
  }
  return true
}

export function clearForceLoadFirstNative(natives: ModNative[], dllName: string): boolean {
  const cleanName = path.basename(dllName.replace(/ \(外部\)$/, ''))
  const target = natives.find((n) => path.basename(n.path) === cleanName || n.path === cleanName)
  if (!target) return false
  target.loadBefore = undefined
  return true
}

export function isForceLoadFirstNative(natives: ModNative[], dllName: string): boolean {
  const cleanName = path.basename(dllName.replace(/ \(外部\)$/, ''))
  const target = natives.find((n) => path.basename(n.path) === cleanName || n.path === cleanName)
  if (!target || !target.loadBefore || target.loadBefore.length === 0) return false

  const otherDllNames = natives
    .filter((n) => path.basename(n.path) !== cleanName && n.path !== cleanName)
    .map((n) => path.basename(n.path))
  if (otherDllNames.length === 0) return false

  const targetDependencies = new Set(target.loadBefore.map((dep) => dep.id))
  return otherDllNames.every((id) => targetDependencies.has(id))
}

const SPECIFIC_DLL_ORDERS: [string, string][] = [
  ['dinput8.dll', 'modengine2.dll'],
  ['modengine2.dll', 'dxgi.dll'],
]

export function setSpecificDllOrder(natives: ModNative[], firstDll: string, secondDll: string): boolean {
  const firstClean = path.basename(firstDll.replace(/ \(外部\)$/, ''))
  const secondClean = path.basename(secondDll.replace(/ \(外部\)$/, ''))

  const firstNative = natives.find((n) => path.basename(n.path) === firstClean)
  const secondNative = natives.find((n) => path.basename(n.path) === secondClean)

  if (!firstNative || !secondNative) return false

  if (!firstNative.loadBefore) firstNative.loadBefore = []
  if (!firstNative.loadBefore.some((dep) => dep.id === secondClean)) {
    firstNative.loadBefore.push({ id: secondClean })
  }

  if (secondNative.loadBefore) {
    secondNative.loadBefore = secondNative.loadBefore.filter((dep) => dep.id !== firstClean)
    if (secondNative.loadBefore.length === 0) secondNative.loadBefore = undefined
  }
  return true
}

export function ensureSpecificDllOrders(natives: ModNative[]): void {
  for (const [firstDll, secondDll] of SPECIFIC_DLL_ORDERS) {
    const firstNative = natives.find((n) => n.enabled && path.basename(n.path) === firstDll)
    const secondNative = natives.find((n) => n.enabled && path.basename(n.path) === secondDll)
    if (firstNative && secondNative) {
      setSpecificDllOrder(natives, firstDll, secondDll)
    }
  }
}

export function updateLoadDependencies(packages: ModPackage[], natives: ModNative[]): void {
  const enabledPackageIds = new Set(packages.filter((p) => p.enabled).map((p) => p.id))
  const enabledNativeIds = new Set(natives.filter((n) => n.enabled).map((n) => path.basename(n.path)))

  for (const pkg of packages) {
    if (pkg.loadAfter) {
      pkg.loadAfter = pkg.loadAfter.filter((dep) => enabledPackageIds.has(dep.id))
      if (pkg.loadAfter.length === 0) pkg.loadAfter = undefined
    }
    if (pkg.loadBefore) {
      pkg.loadBefore = pkg.loadBefore.filter((dep) => enabledPackageIds.has(dep.id))
      if (pkg.loadBefore.length === 0) pkg.loadBefore = undefined
    }
  }

  for (const nat of natives) {
    if (nat.loadBefore) {
      nat.loadBefore = nat.loadBefore.filter((dep) => enabledNativeIds.has(dep.id))
      if (nat.loadBefore.length === 0) nat.loadBefore = undefined
    }
    if (nat.loadAfter) {
      nat.loadAfter = nat.loadAfter.filter((dep) => enabledNativeIds.has(dep.id))
      if (nat.loadAfter.length === 0) nat.loadAfter = undefined
    }
  }

  ensureSpecificDllOrders(natives)
}

/**
 * 保存配置时自动应用依赖引擎，并实现双向兼容
 * 1. 同步 external_mods.json（前端移除的项不再次出现，但不删除源文件）
 * 2. 依赖引擎排序
 * 3. 写入 me3p/mods-state.json
 * 4. 写入 me3p/config.toml
 * 5. 写入 Mods/current.me3
 */
export async function saveModsWithDependencies(
  packages: ModPackage[],
  natives: ModNative[],
  revision?: unknown
): Promise<boolean> {
  return withDataLock(async () => {
    await assertRevision(revision)
    try {
      if (currentGameId() !== 'nightreign' || hasManagedProfile())
        throw Error('Expected Nightreign default profile')
      validateLegacyState({ packages, natives })
      const external = await loadExternalMods()
      const currentExternalPackageIds = new Set(packages.filter((p) => p.isExternal).map((p) => p.id))
      const currentExternalNativeNames = new Set(
        natives.filter((n) => n.isExternal).map((n) => path.basename(n.path))
      )

      // 移除非当前活跃的外部项登记（但不删除物理文件）
      for (const key of Object.keys(external.packages)) {
        if (!currentExternalPackageIds.has(key)) {
          delete external.packages[key]
          delete external.modComments[key]
        }
      }
      for (const key of Object.keys(external.natives)) {
        if (!currentExternalNativeNames.has(key)) {
          delete external.natives[key]
          delete external.nativeComments[key]
        }
      }

      for (const pkg of packages.filter((p) => p.isExternal)) {
        external.packages[pkg.id] = pkg.source
        external.modComments[pkg.id] = pkg.comment || ''
      }
      for (const nat of natives.filter((n) => n.isExternal)) {
        const name = path.basename(nat.path)
        external.natives[name] = nat.path
        external.nativeComments[name] = nat.comment || ''
      }
      // Never mutate the saved dependency graph when a user temporarily disables an entry.
      const launchPackages = structuredClone(packages),
        launchNatives = structuredClone(natives)
      updateLoadDependencies(launchPackages, launchNatives)
      orderedMods(launchPackages)
      orderedMods(launchNatives)
      await replaceFiles([
        {
          file: path.join(getModsDir(), 'external_mods.json'),
          data: JSON.stringify(
            {
              packages: external.packages,
              natives: external.natives,
              mod_comments: external.modComments,
              native_comments: external.nativeComments,
            },
            null,
            2
          ),
        },
        { file: getModsStatePath(), data: checkedProfileText(JSON.stringify({ packages, natives }, null, 2)) },
        ...(await legacyProfileChange(
          getMe3ConfigTomlPath(),
          generateTomlConfig(launchPackages, launchNatives),
          getCurrentMe3ConfigPath()
        )),
        ...(await legacyProfileChange(
          getCurrentMe3ConfigPath(),
          generatePythonToml(launchPackages, launchNatives)
        )),
      ])
      return true
    } catch (error) {
      if (error instanceof RecoveryError) throw error
      return false
    }
  })
}

// ─── ME3 路径智能选择 ────────────────────────────

export async function getMe3ExecutablePath(probe?: {
  fullExecutable: string | null
  fullVersion: string | null
  portableVersion: string | null
}): Promise<string | null> {
  const me3Dir = getMe3pDir()
  const me3Exe = path.join(me3Dir, 'bin', 'me3.exe')

  const preferences = await managerSettings()
  if (preferences.source === 'custom') return customMe3(preferences.me3Path!)
  if (preferences.source === 'portable') {
    if (!hasToolFiles(me3Dir, ['bin/me3.exe', 'bin/me3-launcher.exe']))
      throw Error('Selected portable ME3 is missing / 所选便携版 ME3 不可用')
    return me3Exe
  }
  const fullPath = probe ? probe.fullExecutable : await fullMe3Executable()
  if (preferences.source === 'full') {
    if (!fullPath) throw Error('Selected ME3 installation is missing / 所选安装版 ME3 不可用')
    return fullPath
  }
  let fullAvailable = false
  let fullVersion: string | null = null
  if (fullPath) {
    try {
      fullVersion = probe ? probe.fullVersion : await queryToolVersion(fullPath)
      fullAvailable = true
    } catch {}
  }

  let portableAvailable = false
  let portableVersion: string | null = null
  if (hasToolFiles(me3Dir, ['bin/me3.exe', 'bin/me3-launcher.exe'])) {
    portableAvailable = true
    try {
      portableVersion = probe ? probe.portableVersion : await queryToolVersion(me3Exe)
    } catch {}
    if (!portableVersion) {
      const vf = path.join(me3Dir, 'version.json')
      if (await fs.pathExists(vf)) {
        try {
          const data = await fs.readJson(vf)
          portableVersion = data.version || null
        } catch {}
      }
    }
  }

  if (fullAvailable && portableAvailable) {
    if (portableVersion && fullVersion) {
      return newerRelease(portableVersion, fullVersion) ? me3Exe : fullPath
    } else if (portableVersion) return me3Exe
    else if (fullVersion) return fullPath
    else return fullPath
  } else if (fullAvailable) return fullPath
  else if (portableAvailable) return me3Exe
  return null
}
