import { app } from 'electron'
import * as path from 'node:path'
import * as fs from 'fs-extra'
import { progress } from './managerJobs'
import { getHttpsJson, downloadHttpsFile, getHttpsBytes } from './boundedHttps'
import { createModPathInspector } from './modPathAccess'
import { getGameWorkspaceDir } from './paths'

export function nexusId(value: unknown, domain: string) {
  if (typeof value !== 'string') throw Error('Invalid Nexus Mod ID')
  let id = value.trim()
  if (id.startsWith('https://')) {
    const url = new URL(id)
    const parts = url.pathname.split('/')
    if (
      url.port ||
      url.password ||
      url.username ||
      !['www.nexusmods.com', 'nexusmods.com'].includes(url.hostname) ||
      parts[1] !== domain ||
      parts[2] !== 'mods'
    )
      throw Error('Nexus link does not match this game')
    id = parts[3]
  }
  if (!/^[1-9]\d{0,8}$/.test(id)) throw Error('Invalid Nexus Mod ID')
  return id
}

const maxBytes = 384 * 1024 * 1024
export function nexusHeaders(key: unknown) {
  if (typeof key !== 'string' || !/^[\x21-\x7e]{10,512}$/.test(key)) throw Error('Invalid Nexus API key')
  return {
    apikey: key,
    accept: 'application/json',
    'Application-Name': 'Nmodm',
    'Application-Version': app.getVersion(),
  }
}
const base = (domain: string) => 'https://api.nexusmods.com/v1/games/' + domain + '/mods/'
export async function nexusMods(domain: string, term: unknown, key: unknown) {
  if (typeof term !== 'string' || term.length > 500) throw Error('Invalid search')
  const auth = nexusHeaders(key)
  let rows: any[]
  if (!term || /^\d+$/.test(term) || /^https?:/i.test(term)) {
    const endpoint = term ? nexusId(term, domain) : 'latest_added'
    const data = await getHttpsJson(base(domain) + endpoint + '.json', 15000, auth)
    rows = Array.isArray(data) ? data : [data]
  } else {
    const query =
      'query FindMods($text: String!, $domain: String!) { mods(filter: { name: [{ value: $text, op: WILDCARD }], gameDomainName: [{ value: $domain, op: EQUALS }] }, count: 20) { nodes { modId name version author } } }'
    const data = await getHttpsJson(
      'https://api.nexusmods.com/v2/graphql',
      15000,
      { ...auth, 'Content-Type': 'application/json' },
      JSON.stringify({ query, variables: { text: term, domain } })
    )
    if (data.errors || !Array.isArray(data.data?.mods?.nodes)) throw Error('Nexus search unavailable')
    rows = data.data.mods.nodes
  }
  return rows.slice(0, 20).map((d) => ({
    id: nexusId(String(d.mod_id ?? d.modId), domain),
    name: String(d.name || '').slice(0, 150),
    version: String(d.version || '').slice(0, 40),
    author: String(d.author || '').slice(0, 80),
  }))
}

export interface NexusFile {
  id: number
  name: string
  version?: string
  size?: number
  label?: string
}
export async function nexusFiles(domain: string, value: unknown, key: unknown): Promise<NexusFile[]> {
  const data = await getHttpsJson(base(domain) + nexusId(value, domain) + '/files.json', 15000, nexusHeaders(key))
  if (!Array.isArray(data?.files)) throw Error('Nexus file list unavailable')
  return data.files
    .filter(
      (f: any) =>
        Number.isSafeInteger(f.file_id) &&
        f.file_id > 0 &&
        typeof f.file_name === 'string' &&
        /^[^<>:"/\\|?*\x00-\x1f]{1,160}\.(zip|7z|rar)$/i.test(f.file_name) &&
        !/^(archived|removed)$/i.test(f.category_name) &&
        !(Number(f.size_in_bytes) > maxBytes)
    )
    .slice(0, 80)
    .map((f: any) => ({
      id: f.file_id,
      name: f.file_name,
      ...(f.version ? { version: String(f.version).slice(0, 50) } : {}),
      ...(f.name ? { label: String(f.name).slice(0, 150) } : {}),
      ...(Number.isSafeInteger(f.size_in_bytes) ? { size: f.size_in_bytes } : {}),
    }))
}

export function nexusDownloadURL(uri: string) {
  const url = new URL(uri)
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !['.nexusmods.com', '.nexus-cdn.com', '.nexus-cdn.net'].some((suffix) => url.hostname.endsWith(suffix))
  ) {
    throw Error('Unexpected Nexus download host')
  }
  return url.href
}
export async function fetchNexus<T>(
  domain: string,
  id: string,
  key: unknown,
  file: NexusFile,
  install: (source: string) => Promise<T>
) {
  const links = await getHttpsJson(
    base(domain) + nexusId(id, domain) + '/files/' + file.id + '/download_link.json',
    15000,
    nexusHeaders(key)
  )
  if (typeof links?.[0]?.URI !== 'string') throw Error('No direct download link')
  const url = nexusDownloadURL(links[0].URI)
  const workspace = getGameWorkspaceDir()
  const inspect = await createModPathInspector()
  await inspect(workspace)
  await fs.ensureDir(workspace)
  const folder = await fs.mkdtemp(path.join(workspace, '.nexus-'))
  try {
    // Never use a remote path or forward API credentials to a CDN.
    const target = path.join(folder, 'Nexus-' + id + '-' + file.id + path.extname(file.name).toLowerCase())
    progress('download', file.name)
    await downloadHttpsFile(url, target, maxBytes, 120000)
    return await install(target)
  } finally {
    await fs.remove(folder).catch(() => {})
  }
}

export async function nexusDetails(domain: string, value: unknown, key: unknown) {
  const id = nexusId(value, domain)
  const data = await getHttpsJson(base(domain) + id + '.json', 15000, nexusHeaders(key))
  if (String(data?.mod_id) !== id) throw Error('Unexpected Nexus Mod')
  let image: string | null = null
  try {
    const url = new URL(data.picture_url)
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      ['staticdelivery.nexusmods.com', 'images.nexusmods.com'].includes(url.hostname)
    ) {
      const bytes = await getHttpsBytes(url.href, 3 * 1024 * 1024)
      const header = bytes.subarray(0, 12).toString('hex')
      const mime = header.startsWith('ffd8ff')
        ? 'jpeg'
        : header.startsWith('89504e470d0a1a0a')
          ? 'png'
          : /^52494646.{8}57454250/.test(header)
            ? 'webp'
            : null
      if (mime) image = 'data:image/' + mime + ';base64,' + bytes.toString('base64')
    }
  } catch {
    /* A blocked thumbnail must not hide the Mod details. */
  }
  return {
    id,
    image,
    name: String(data.name || '').slice(0, 160),
    author: String(data.author || '').slice(0, 100),
    summary: String(data.summary || '').slice(0, 1200),
    version: String(data.version || '').slice(0, 50),
    updated: String(data.updated_time || '').slice(0, 10),
    endorsements: Number(data.endorsement_count) || 0,
    downloads: Number(data.mod_downloads) || 0,
  }
}
