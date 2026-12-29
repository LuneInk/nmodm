import * as path from 'path'
import { parse, stringify } from 'smol-toml'
import { gameDefinition, type GameId } from '../../shared/games'

export type ProfileDocument = Record<string, any>

const GAME_ALIASES: Record<string, readonly string[]> = {
  'elden-ring': ['eldenring', 'er', 'elden-ring'],
  sekiro: ['sekiro', 'sdt'],
  ds3: ['darksouls3', 'ds3'],
  armoredcore6: ['armoredcore6', 'ac6'],
  nightreign: ['nightreign', 'nr', 'nightrein'],
}

const ALL_GAME_ALIASES = new Set([
  'darksouls3', 'ds3',
  'sekiro', 'sdt',
  'eldenring', 'er', 'elden-ring',
  'armoredcore6', 'ac6',
  'nightreign', 'nr', 'nightrein',
])

function isRecord(value: unknown): value is ProfileDocument {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function fail(message: string): never {
  throw new Error(`Invalid profile: ${message}`)
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => cloneValue(item)) as T
  if (value instanceof Date) {
    const DateType = value.constructor as new (date: string) => Date
    return new DateType(value.toISOString()) as T
  }
  if (isRecord(value)) {
    const copy: ProfileDocument = {}
    for (const [key, child] of Object.entries(value)) copy[key] = cloneValue(child)
    return copy as T
  }
  return value
}

function validateBoolean(document: ProfileDocument, key: string, location: string): void {
  if (hasOwn(document, key) && typeof document[key] !== 'boolean') {
    fail(`${location}.${key} must be a boolean`)
  }
}

function validateNullableBoolean(document: ProfileDocument, key: string): void {
  if (hasOwn(document, key) && document[key] !== null && typeof document[key] !== 'boolean') {
    fail(`${key} must be a boolean or null`)
  }
}

function validateDependencies(value: unknown, location: string): void {
  if (!Array.isArray(value)) fail(`${location} must be an array`)
  value.forEach((dependency, index) => {
    if (!isRecord(dependency)) fail(`${location}[${index}] must be a table`)
    if (typeof dependency.id !== 'string' || dependency.id.length === 0) {
      fail(`${location}[${index}].id must be a non-empty string`)
    }
    if (typeof dependency.optional !== 'boolean') {
      fail(`${location}[${index}].optional must be a boolean`)
    }
  })
}

function validateInitializer(value: unknown, location: string): void {
  if (!isRecord(value)) fail(`${location} must be a table`)
  const keys = Object.keys(value)
  if (keys.length !== 1) fail(`${location} must contain exactly function or delay`)
  if (hasOwn(value, 'function')) {
    if (typeof value.function !== 'string') fail(`${location}.function must be a string`)
    return
  }
  if (hasOwn(value, 'delay')) {
    if (!isRecord(value.delay) || Object.keys(value.delay).length !== 1) {
      fail(`${location}.delay must contain only ms`)
    }
    if (!Number.isInteger(value.delay.ms) || value.delay.ms < 0) {
      fail(`${location}.delay.ms must be a non-negative integer`)
    }
    return
  }
  fail(`${location} must contain function or delay`)
}

function normalizeEntries(document: ProfileDocument, plural: 'natives' | 'packages', legacy: 'native' | 'package'): void {
  if (hasOwn(document, plural) && hasOwn(document, legacy)) {
    fail(`${plural} and legacy ${legacy} sections are ambiguous when used together`)
  }
  const sourceKey = hasOwn(document, plural) ? plural : hasOwn(document, legacy) ? legacy : null
  const entries = sourceKey === null ? [] : document[sourceKey]
  if (!Array.isArray(entries)) fail(`${sourceKey} must be an array`)
  document[plural] = entries.map((entry: unknown, index: number) => {
    if (typeof entry === 'string') return { path: entry }
    if (!isRecord(entry)) fail(`${sourceKey}[${index}] must be a table or path string`)
    return entry
  })
  if (sourceKey === legacy) delete document[legacy]
}

function normalizePackageSources(document: ProfileDocument): void {
  document.packages.forEach((entry: ProfileDocument, index: number) => {
    if (!hasOwn(entry, 'source')) return
    if (typeof entry.source !== 'string' || entry.source.length === 0) {
      fail(`packages[${index}].source must be a non-empty string`)
    }
    if (hasOwn(entry, 'path') && entry.path !== entry.source) {
      fail(`packages[${index}] has conflicting path and source values`)
    }
    entry.path = entry.source
    delete entry.source
  })
}

/** Older Nmodm/ME3 writers used a symbol string and omitted required-dependency flags. */
function normalizeLegacyOptions(document: ProfileDocument): void {
  for (const entry of [...document.packages, ...document.natives]) {
    for (const field of ['load_before', 'load_after']) {
      if (!Array.isArray(entry[field])) continue
      for (const dependency of entry[field]) {
        if (isRecord(dependency) && !hasOwn(dependency, 'optional')) dependency.optional = false
      }
    }
  }
  for (const entry of document.natives) {
    if (typeof entry.initializer === 'string') entry.initializer = { function: entry.initializer }
  }
}

function validateSupports(document: ProfileDocument, gameId?: GameId): void {
  if (!hasOwn(document, 'supports')) return
  if (!Array.isArray(document.supports)) fail('supports must be an array')
  document.supports.forEach((support: unknown, index: number) => {
    if (!isRecord(support)) fail(`supports[${index}] must be a table`)
    if (typeof support.game !== 'string' || !ALL_GAME_ALIASES.has(support.game.toLowerCase())) {
      fail(`supports[${index}].game is not a recognized game`)
    }
    if (hasOwn(support, 'since') && support.since !== null && typeof support.since !== 'string') {
      fail(`supports[${index}].since must be a string or null`)
    }
  })
  if (gameId && document.supports.length > 0) {
    const aliases = GAME_ALIASES[gameDefinition(gameId).baseGame || gameId]
    const compatible = document.supports.some((support: ProfileDocument) => aliases.includes(support.game.toLowerCase()))
    if (!compatible) fail(`profile does not support game ${gameId}`)
  }
}

function validateDebugProperty(value: unknown, location: string): void {
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return
  if (!isRecord(value)) fail(`${location} contains an unsupported value`)
  for (const [key, child] of Object.entries(value)) validateDebugProperty(child, `${location}.${key}`)
}

function validateKnownFields(document: ProfileDocument, gameId?: GameId): void {
  if (document.profileVersion !== 'v1') fail('canonical profileVersion must be v1')
  validateSupports(document, gameId)

  if (hasOwn(document, 'savefile') && document.savefile !== null && typeof document.savefile !== 'string') {
    fail('savefile must be a string or null')
  }
  validateNullableBoolean(document, 'start_online')
  validateNullableBoolean(document, 'disable_arxan')
  validateNullableBoolean(document, 'mem_patch')
  if (hasOwn(document, 'mem_patch_heap_size') && document.mem_patch_heap_size !== null
    && (!Number.isInteger(document.mem_patch_heap_size) || document.mem_patch_heap_size < 0)) {
    fail('mem_patch_heap_size must be a non-negative integer or null')
  }
  if (hasOwn(document, 'debug_properties')) {
    if (!isRecord(document.debug_properties)) fail('debug_properties must be a table')
    validateDebugProperty(document.debug_properties, 'debug_properties')
  }

  document.natives.forEach((entry: ProfileDocument, index: number) => {
    if (typeof entry.path !== 'string' || entry.path.length === 0) {
      fail(`natives[${index}].path must be a non-empty string`)
    }
    validateBoolean(entry, 'enabled', `natives[${index}]`)
    validateBoolean(entry, 'optional', `natives[${index}]`)
    validateBoolean(entry, 'load_early', `natives[${index}]`)
    if (hasOwn(entry, 'initializer')) validateInitializer(entry.initializer, `natives[${index}].initializer`)
    if (hasOwn(entry, 'finalizer') && typeof entry.finalizer !== 'string') {
      fail(`natives[${index}].finalizer must be a string`)
    }
    if (hasOwn(entry, 'load_before')) validateDependencies(entry.load_before, `natives[${index}].load_before`)
    if (hasOwn(entry, 'load_after')) validateDependencies(entry.load_after, `natives[${index}].load_after`)
  })

  document.packages.forEach((entry: ProfileDocument, index: number) => {
    if (typeof entry.path !== 'string' || entry.path.length === 0) {
      fail(`packages[${index}].path must be a non-empty string`)
    }
    if (hasOwn(entry, 'id') && entry.id !== null && typeof entry.id !== 'string') {
      fail(`packages[${index}].id must be a string or null`)
    }
    validateBoolean(entry, 'enabled', `packages[${index}]`)
    if (hasOwn(entry, 'load_before')) validateDependencies(entry.load_before, `packages[${index}].load_before`)
    if (hasOwn(entry, 'load_after')) validateDependencies(entry.load_after, `packages[${index}].load_after`)
  })
}

function normalizeV1(input: ProfileDocument): ProfileDocument {
  if (hasOwn(input, 'mods')) fail('a mods table requires profileVersion v2; it cannot be loaded as v1')
  const document = cloneValue(input)
  document.profileVersion = 'v1'
  normalizeEntries(document, 'natives', 'native')
  normalizeEntries(document, 'packages', 'package')
  normalizePackageSources(document)
  normalizeLegacyOptions(document)
  return document
}

function mergeGameTable(document: ProfileDocument, game: ProfileDocument): void {
  for (const [key, value] of Object.entries(game)) {
    if (hasOwn(document, key) && !valuesEqual(document[key], value)) {
      fail(`v2 game.${key} conflicts with root ${key}; conversion is ambiguous`)
    }
    document[key] = cloneValue(value)
  }
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left instanceof Date && right instanceof Date) return left.toISOString() === right.toISOString()
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => valuesEqual(value, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    return leftKeys.length === rightKeys.length
      && leftKeys.every(key => hasOwn(right, key) && valuesEqual(left[key], right[key]))
  }
  return false
}

function convertV2(input: ProfileDocument): ProfileDocument {
  for (const key of ['native', 'natives', 'package', 'packages']) {
    if (hasOwn(input, key)) fail(`v2 ${key} cannot be combined with the mods table`)
  }
  if (hasOwn(input, 'game') && !isRecord(input.game)) fail('v2 game must be a table')
  if (hasOwn(input, 'mods') && !isRecord(input.mods)) fail('v2 mods must be a table')

  const document: ProfileDocument = {}
  for (const [key, value] of Object.entries(input)) {
    if (key !== 'profileVersion' && key !== 'game' && key !== 'mods') document[key] = cloneValue(value)
  }
  if (isRecord(input.game)) mergeGameTable(document, input.game)

  document.profileVersion = 'v1'
  document.natives = []
  document.packages = []
  const mods = input.mods as ProfileDocument | undefined
  const converted = new Map<string, { entry: ProfileDocument, kind: 'native' | 'package', runtimeId: string }>()
  const nativeRuntimeIds = new Map<string, string>()
  const packageRuntimeIds = new Set<string>()
  for (const [identity, rawEntry] of Object.entries(mods ?? {})) {
    if (!isRecord(rawEntry)) fail(`v2 mod ${identity} is not representable because it is not a table`)
    if (typeof rawEntry.path !== 'string' || rawEntry.path.length === 0) {
      fail(`v2 mod ${identity} is not representable without a path`)
    }
    if (hasOwn(rawEntry, 'id') && rawEntry.id !== identity) {
      fail(`v2 mod ${identity} has a conflicting id; dependency identity is ambiguous`)
    }
    const entry = cloneValue(rawEntry)
    const original = entry.nmodm_original_id ?? identity
    if (typeof original !== 'string' || !original) fail('invalid v2 identifier')
    delete entry.nmodm_original_id
    entry.id = original
    const kind = rawEntry.path.toLowerCase().endsWith('.dll') ? 'native' : 'package'
    const runtimeId = kind === 'native' ? path.win32.basename(rawEntry.path) : original
    if (kind === 'native') {
      const collisionKey = runtimeId.toLowerCase()
      if (nativeRuntimeIds.has(collisionKey)) {
        fail(`v2 native ${identity} has an ambiguous DLL basename ${runtimeId}`)
      }
      nativeRuntimeIds.set(collisionKey, runtimeId)
    } else {
      if (packageRuntimeIds.has(runtimeId.toLowerCase())) fail('ambiguous v2 package id')
      packageRuntimeIds.add(runtimeId.toLowerCase())
    }
    converted.set(identity, { entry, kind, runtimeId })
  }

  for (const { entry, kind } of converted.values()) {
    for (const key of ['load_before', 'load_after']) {
      if (!Array.isArray(entry[key])) continue
      for (const dependency of entry[key]) {
        if (!isRecord(dependency) || typeof dependency.id !== 'string') continue
        const target = converted.get(dependency.id)
        // ME3 Manager's options dialog writes DLL filenames, its writer uses stems as keys.
        const byName = kind === 'native' && nativeRuntimeIds.get(dependency.id.toLowerCase())
        if (byName && target && target.runtimeId !== byName) fail('ambiguous v2 DLL dependency')
        if (!target) {
          if (byName) dependency.id = byName
          continue
        }
        if (target.kind !== kind) {
          fail(`v2 dependency ${dependency.id} crosses native/package kinds and is not representable`)
        }
        dependency.id = target.runtimeId
      }
    }
    if (kind === 'native') document.natives.push(entry)
    else document.packages.push(entry)
  }
  return document
}

export function parseProfile(content: string, gameId: GameId): ProfileDocument {
  const parsed = parse(content)
  if (!isRecord(parsed)) fail('TOML root must be a table')
  const version = hasOwn(parsed, 'profileVersion') ? parsed.profileVersion : 'v1'
  if (typeof version !== 'string') fail('profileVersion must be a string')

  let document: ProfileDocument
  if (version === 'v1') document = normalizeV1(parsed)
  else if (version === 'v2') document = convertV2(parsed)
  else fail(`unsupported profileVersion ${version}`)

  normalizePackageSources(document)
  normalizeLegacyOptions(document)
  validateKnownFields(document, gameId)
  if (version === 'v2' && hasOwn(document, 'launch')) {
    if (typeof document.launch !== 'string' || !ALL_GAME_ALIASES.has(document.launch.toLowerCase())) fail('unknown v2 launch target')
    const launch = document.launch.toLowerCase()
    if (!GAME_ALIASES[gameDefinition(gameId).baseGame || gameId].includes(launch)) {
      fail(`profile launch target does not match game ${gameId}`)
    }
  }
  return document
}

export function stringifyProfile(document: ProfileDocument): string {
  if (!isRecord(document)) fail('document must be a table')
  const canonical = normalizeV1(document)
  if (hasOwn(document, 'profileVersion') && document.profileVersion !== 'v1') {
    fail('only v1 profiles can be stringified')
  }
  validateKnownFields(canonical)
  return stringify(canonical)
}

function relocatePath(value: string, sourceDir: string, targetDir: string): string {
  if (path.win32.isAbsolute(value) || path.posix.isAbsolute(value)) return value
  const windowsStyle = path.win32.isAbsolute(sourceDir) || path.win32.isAbsolute(targetDir)
  const pathApi = windowsStyle ? path.win32 : path
  const absolute = pathApi.resolve(sourceDir, value)
  return pathApi.relative(targetDir, absolute) || '.'
}

export function relocateProfile(
  document: ProfileDocument,
  sourceDir: string,
  targetDir: string,
): ProfileDocument {
  const relocated = cloneValue(document)
  for (const section of ['natives', 'packages'] as const) {
    if (!Array.isArray(relocated[section])) continue
    for (const entry of relocated[section]) {
      if (isRecord(entry) && typeof entry.path === 'string') {
        entry.path = relocatePath(entry.path, sourceDir, targetDir)
      }
    }
  }
  return relocated
}

/** Interchange only. ME3 launches always consume the canonical v1 file. */
export function exportInterchange(document: ProfileDocument, gameId: GameId): string {
  const canonical = normalizeV1(document)
  const { profileVersion: _version, natives, packages, ...game } = canonical
  const mods: ProfileDocument = Object.create(null)
  // The reference reader splits even quoted keys at the first dot.
  // Keep keys dot-free, with a reversible ID for consumers that preserve extra fields.
  const aliases = new Map<string, string>()
  const used = new Set<string>()
  function put(id: string, entry: ProfileDocument, implicitStem?: string) {
    if (!id || hasOwn(entry,'nmodm_original_id')) fail('ambiguous v2 Mod identifier')
    const base = (implicitStem || id).replace(/\./g,'_')
    if (['__proto__','prototype','constructor'].includes(base)) fail('reserved v2 identifier')
    let key = base, serial = 1
    if (used.has(key.toLowerCase()) && !implicitStem && key === id && mods[key]?.id === id) fail('ambiguous v2 Mod identifier')
    while (used.has(key.toLowerCase())) key = base + '_' + (++serial)
    used.add(key.toLowerCase())
    if (hasOwn(entry,'id') && entry.id !== key) {
      entry.nmodm_original_id = entry.id
      delete entry.id
    }
    mods[key] = entry
    return key
  }
  for (const item of packages) {
    if (item.path.toLowerCase().endsWith('.dll')) fail('package path would be interpreted as a DLL')
    const id = item.id ?? path.win32.basename(item.path)
    if (aliases.has(id)) fail('duplicate v2 package')
    aliases.set(id, put(id, item))
  }
  for (const item of packages) {
    for (const deps of [item.load_after, item.load_before]) {
      for (const dep of deps ?? []) dep.id = aliases.get(dep.id) ?? dep.id
    }
  }
  for (const item of natives) {
    if (!item.path.toLowerCase().endsWith('.dll')) fail('native path cannot be represented as a DLL')
    const filename = path.win32.basename(item.path)
    put(item.id ?? filename, item, item.id ? undefined : filename.slice(0,-4))
    // Preserve native dependencies as filenames for ME3 Manager.
  }
  const output = stringify({ profileVersion: 'v2', game, mods })
  const restored = parseProfile(output, gameId)
  for (const section of ['natives', 'packages']) {
    const entries = document[section] || []
    if (entries.length !== restored[section].length) fail('v2 entry count changed')
    restored[section].forEach((entry: ProfileDocument, index: number) => {
      if (!hasOwn(entries[index], 'id')) delete entry.id
      if (!valuesEqual(entry, entries[index])) fail('v2 conversion would change Mod settings')
    })
  }
  return output
}
