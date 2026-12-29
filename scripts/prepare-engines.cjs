#!/usr/bin/env node
// Build-time downloads only. None of these files are discovered or executed at build time.
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const { setTimeout: delay } = require('node:timers/promises')
const AdmZip = require('adm-zip')
const bundles = require('../src-tauri/crates/engines/bundles.json')

const output = path.resolve(__dirname, '../resources/engines')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const maxBytes = 16 * 1024 * 1024
const allowed = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'])

// Retry a complete GET, never a partial archive. Redirects share the deadline.
async function retryDownload(fetchArchive, wait = delay) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchArchive()
    } catch (error) {
      const transient =
        ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code) ||
        (error.code === 'ABORT_ERR' && error.cause?.name === 'TimeoutError') ||
        [408, 502, 503, 504].includes(error.statusCode)
      if (!transient || attempt >= 2) throw error
      const ms = attempt === 0 ? 1000 : 3000
      console.warn('Temporary engine download failure. Retrying in ' + ms + ' ms.')
      await wait(ms)
    }
  }
}

async function download(url, hops = 0, signal = AbortSignal.timeout(90_000)) {
  const address = new URL(url)
  if (
    hops > 4 ||
    address.protocol !== 'https:' ||
    address.username ||
    address.password ||
    address.port ||
    !allowed.has(address.hostname)
  ) {
    throw new Error('Unexpected engine archive host or redirect')
  }
  const res = await new Promise((resolve, reject) => {
    const request = https.get(
      address,
      {
        headers: { 'User-Agent': 'Nmodm-build', 'Accept-Encoding': 'identity' },
        signal,
      },
      resolve,
    )
    request.on('error', reject)
  })
  if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
    res.destroy()
    return download(new URL(res.headers.location, address), hops + 1, signal)
  }
  if (res.statusCode !== 200 || Number(res.headers['content-length']) > maxBytes) {
    res.destroy()
    const error = new Error('Unexpected response for engine ZIP (HTTP ' + res.statusCode + ')')
    if (!res.headers['retry-after']) error.statusCode = res.statusCode
    throw error
  }
  const chunks = []
  let size = 0
  for await (const chunk of res) {
    size += chunk.length
    if (size > maxBytes) throw new Error('Oversize engine ZIP')
    chunks.push(chunk)
  }
  if (!res.complete) throw Object.assign(new Error('Truncated engine ZIP'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
  return Buffer.concat(chunks)
}

function unpack(bytes, bundle) {
  if (sha256(bytes) !== bundle.sha256) throw new Error('Archive SHA-256 mismatch')
  // Only look up names from the checked-in manifest. No paths or symlinks from the ZIP.
  const entries = new AdmZip(bytes).getEntries()
  return Object.entries(bundle.files).map(([name, hash]) => {
    const matches = entries.filter((entry) => entry.entryName === name)
    if (matches.length !== 1 || matches[0].isDirectory || matches[0].header.size > maxBytes)
      throw new Error('Missing or unexpected engine entry ' + name)
    const data = matches[0].getData()
    if (sha256(data) !== hash) throw new Error('Entry SHA-256 mismatch for ' + name)
    return { name, data }
  })
}

async function stat(file) {
  try {
    return await fs.lstat(file)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function check(verify) {
  const missing = new Set()
  const directories = new Set([output])
  const files = new Map()
  for (const [id, bundle] of Object.entries(bundles)) {
    for (const [name, hash] of Object.entries(bundle.files)) {
      const file = path.join(output, id, name)
      if (!file.startsWith(output + path.sep) || files.has(file)) throw new Error('Bad engine manifest')
      files.set(file, { id, hash })
      for (let dir = path.dirname(file); dir !== output; dir = path.dirname(dir)) directories.add(dir)
    }
  }
  for (const dir of [path.dirname(output), ...directories]) {
    const info = await stat(dir)
    if (!info) continue
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unexpected engine folder ' + dir)
    if (dir !== path.dirname(output)) {
      for (const child of await fs.readdir(dir)) {
        const file = path.join(dir, child)
        if (!directories.has(file) && !files.has(file)) throw new Error('Unlisted engine resource ' + file)
      }
    }
  }
  for (const [file, { id, hash }] of files) {
    const info = await stat(file)
    if (!info) {
      if (verify) throw new Error('Missing engine resource ' + file)
      missing.add(id)
      continue
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes || sha256(await fs.readFile(file)) !== hash)
      throw new Error('Changed engine resource. Inspect before rebuilding: ' + file)
  }
  return missing
}

async function main() {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg !== '--verify')) throw new Error('Usage: node scripts/prepare-engines.cjs [--verify]')
  const missing = await check(args.includes('--verify'))
  if (missing.size) http.setGlobalProxyFromEnv?.()
  for (const id of missing) {
    const bundle = bundles[id]
    console.log('Downloading verified release ' + id + ' ' + bundle.version)
    const contents = unpack(await retryDownload(() => download(bundle.url)), bundle)
    for (const { name, data } of contents) {
      const file = path.join(output, id, name)
      if (await stat(file)) continue
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, data, { flag: 'wx' })
    }
  }
  await check(true)
  console.log(
    'Verified engine binaries and licenses: ' +
      Object.entries(bundles)
        .map(([id, bundle]) => id + ' ' + bundle.version)
        .join(', '),
  )
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { unpack, retryDownload }
