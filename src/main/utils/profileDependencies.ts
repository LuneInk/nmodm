import * as path from 'node:path'
import { parse, stringify } from 'smol-toml'
import { currentGameId } from './gameContext'
import { gameDefinition } from '../../shared/games'
import { parseProfile, type ProfileDocument } from './profileCodec'

function dependencyId(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1024) throw Error('Invalid Nexus link')
  const url = new URL(value)
  const match = url.pathname.match(/^\/([a-z0-9]+)\/mods\/([1-9]\d{0,8})\/?$/)
  if (
    url.protocol !== 'https:' ||
    !['www.nexusmods.com', 'nexusmods.com'].includes(url.host) ||
    url.username ||
    url.password ||
    !match ||
    match[1] !== gameDefinition(currentGameId()).nexus
  )
    throw Error('Nexus link belongs to another game or is invalid / Nexus 链接无效或不属于当前游戏')
  return match[2]
}

/** Link-only community profiles are install instructions. Keep them disabled and
 * distinct until the user explicitly picks an installed package or DLL for the entry. */
export function parseImportedProfile(text: string) {
  const doc = parse(text) as ProfileDocument
  let count = 0
  const pending = (entry: ProfileDocument, native: boolean) => {
    if (!entry || typeof entry !== 'object' || !entry.nexus_link) return
    const id = dependencyId(entry.nexus_link)
    if (entry.path || entry.source) return
    const label = 'Nexus-' + id + '-' + ++count
    entry.path = 'mods/' + label + (native ? '/' + label + '.dll' : '')
    entry.enabled = false
    entry.nmodm_pending = true
    if (!native && !entry.id && doc.profileVersion !== 'v2') entry.id = label
  }
  if (doc.profileVersion === 'v2' && doc.mods) {
    for (const [key, entry] of Object.entries(doc.mods as Record<string, ProfileDocument>)) {
      pending(
        entry,
        /\.dll$/i.test(key) ||
          entry?.kind === 'native' ||
          entry?.type === 'native' ||
          entry?.load_early !== undefined ||
          entry?.initializer !== undefined
      )
    }
  } else {
    for (const key of ['native', 'natives', 'package', 'packages'])
      if (Array.isArray(doc[key])) {
        for (const entry of doc[key]) pending(entry, key.startsWith('native'))
      }
  }
  return parseProfile(count ? stringify(doc) : text, currentGameId())
}

export function profileRequirements(doc: ProfileDocument) {
  const rows = []
  for (const section of ['packages', 'natives'] as const) {
    for (const [index, entry] of doc[section].entries()) {
      if (!entry.nexus_link && !entry.config_overrides && !entry.user_prompts) continue
      const id = entry.nexus_link ? dependencyId(entry.nexus_link) : undefined
      const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 240) : '')
      const prompts = Array.isArray(entry.user_prompts)
        ? entry.user_prompts
            .slice(0, 30)
            .map((p: ProfileDocument) => ({
              key: text(p?.key),
              label: text(p?.label),
              description: text(p?.description),
              required: p?.required === true,
              type: text(p?.type),
            }))
            .filter((p: ProfileDocument) => p.key)
        : []
      const configs = (Array.isArray(entry.config) ? entry.config : [entry.config]).map(text).filter(Boolean)
      const hint = text(entry.nexus_file_name)
      rows.push({
        section,
        index,
        id,
        name: text(entry.install_name) || hint || text(entry.id) || path.basename(entry.path),
        hint,
        folder: text(entry.mod_folder),
        pending: !!entry.nmodm_pending,
        path: entry.path,
        prompts,
        configs,
        overrides: entry.config_overrides || {},
      })
    }
  }
  return rows
}
