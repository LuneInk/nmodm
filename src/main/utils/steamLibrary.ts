import * as fs from 'fs-extra'
import * as path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { GAME_DEFINITIONS, type GameId } from '../../shared/games'
import { createModPathInspector } from './modPathAccess'
import { replaceFiles, withDataLock } from './fileTransaction'
import { managerSettings } from './managerSettings'
import { queryWindowsProcesses } from './windowsProcesses'

const layouts: Record<GameId, string> = {
  nightreign: 'ELDEN RING NIGHTREIGN/Game',
  'elden-ring': 'ELDEN RING/Game',
  sekiro: 'Sekiro',
  ds3: 'DARK SOULS III/Game',
  armoredcore6: 'ARMORED CORE VI FIRES OF RUBICON/Game',
}
export async function steamRoot(settings?: { steamPath: string | null }) {
  const custom = (settings ?? (await managerSettings())).steamPath
  if (custom) return custom
  try {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
    const { stdout } = await promisify(execFile)(
      reg,
      ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'],
      { windowsHide: true, timeout: 4000 }
    )
    const root = stdout.match(/SteamPath\s+REG_SZ\s+([^\r\n]+)/i)?.[1].trim()
    if (root && path.isAbsolute(root)) return path.normalize(root)
  } catch {
    /* Use the standard installation if the registry is unavailable. */
  }
  return path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam')
}

export async function discoverSteam(root: string) {
  const inspect = await createModPathInspector()
  const locations = new Set([root])
  const config = path.join(root, 'steamapps', 'libraryfolders.vdf')
  const meta = await inspect(config)
  if (meta?.isFile() && meta.size < 2 * 1024 * 1024) {
    for (const match of (await fs.readFile(config, 'utf8')).matchAll(/"path"\s+"([^"\r\n]+)"/gi)) {
      if (locations.size >= 64) break
      locations.add(match[1].replace(/\\\\/g, '\\'))
    }
  }
  const found: Partial<Record<GameId, string>> = {}
  for (const location of locations) {
    if (!path.isAbsolute(location)) continue
    for (const game of GAME_DEFINITIONS) {
      const file = path.join(location, 'steamapps', 'common', layouts[game.id], game.executable)
      if (!found[game.id] && (await inspect(file).catch(() => null))?.isFile()) found[game.id] = file
    }
  }
  return found
}

// Preserve existing binary KeyValues records byte-for-byte. Refuse unknown layouts.
const header = Buffer.from('\0shortcuts\0')
const end = Buffer.from([8])
const str = (key: string, value: string) => Buffer.from('\x01' + key + '\0' + value + '\0')
function integer(key: string, value: number) {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32LE(value >>> 0)
  return Buffer.concat([Buffer.from('\x02' + key + '\0'), bytes])
}
export interface Shortcut {
  name: string
  executable: string
  args: string[]
  cwd: string
  profileKey?: string
}
export function appendShortcut(data: Buffer | null, shortcut: Shortcut) {
  const input = data ?? Buffer.concat([header, end, end])
  const invalid = () => {
    throw Error('Unrecognized shortcuts.vdf, original preserved')
  }
  if (!input.subarray(0, header.length).equals(header)) invalid()
  let cursor = header.length,
    next = 0
  const read = () => {
    const pos = input.indexOf(0, cursor)
    if (pos < 0) invalid()
    const text = input.toString('utf8', cursor, pos)
    cursor = pos + 1
    return text
  }
  const exe = '"' + shortcut.executable + '"'
  if (
    [shortcut.executable, shortcut.cwd, ...shortcut.args].some((v) => /["\x00-\x1f]/.test(v)) ||
    shortcut.name.includes('\0')
  )
    invalid()
  const args = shortcut.args.map((v) => (/\s/.test(v) ? '"' + v + '"' : v)).join(' ')
  type Field = { start: number; end: number }
  const fieldsAt = new Map<string, Field>()
  const ids = new Set<number>(),
    names = new Set<string>()
  let existing: Map<string, Field> | undefined
  function record(depth: number): Record<string, string> {
    if (depth > 8) invalid()
    const values: Record<string, string> = Object.create(null)
    while (cursor < input.length) {
      const start = cursor
      const type = input[cursor++]
      if (type === 8) return values
      const key = read().toLowerCase()
      if (type === 0) record(depth + 1)
      else if (type === 1) {
        values[key] = read()
        if (!depth) fieldsAt.set(key, { start, end: cursor })
      } else if ([2, 3, 4, 6, 7].includes(type)) {
        if (!depth && key === 'appid' && type === 2 && cursor + 4 <= input.length)
          ids.add(input.readUInt32LE(cursor))
        cursor += type === 7 ? 8 : 4
      } else invalid()
    }
    throw Error('Truncated shortcuts.vdf')
  }
  let duplicate = false
  while (input[cursor] === 0) {
    cursor++
    const index = read()
    if (!/^\d{1,8}$/.test(index)) invalid()
    next = Math.max(next, Number(index) + 1)
    fieldsAt.clear()
    const fields = record(0)
    if (fields.appname) names.add(fields.appname.toLowerCase())
    if (shortcut.profileKey && fields.nmodmprofile === shortcut.profileKey) {
      existing = new Map(fieldsAt)
      if (
        fields.exe === exe &&
        fields.launchoptions === args &&
        fields.appname === shortcut.name &&
        fields.startdir === '"' + shortcut.cwd + '"'
      )
        duplicate = true
      names.delete(fields.appname?.toLowerCase())
    } else if (fields.exe === exe && fields.launchoptions === args) duplicate = true
  }
  if (input[cursor] !== 8 || input[cursor + 1] !== 8 || cursor + 2 !== input.length) invalid()
  if (duplicate) return null
  let name = shortcut.name,
    appid = 0
  for (let n = 1; ; n++) {
    name = shortcut.name + (n === 1 ? '' : ' (' + n + ')')
    if (names.has(name.toLowerCase())) continue
    let crc = 0xffffffff
    for (const byte of Buffer.from(exe + name)) {
      crc ^= byte
      for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    appid = (~crc | 0x80000000) >>> 0
    if (existing || !ids.has(appid)) break
  }
  if (existing) {
    // Update only the fields Nmodm owns. Keep the Steam ID, artwork, tags and history.
    const changes = [
      ['AppName', name],
      ['Exe', exe],
      ['LaunchOptions', args],
      ['StartDir', '"' + shortcut.cwd + '"'],
    ].map(([key, value]) => {
      const offset = existing!.get(key.toLowerCase())
      if (!offset) throw Error('Incomplete Nmodm shortcut')
      return { ...offset, data: str(key, value) }
    })
    let updated = input
    for (const item of changes.sort((a, b) => b.start - a.start))
      updated = Buffer.concat([updated.subarray(0, item.start), item.data, updated.subarray(item.end)])
    return updated.equals(input) ? null : updated
  }
  return Buffer.concat([
    input.subarray(0, cursor),
    Buffer.from('\0' + next + '\0'),
    integer('appid', appid),
    str('AppName', name),
    str('Exe', exe),
    ...(shortcut.profileKey ? [str('NmodmProfile', shortcut.profileKey)] : []),
    str('StartDir', '"' + shortcut.cwd + '"'),
    str('icon', ''),
    str('ShortcutPath', ''),
    str('LaunchOptions', args),
    integer('IsHidden', 0),
    integer('AllowDesktopConfig', 1),
    integer('AllowOverlay', 1),
    Buffer.from('\0tags\0'),
    str('0', 'Nmodm'),
    end,
    end,
    end,
    end,
  ])
}
export async function steamAccounts(root: string) {
  const inspect = await createModPathInspector()
  const data = path.join(root, 'userdata')
  if (!(await inspect(data))?.isDirectory()) return []
  const result: string[] = []
  for (const id of await fs.readdir(data)) {
    if (/^\d{1,18}$/.test(id) && (await inspect(path.join(data, id, 'config')).catch(() => null))?.isDirectory())
      result.push(id)
  }
  return result
}

export async function saveShortcut(folder: string, shortcut: Shortcut) {
  return (await saveShortcuts([folder], shortcut)) > 0
}
export async function saveShortcuts(folders: string[], shortcut: Shortcut) {
  if (!folders.length || folders.length > 100 || new Set(folders).size !== folders.length)
    throw Error('Select Steam accounts')
  const inspect = await createModPathInspector()
  const targets: string[] = []
  for (const folder of folders) {
    if (!/^\d+$/.test(path.basename(folder)) || path.basename(path.dirname(folder)).toLowerCase() !== 'userdata')
      throw Error('Select Steam/userdata/<account number>')
    const file = path.join(folder, 'config', 'shortcuts.vdf')
    if (!(await inspect(path.dirname(file)))?.isDirectory()) throw Error('Steam config not found')
    targets.push(file)
  }
  return withDataLock(async () => {
    if ((await queryWindowsProcesses()).some((p) => p.name === 'steam.exe'))
      throw Error('请先退出 Steam / Exit Steam first')
    const changes: Array<{ file: string; data: Buffer }> = []
    let updated = 0
    for (const file of targets) {
      const stat = await inspect(file)
      if (stat && (!stat.isFile() || stat.size > 8 * 1024 * 1024)) throw Error('Invalid shortcuts file')
      const original = stat ? await fs.readFile(file) : null
      const data = appendShortcut(original, shortcut)
      if (!data) continue
      if (original) changes.push({ file: file + '.nmodm-' + randomUUID() + '.bak', data: original })
      changes.push({ file, data })
      updated++
    }
    await replaceFiles(changes)
    return updated
  })
}
