import { createHash } from 'node:crypto'
import { readProfileText } from './boundedText'
import { replaceFiles, withDataLock } from './fileTransaction'
import { createModPathInspector } from './modPathAccess'

const fields = {
  healthScaling: 'health_scaling',
  damageScaling: 'damage_scaling',
  postureScaling: 'posture_scaling',
}
type Scaling = Record<keyof typeof fields, number>
const keys = Object.keys(fields) as Array<keyof Scaling>

async function read(file: string, required: boolean) {
  const stat = await (await createModPathInspector())(file)
  if (!stat && required) throw Error('Missing Mods/SeamlessCoop/nrsc_settings.ini')
  const text = stat ? await readProfileText(file) : ''
  if (/[\u0000\ufffd]/.test(text)) throw Error('Expected UTF-8 / 请使用 UTF-8 编码')
  return { text, version: createHash('sha256').update(file).update('\0').update(text).digest('hex') }
}
const matcher = (name: string) =>
  new RegExp('^([ \\t]*' + name + '[ \\t]*=[ \\t]*)(\\d+)(?=[ \\t]*(?:[;#]|$))', 'im')

// Limit edits to the SCALING section. Unsectioned files from older versions
// may also have these values at the start of the document.
function region(input: string) {
  const start = [...input.matchAll(/^[ \t]*\[scaling\][ \t]*(?:[;#][^\r\n]*)?/gim)]
  if (start.length > 1) throw Error('Ambiguous SCALING sections / 存在重复的 SCALING 段')
  const from = start[0]?.index ?? 0
  const content = input.slice(from)
  const end = content.slice(start[0]?.[0].length || 0).search(/^[ \t]*\[/m)
  const to = end < 0 ? input.length : from + (start[0]?.[0].length || 0) + end
  const body = input.slice(from, to)
  for (const key of keys) {
    const pattern = new RegExp('^[ \\t]*' + fields[key] + '[ \\t]*=', 'gim')
    if ([...body.matchAll(pattern)].length > 1) throw Error('Duplicate setting / 配置项重复: ' + fields[key])
  }
  return { before: input.slice(0, from), body, after: input.slice(to) }
}

export async function loadScaling(file: string) {
  const { text, version } = await read(file, true)
  const { body } = region(text.replace(/^\ufeff/, ''))
  const settings = {} as Scaling
  for (const key of keys) settings[key] = Number(body.match(matcher(fields[key]))?.[2] ?? 100)
  return { settings, version }
}
export function saveScaling(file: string, settings: Scaling & { version?: string }) {
  return withDataLock(async () => {
    const { text, version } = await read(file, false)
    if (settings.version !== undefined && version !== settings.version)
      throw Error('Settings changed. Reopen the editor / 配置已变更，请重新打开')
    const nl = text.includes('\r\n') ? '\r\n' : '\n'
    const bom = text.startsWith('\ufeff') ? '\ufeff' : ''
    const sectionText = region(text.slice(bom.length))
    let body = sectionText.body
    const missing: string[] = []
    for (const key of keys) {
      if (!Number.isFinite(settings[key])) throw Error('Invalid scaling / 缩放值无效')
      const value = Math.max(1, Math.min(1000, Math.trunc(settings[key])))
      const pattern = matcher(fields[key])
      if (pattern.test(body)) body = body.replace(pattern, (_, prefix) => prefix + value)
      else {
        if (new RegExp('^[ \\t]*' + fields[key] + '[ \\t]*=', 'im').test(body))
          throw Error('Invalid setting / 无法解析 ' + fields[key])
        missing.push(fields[key] + '=' + value)
      }
    }
    if (missing.length) {
      const section = /^\s*\[scaling\][^\r\n]*/im
      const add = nl + missing.join(nl)
      if (section.test(body)) body = body.replace(section, (match) => match + add)
      else {
        if (body && !body.endsWith('\n')) body += nl
        if (!keys.some((key) => matcher(fields[key]).test(body))) body += '[SCALING]' + nl
        body += missing.join(nl) + nl
      }
    }
    if (sectionText.after && !body.endsWith('\n')) body += nl
    await replaceFiles([{ file, data: bom + sectionText.before + body + sectionText.after }])
  })
}
