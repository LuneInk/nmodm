import type { RequirementList } from '../../shared/profiles'
import * as path from 'node:path'
import { stringify, parse } from 'smol-toml'
import { currentGameId } from './gameContext'
import { validateEdit, profileEditor } from './profileManager'
import { profileRequirements } from './profileDependencies'
import { parseProfile, stringifyProfile, type ProfileDocument } from './profileCodec'
import { scanModsDirectory } from './modManager'
import { child, getModConfig } from './modFiles'
import { replaceFiles, withDataLock, type FileChange } from './fileTransaction'
import { getMe3ConfigTomlPath, getModsDir } from './paths'
import { MAX_PROFILE_TEXT_BYTES, readProfileText } from './boundedText'

const normalize = (name: string) => name.replace(/\\/g, '/').toLowerCase()
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
function checkedKey(key: string) {
  if (
    !key ||
    key.length > 160 ||
    /[\x00-\x1f\[\]=;#]/.test(key) ||
    ['__proto__', 'constructor', 'prototype'].includes(key)
  )
    throw Error('Invalid configuration key')
  return key
}
export function applySettings(file: string, text: string, values: Record<string, unknown>) {
  const overrides = new Map<string, Map<string, string | number | boolean>>()
  const put = (key: string, value: unknown) => {
    const dot = key.lastIndexOf('.')
    const name = checkedKey(key.slice(dot + 1))
    const section = dot > 0 ? checkedKey(key.slice(0, dot)) : ''
    if (
      (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') ||
      /[\x00-\x1f]/.test(String(value)) ||
      String(value).length > 2048
    )
      throw Error('Invalid setting value')
    if (!overrides.has(section)) overrides.set(section, new Map())
    overrides.get(section)!.set(name, value)
  }
  for (const [key, value] of Object.entries(values)) {
    if (object(value)) for (const [child, content] of Object.entries(value)) put(key + '.' + child, content)
    else put(key, value)
  }
  const bom = text.startsWith('\ufeff') ? '\ufeff' : ''
  const raw = text.slice(bom.length)
  const newline = raw.includes('\r\n') ? '\r\n' : '\n'
  if (/\.(toml|json)$/i.test(file)) {
    const json = /\.json$/i.test(file)
    const data = json ? JSON.parse(raw) : parse(raw)
    if (!object(data)) throw Error('Expected a configuration object')
    for (const [section, settings] of overrides) {
      let target: Record<string, unknown> = data
      if (section)
        for (const part of section.split('.')) {
          checkedKey(part)
          if (!Object.prototype.hasOwnProperty.call(target, part)) target[part] = {}
          if (!object(target[part])) throw Error('Invalid settings section')
          target = target[part] as Record<string, unknown>
        }
      for (const [key, value] of settings) target[key] = value
    }
    return bom + (json ? JSON.stringify(data, null, 2) : stringify(data as any)).replace(/\r?\n/g, newline)
  }
  const lines = raw.split(/\r?\n/)
  for (const [section, settings] of overrides) {
    let start = section ? lines.findIndex((line) => line.match(/^\s*\[(.*?)\]/)?.[1].trim() === section) : -1
    if (section && start < 0) {
      start = lines.length
      lines.push('[' + section + ']')
    }
    let end = start + 1
    for (; end < lines.length && !/^\s*\[/.test(lines[end]); end++) {
      const match = lines[end].match(/^(\s*([^;#=\s][^=]*?)\s*=\s*)(.*?)(\s+[;#].*)?$/)
      if (!match || !settings.has(match[2].trim())) continue
      const key = match[2].trim()
      lines[end] = match[1] + String(settings.get(key)) + (match[4] || '')
      settings.delete(key)
    }
    lines.splice(end, 0, ...[...settings].map(([key, value]) => key + '=' + String(value)))
  }
  return bom + lines.join(newline)
}

export async function requirements(id: unknown): Promise<RequirementList> {
  const editor = await profileEditor(id)
  const rows = profileRequirements(parseProfile(editor.content, currentGameId()))
  if (!editor.active || !rows.length) return { rows, version: editor.version, packages: [], natives: [] }
  const current = await scanModsDirectory()
  return {
    rows,
    version: editor.version,
    packages: current.packages.filter((p) => !p.missing && !p.isExternal).map((p) => p.source),
    natives: current.natives.filter((n) => !n.missing && !n.isExternal).map((n) => n.path),
  }
}

export async function bindRequirement(id: unknown, payload: unknown) {
  if (!object(payload)) throw Error('Missing Mod selection')
  const editor = await profileEditor(id)
  if (id === 'default' || !editor.active || editor.version !== payload.version)
    throw Error('Activate this profile and refresh first / 请先启用并刷新配置')
  const section = payload.section
  if (section !== 'natives' && section !== 'packages') throw Error('Unknown entry')
  const doc = parseProfile(editor.content, currentGameId())
  const row = profileRequirements(doc).find((r) => r.section === section && r.index === payload.index)
  const location = payload.location
  if (!row || typeof location !== 'string') throw Error('Select a matching local file / 请选择对应的本机文件')
  const available = await requirements(id)
  if (!available[section].includes(location)) throw Error('Unavailable Mod / Mod 不可用')
  const file = child(getModsDir(), location)
  const entry = doc[section][row.index]
  const changes: FileChange[] = []
  const edits: Record<string, unknown> = Object.create(null)
  if (object(row.overrides)) Object.assign(edits, row.overrides)
  for (const prompt of row.prompts) {
    const value = object(payload.answers) ? payload.answers[prompt.key] : undefined
    if (prompt.required && (value == null || value === ''))
      throw Error('Required setting / 必填项: ' + prompt.label)
    if (value != null && value !== '') edits[prompt.key] = value
  }
  if (Object.keys(edits).length) {
    if (
      typeof payload.config !== 'string' ||
      normalize(payload.config).split('/')[0] !== normalize(location).split('/')[0]
    )
      throw Error('Select a configuration from this Mod / 请选择同一 Mod 的配置文件')
    const config = child(getModsDir(), payload.config)
    const checked = await getModConfig(payload.config)
    if (checked.version !== payload.configVersion) throw Error('Configuration changed / 配置文件已更改')
    const raw = await readProfileText(config)
    if (raw.replace(/^\ufeff/, '') !== checked.content) throw Error('Configuration changed')
    const updated = applySettings(config, raw, edits)
    if (Buffer.byteLength(updated) > MAX_PROFILE_TEXT_BYTES) throw Error('Configuration too large')
    changes.push({ file: config + '.nmodm.bak', data: raw }, { file: config, data: updated })
  }
  const base = path.dirname(editor.path)
  const previous = section === 'natives' ? path.basename(entry.path) : entry.id
  const next = section === 'natives' ? path.basename(file) : entry.id || path.basename(file)
  const conflicts = doc[section].filter(
    (e: ProfileDocument) => e !== entry && normalize(path.resolve(base, e.path)) === normalize(file)
  )
  if (conflicts.some((e: ProfileDocument) => e.enabled !== false || e.nexus_link))
    throw Error('This file is already assigned / 文件已被使用')
  doc[section] = doc[section].filter((e: ProfileDocument) => !conflicts.includes(e))
  entry.path = path.relative(base, file).replace(/\\/g, '/')
  if (section === 'packages') entry.id = next
  delete entry.nmodm_pending
  entry.enabled = true
  if (previous && next !== previous)
    for (const other of doc[section]) {
      for (const dep of [...(other.load_after || []), ...(other.load_before || [])])
        if (dep.id === previous) dep.id = next
    }
  const content = stringifyProfile(doc)
  if (Buffer.byteLength(content) > MAX_PROFILE_TEXT_BYTES) throw Error('Profile too large')
  validateEdit(parseProfile(content, currentGameId()), editor.path)
  return withDataLock(async () => {
    if (
      editor.path !== getMe3ConfigTomlPath() ||
      editor.content !== (await readProfileText(editor.path)) ||
      (changes.length && (await readProfileText(changes[1].file)) !== changes[0].data)
    )
      throw Error('Files changed during editing / 编辑时文件已更改')
    await replaceFiles([
      ...changes,
      { file: editor.path + '.bak', data: editor.content },
      { file: editor.path, data: content },
    ])
    return true
  })
}
