import * as fs from 'fs-extra'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { parse, stringify } from 'smol-toml'
import { readProfileText, MAX_PROFILE_TEXT_BYTES } from './boundedText'
import { createModPathInspector } from './modPathAccess'
import { getModsDir } from './paths'
import { replaceFiles, withDataLock } from './fileTransaction'

const isConfig = (file: string) =>
  /\.(?:ini|cfg|toml|json|conf)$/i.test(file) && !/(?:^|[\\/])(?:\.|external_mods\.json$|nmodm\.json$)/i.test(file)
const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex')
const portable = (file: string) => file.replace(/\\/g, '/')
const inside = (root: string, file: string) =>
  path
    .resolve(file)
    .toLowerCase()
    .startsWith(path.resolve(root).toLowerCase() + path.sep)
export function child(root: string, input: unknown) {
  if (
    typeof input !== 'string' ||
    !input ||
    /[<>:"|?*\x00-\x1f]/.test(input) ||
    input
      .split(/[\\/]/)
      .some(
        (p) => !p || p.startsWith('.') || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)
      )
  )
    throw Error('Invalid Mod path')
  const file = path.resolve(root, input)
  if (!inside(root, file)) throw Error('Invalid Mod location')
  return file
}

export async function listModFiles(dir: string, limit = 5000) {
  const inspect = await createModPathInspector()
  if (!(await inspect(dir))?.isDirectory()) throw Error('Mod directory unavailable / 找不到 Mod 目录')
  const files: Array<{ name: string; config: boolean; size: number }> = []
  let count = 0,
    truncated = false
  async function visit(base: string, depth: number) {
    if (depth > 16 || count > limit) {
      truncated = true
      return
    }
    for (const entry of await fs.readdir(base, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      if (++count > limit) {
        truncated = true
        return
      }
      const file = path.join(base, entry.name)
      if (entry.isDirectory()) await visit(file, depth + 1)
      else if (entry.isFile() && !/\.nmodm\.bak$/i.test(entry.name)) {
        const name = portable(path.relative(dir, file))
        const stat = await fs.lstat(file)
        if (stat.isFile())
          files.push({ name, config: isConfig(name) && stat.size <= MAX_PROFILE_TEXT_BYTES, size: stat.size })
      }
    }
  }
  await visit(dir, 0)
  return { files, truncated }
}
export async function modFilePath(input: unknown, folder: boolean) {
  const file = child(getModsDir(), input)
  const stat = await (await createModPathInspector())(file)
  if (!stat || !(folder ? stat.isDirectory() : stat.isFile())) throw Error('Mod file unavailable / 找不到 Mod 文件')
  return file
}
async function configSource(input: unknown) {
  const file = await modFilePath(input, false)
  if (typeof input !== 'string' || !/[\\/]/.test(input) || !isConfig(input))
    throw Error('Unsupported Mod configuration file')
  const contents = await readProfileText(file)
  if (/[\0\ufffd]/.test(contents)) throw Error('Only UTF-8 text is supported / 仅支持 UTF-8 文本')
  return { file, contents }
}
export async function getModConfig(input: unknown) {
  const { contents } = await configSource(input)
  return { content: contents.replace(/^\ufeff/, ''), version: fingerprint(contents) }
}
export async function saveModConfig(input: unknown, version: unknown, value: unknown) {
  return withDataLock(async () => {
    const { file, contents } = await configSource(input)
    if (version !== fingerprint(contents)) throw Error('Configuration changed on disk / 磁盘文件已更改')
    if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > MAX_PROFILE_TEXT_BYTES)
      throw Error('Invalid Mod configuration')
    if (/\.toml$/i.test(file)) parse(value)
    if (/\.json$/i.test(file)) JSON.parse(value)
    const data =
      (contents.startsWith('\ufeff') ? '\ufeff' : '') +
      (contents.includes('\r\n') ? value.replace(/\r?\n/g, '\r\n') : value)
    if (Buffer.byteLength(data) > MAX_PROFILE_TEXT_BYTES) throw Error('Configuration exceeds 2 MiB')
    await replaceFiles([
      { file: file + '.nmodm.bak', data: contents },
      { file, data },
    ])
    return { version: fingerprint(data) }
  })
}

// Keep existing user values for shared keys. The incoming file supplies schema, new
// defaults and comments. Never import prototypes or write to the previous version.
export function mergeConfiguration(file: string, previous: string, incoming: string): string {
  const bom = incoming.startsWith('\ufeff') ? '\ufeff' : ''
  const old = previous.replace(/^\ufeff/, ''),
    next = incoming.replace(/^\ufeff/, '')
  if (/[\0\ufffd]/.test(old) || /[\0\ufffd]/.test(next)) throw Error('Config encoding not supported')
  if (/\.(json|toml)$/i.test(file)) {
    const json = /\.json$/i.test(file)
    const decode = (text: string) => (json ? JSON.parse(text) : parse(text))
    const before = decode(old),
      after = decode(next)
    const object = (v: any) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
    const keep = (a: any, b: any, depth: number) => {
      if (depth > 32 || !object(a) || !object(b)) return
      for (const k of Object.keys(b)) {
        if (['__proto__', 'constructor', 'prototype'].includes(k) || !Object.prototype.hasOwnProperty.call(a, k))
          continue
        if (object(b[k])) keep(a[k], b[k], depth + 1)
        else if (
          a[k] != null &&
          b[k] != null &&
          typeof a[k] === typeof b[k] &&
          Array.isArray(a[k]) === Array.isArray(b[k])
        )
          b[k] = a[k]
      }
    }
    keep(before, after, 0)
    return bom + (json ? JSON.stringify(after, null, 2) + '\n' : stringify(after))
  }
  const settings = new Map<string, string>()
  const process = (text: string, collect: boolean) => {
    let section = ''
    return text
      .split(/(\r?\n)/)
      .map((line) => {
        const group = line.match(/^\s*\[([^\]]+)\]/)
        if (group) section = group[1].trim().toLowerCase()
        const part = line.match(/^(\s*([^=;#\s][^=]*?)\s*=\s*)(.*?)(\s+[;#].*)?$/)
        if (!part) return line
        const key = section + '\0' + part[2].trim().toLowerCase()
        if (collect) settings.set(key, part[3])
        if (collect || !settings.has(key)) return line
        return part[1] + settings.get(key) + (part[4] || '')
      })
      .join('')
  }
  process(old, true)
  return bom + process(next, false)
}
export async function mergeCandidates(previous: string, incoming: string) {
  const inspect = await createModPathInspector()
  const result: Array<{ name: string; data: string }> = []
  let total = 0
  for (const file of (await listModFiles(incoming, 20000)).files) {
    if (!file.config) continue
    const source = child(previous, file.name)
    const stat = await inspect(source)
    if (
      !stat?.isFile() ||
      stat.size > MAX_PROFILE_TEXT_BYTES ||
      (total += file.size + stat.size) > 16 * 1024 * 1024
    )
      continue
    const after = await readProfileText(child(incoming, file.name))
    const before = await readProfileText(source)
    if (before === after) continue
    try {
      const data = mergeConfiguration(file.name, before, after)
      if (data !== after && Buffer.byteLength(data) <= MAX_PROFILE_TEXT_BYTES)
        result.push({ name: file.name, data })
    } catch {
      /* Unrecognized formats remain recoverable from the full backup. */
    }
  }
  return result
}
