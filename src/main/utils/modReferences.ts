import * as path from 'node:path'
import * as fs from 'fs-extra'
import { currentGameId } from './gameContext'
import {
  getDefaultModsDir,
  getModsDir,
  getModsStatePath,
  getGameWorkspaceDir,
  getDefaultMe3ConfigPath,
  getPresetsDir,
} from './paths'
import { profileFilePath, readProfileIndex } from './profilePaths'
import { createModPathInspector } from './modPathAccess'
import { readProfileText } from './boundedText'
import { parseProfile, stringifyProfile, type ProfileDocument } from './profileCodec'
import { scanDllFiles } from './modManager'
import { renderGameProfile } from './gameProfile'
import { orderedMods } from './modOrder'
import type { FileChange } from './fileTransaction'

const key = (file: string) => path.resolve(file).toLowerCase()
const portable = (file: string) => file.replace(/\\/g, '/')
const inside = (parent: string, item: string) =>
  key(parent) === key(item) || key(item).startsWith(key(parent) + path.sep)
const relative = (base: string, file: string, original: string) =>
  path.isAbsolute(original) ? file : portable(path.relative(base, file) || '.')

/** Prepare related changes before a directory moves. Caller commits them under the data lock. */
export async function modReferenceChanges(
  name: string,
  incoming: string,
  newName = name,
  report?: Set<string>
): Promise<FileChange[]> {
  const root = getModsDir(),
    source = path.join(root, name),
    target = path.join(root, newName)
  const oldFiles = scanDllFiles(source, name).map((p) => path.relative(name, p))
  const newFiles = scanDllFiles(incoming, newName).map((p) => path.relative(newName, p))
  const absent = (a: string[], b: string[]) => a.filter((x) => !b.some((y) => x.toLowerCase() === y.toLowerCase()))
  const removed = absent(oldFiles, newFiles),
    added = absent(newFiles, oldFiles)
  if (!report && !removed.length && newName === name) return []
  const replacement = removed.length === 1 && added.length === 1 ? added[0] : undefined
  const changes: FileChange[] = []
  const game = currentGameId(),
    workspace = getGameWorkspaceDir(),
    defaultRoot = getDefaultModsDir()
  const inspect = await createModPathInspector()
  const registry = readProfileIndex(workspace, game)
  const existing = async (file: string) => (await inspect(file))?.isFile() === true

  // Rebase references by their resolved paths, never by a bare DLL name.
  function update(doc: ProfileDocument, base: string, json: boolean, label: string, legacy = false) {
    let changed = false
    for (const kind of ['packages', 'natives'] as const) {
      const entries = doc[kind] || [],
        idChanges = new Map<string, string>()
      const native = kind === 'natives'
      const field = json && !native ? 'source' : 'path'
      const idOf = (entry: ProfileDocument) => (native ? path.basename(entry[field]) : entry.id)
      const originalIds = entries.map(idOf)
      for (const entry of entries) {
        const original = entry[field]
        let file = path.resolve(base, original)
        if (!path.isAbsolute(original) && legacy && !original.startsWith('..')) {
          file = path.resolve(defaultRoot, original.replace(/^Mods[\\/]/i, ''))
        }
        if (!inside(source, file)) continue
        if (report) {
          if (entry.enabled !== false) report.add(label)
          continue
        }
        let sub = path.relative(source, file)
        if (native && removed.some((p) => p.toLowerCase() === sub.toLowerCase())) {
          if (!replacement) {
            if (entry.enabled !== false && !entry.optional)
              throw Error(
                'Disable or replace the missing DLL first / 请先禁用缺失的 DLL: ' + label + ' · ' + original
              )
            continue
          }
          sub = replacement
        }
        const oldId = idOf(entry)
        const destination = path.join(target, sub)
        const rebase = relative(base, destination, original)
        if (rebase !== original) {
          entry[field] = rebase
          if (json) delete entry.missing
          if (!native && entry.id === name) entry.id = newName
          if (oldId && oldId !== idOf(entry)) idChanges.set(oldId, idOf(entry))
          changed = true
        }
      }
      for (const entry of entries) {
        for (const field of json ? ['loadAfter', 'loadBefore'] : ['load_after', 'load_before']) {
          for (const dep of entry[field] || []) {
            if (!idChanges.has(dep.id)) continue
            if (originalIds.filter((id: string) => id === dep.id).length > 1)
              throw Error('Ambiguous dependency: ' + dep.id)
            dep.id = idChanges.get(dep.id)
          }
        }
      }
      if (changed) {
        const paths = entries.map((entry: ProfileDocument) => key(path.resolve(base, entry[field])))
        if (new Set(paths).size !== paths.length) throw Error('Update would duplicate a Mod path: ' + label)
        if (json) orderedMods(entries)
        else {
          const enabled = entries
            .filter((item: ProfileDocument) => item.enabled !== false)
            .map(idOf)
            .filter(Boolean)
          if (new Set(enabled).size !== enabled.length) throw Error('Duplicate Mod identifier: ' + label)
        }
      }
    }
    return changed
  }

  const stateFile = getModsStatePath(),
    defaultFile = getDefaultMe3ConfigPath()
  if (await existing(stateFile)) {
    const state = JSON.parse(await readProfileText(stateFile))
    const before = game === 'nightreign' ? '' : renderGameProfile(state)
    if (update(state, defaultRoot, true, 'Default')) {
      changes.push({ file: stateFile, data: JSON.stringify(state, null, 2) })
      if (game !== 'nightreign') {
        if ((await readProfileText(defaultFile)) !== before)
          throw Error('Default Profile was changed outside Nmodm')
        changes.push({ file: defaultFile, data: renderGameProfile(state) })
      }
    }
  }
  async function updateToml(file: string, label: string, legacy = false) {
    if (!(await existing(file))) return
    const raw = await readProfileText(file)
    const doc = parseProfile(raw, game)
    if (!update(doc, path.dirname(file), false, label, legacy)) return
    const header = raw.match(/^(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*/)?.[0] || ''
    const data = header + stringifyProfile(doc)
    parseProfile(data, game)
    changes.push({ file, data })
  }
  for (const profile of registry.profiles) await updateToml(profileFilePath(workspace, profile.id), profile.name)
  if (game === 'nightreign') {
    await updateToml(defaultFile, 'Default', true)
    await updateToml(path.join(defaultRoot, 'current.me3'), 'current.me3', true)
    const presets = getPresetsDir()
    if ((await inspect(presets))?.isDirectory()) {
      for (const filename of await fs.readdir(presets)) {
        if (/\.me3$/i.test(filename)) await updateToml(path.join(presets, filename), filename, true)
      }
    }
  } else {
    const presets = path.join(workspace, 'presets')
    if ((await inspect(presets))?.isDirectory()) {
      for (const filename of await fs.readdir(presets)) {
        if (!/^[0-9a-f-]{36}\.json$/.test(filename)) continue
        const file = path.join(presets, filename)
        if (!(await existing(file))) continue
        const preset = JSON.parse(await readProfileText(file))
        if (update(preset.state, preset.modsRoot || defaultRoot, true, preset.name))
          changes.push({ file, data: JSON.stringify(preset, null, 2) })
      }
    }
  }
  return changes
}

export async function modUsers(name: string) {
  const labels = new Set<string>()
  await modReferenceChanges(name, path.join(getModsDir(), name), name, labels)
  return [...labels]
}
