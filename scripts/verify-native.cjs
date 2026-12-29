'use strict'
// Verify a native Windows distribution as data. Never extract it or load an executable.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { inflateRawSync, crc32 } = require('node:zlib')
const root = path.resolve(__dirname, '..')
const MiB = 1024 * 1024
const MAX_ARCHIVE = 240 * MiB
const executable = 'Nmodm.exe'
const engineNames = {
  me3: ['bin/me3.exe', 'bin/me3-launcher.exe', 'bin/me3_mod_host.dll', 'LICENSE-MIT', 'LICENSE-APACHE'],
  yafsml: ['YAFSML.exe', 'YAFSML.dll', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
}
const notices = {
  'NOTICE.txt': 'docs/NATIVE-NOTICE.txt',
  'notices/THIRD-PARTY-LICENSES.txt': 'docs/NATIVE-LICENSES.txt',
  'notices/rar-reader-LICENSE.txt': 'src-tauri/crates/vault/NOTICES/rar-reader-LICENSE.txt',
  'notices/rar-reader-NOTICE.txt': 'src-tauri/crates/vault/NOTICES/rar-reader-NOTICE.txt',
}
function check(condition, message) {
  if (!condition) throw new Error(message)
}
function sha256(b) {
  return createHash('sha256').update(b).digest('hex')
}
function config(project = root) {
  const tauri = JSON.parse(readSafe(path.join(project, 'src-tauri/tauri.conf.json'), MiB))
  const cargo = readSafe(path.join(project, 'src-tauri/Cargo.toml'), MiB).toString('utf8')
  const version = tauri.version
  check(
    typeof version === 'string' &&
      /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version) &&
      version.length <= 64 &&
      tauri.productName === 'Nmodm' &&
      cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1] === version,
    'Native project versions do not match or are invalid',
  )
  const base = 'Nmodm-' + version + '-windows-x64'
  return { project, version, base, zip: base + '.zip', sums: base + '.SHA256SUMS' }
}
function regular(file, directory = false) {
  const absolute = path.resolve(file)
  check(!absolute.startsWith('\\\\'), 'A local release directory is required')
  let dir = path.parse(absolute).root
  const parts = absolute.slice(dir.length).split(path.sep).filter(Boolean)
  let info
  for (const [index, part] of parts.entries()) {
    dir = path.join(dir, part)
    info = fs.lstatSync(dir)
    check(!info.isSymbolicLink(), 'Links are not release inputs: ' + part)
    check(index === parts.length - 1 && !directory ? info.isFile() : info.isDirectory(), 'Invalid input: ' + part)
  }
  return info
}
function readSafe(file, max) {
  const { size } = regular(file)
  check(size > 0 && size <= max, 'Invalid release file size: ' + path.basename(file))
  const fd = fs.openSync(file, 'r')
  try {
    const before = fs.fstatSync(fd)
    check(before.isFile() && before.size === size, 'Release input changed')
    const data = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const n = fs.readSync(fd, data, offset, size - offset, offset)
      check(n > 0, 'Truncated release input')
      offset += n
    }
    const after = fs.fstatSync(fd)
    check(after.size === size && before.mtimeMs === after.mtimeMs, 'Release input changed')
    return data
  } finally {
    fs.closeSync(fd)
  }
}
function sourceFiles(settings) {
  const read = (name, max) => readSafe(path.join(settings.project, name), max)
  const files = new Map()
  const app = read('src-tauri/target/release/nmodm.exe', 160 * MiB)
  const manifest = read('src-tauri/windows-app-manifest.xml', 64 * 1024)
  verifyExe(app, settings.version, manifest)
  files.set(executable, app)
  const pins = JSON.parse(read('src-tauri/crates/engines/bundles.json', MiB))
  check(Object.keys(pins).length === 2, 'Unexpected engine bundle list')
  for (const [engine, names] of Object.entries(engineNames)) {
    const hashes = pins[engine]?.files
    check(hashes && Object.keys(hashes).length === names.length, 'Unexpected engine manifest')
    for (const name of names) {
      const key = 'resources/engines/' + engine + '/' + name
      const data = read(key, 64 * MiB)
      check(sha256(data) === hashes[name], 'Engine checksum mismatch: ' + key)
      files.set(key, data)
    }
  }
  for (const [key, name] of Object.entries(notices)) files.set(key, read(name, 4 * MiB))
  return { files, manifest }
}

// Walk RT_MANIFEST and RT_VERSION in the PE resource directory. Strings in the
// executable body, overlays and ZIP comments cannot satisfy these checks.
function peResources(b, subsystem) {
  check(b.length >= 256 && b.readUInt16LE(0) === 0x5a4d, 'Expected a PE executable')
  const pe = b.readUInt32LE(0x3c)
  check(pe >= 64 && pe + 24 <= b.length && b.readUInt32LE(pe) === 0x4550, 'Invalid PE signature')
  const count = b.readUInt16LE(pe + 6)
  const flags = b.readUInt16LE(pe + 22)
  const opt = pe + 24
  const size = b.readUInt16LE(pe + 20)
  check(b.readUInt16LE(pe + 4) === 0x8664 && flags & 2 && !(flags & 0x2000), 'Expected AMD64 Windows EXE')
  check(count > 0 && count <= 96 && size >= 136 && opt + size + count * 40 <= b.length, 'Invalid PE headers')
  check(b.readUInt16LE(opt) === 0x20b && b.readUInt16LE(opt + 68) === subsystem, 'Expected PE32+ Windows GUI release')
  check(b.readUInt32LE(opt + 108) >= 3, 'Missing PE resources')
  const sections = []
  for (let i = 0; i < count; i++) {
    const pos = opt + size + i * 40
    const start = b.readUInt32LE(pos + 12)
    const rawSize = b.readUInt32LE(pos + 16)
    const offset = b.readUInt32LE(pos + 20)
    check(offset + rawSize <= b.length, 'PE section outside file')
    sections.push({ start, rawSize, offset })
  }
  function locate(rva, length) {
    const matches = sections.filter((s) => rva >= s.start && rva + length <= s.start + s.rawSize)
    check(matches.length === 1, 'Invalid PE resource mapping')
    return matches[0].offset + rva - matches[0].start
  }
  const resourceSize = b.readUInt32LE(opt + 132)
  check(resourceSize >= 16 && resourceSize <= 64 * MiB, 'Invalid resource directory length')
  const base = locate(b.readUInt32LE(opt + 128), resourceSize)
  const inside = (offset, length) => {
    check(offset >= 0 && offset + length <= resourceSize, 'Out-of-bounds PE resource')
    return base + offset
  }
  function children(offset) {
    const pos = inside(offset, 16)
    const n = b.readUInt16LE(pos + 12) + b.readUInt16LE(pos + 14)
    check(n > 0 && n <= 1024, 'Invalid resource count')
    inside(offset, 16 + 8 * n)
    return Array.from({ length: n }, (_, i) => {
      const child = b.readUInt32LE(pos + 20 + 8 * i)
      return { id: b.readUInt32LE(pos + 16 + 8 * i), dir: !!(child & 0x80000000), offset: child & 0x7fffffff }
    })
  }
  const types = children(0)
  return (type) => {
    const hits = types.filter((item) => item.id === type)
    check(hits.length === 1 && hits[0].dir, 'Missing or duplicate PE resource ' + type)
    const names = children(hits[0].offset)
    check(names.length === 1 && names[0].id === 1 && names[0].dir, 'Ambiguous resource name')
    return children(names[0].offset).map((item) => {
      check(!item.dir, 'Unexpected resource level')
      const at = inside(item.offset, 16)
      const size = b.readUInt32LE(at + 4)
      check(size > 0 && size <= 64 * 1024, 'Invalid PE metadata length')
      const start = locate(b.readUInt32LE(at), size)
      check(start >= base && start + size <= base + resourceSize, 'Unexpected PE resource location')
      return b.subarray(start, start + size)
    })
  }
}
function verifyVersion(bytes, version) {
  const align = (n) => (n + 3) & ~3
  function block(pos, limit) {
    check(pos + 6 <= limit, 'Invalid version record')
    const end = pos + bytes.readUInt16LE(pos)
    const length = bytes.readUInt16LE(pos + 2)
    const kind = bytes.readUInt16LE(pos + 4)
    check(end <= limit && end > pos + 6 && kind <= 1, 'Invalid version record size')
    let cursor = pos + 6
    const key = cursor
    while (cursor + 2 <= end && bytes.readUInt16LE(cursor)) cursor += 2
    check(cursor + 2 <= end, 'Unterminated version field')
    const name = bytes.toString('utf16le', key, cursor)
    const start = align(cursor + 2)
    const valueEnd = start + (kind === 1 ? length * 2 : length)
    check(valueEnd <= end, 'Invalid version field length')
    return { name, start, valueEnd, end, kind }
  }
  function children(parent) {
    let pos = align(parent.valueEnd)
    const out = []
    while (pos + 6 <= parent.end) {
      const child = block(pos, parent.end)
      pos = align(child.end)
      out.push(child)
    }
    return out
  }
  const header = block(0, bytes.length)
  check(
    header.name === 'VS_VERSION_INFO' &&
      header.valueEnd - header.start === 52 &&
      bytes.readUInt32LE(header.start) === 0xfeef04bd,
    'Invalid VS_FIXEDFILEINFO',
  )
  const [major, minor, patch] = version.split('-')[0].split('.').map(Number)
  for (const offset of [8, 16]) {
    check(
      bytes.readUInt32LE(header.start + offset) === major * 65536 + minor &&
        bytes.readUInt32LE(header.start + offset + 4) === patch * 65536,
      'Unexpected binary version',
    )
  }
  const strings = children(header).filter((item) => item.name === 'StringFileInfo')
  check(strings.length === 1, 'Missing version strings')
  const tables = children(strings[0])
  check(tables.length, 'Empty version strings')
  for (const table of tables) {
    const fields = children(table)
    for (const [key, expected] of Object.entries({
      FileVersion: version,
      ProductVersion: version,
      ProductName: 'Nmodm',
    })) {
      const match = fields.filter((item) => item.name === key)
      check(
        match.length === 1 &&
          match[0].kind === 1 &&
          bytes.toString('utf16le', match[0].start, match[0].valueEnd).replace(/\0$/, '') === expected,
        'Unexpected PE ' + key,
      )
    }
  }
}
function verifyExe(bytes, version, expectedManifest, subsystem = 2) {
  const resources = peResources(bytes, subsystem)
  // tauri-winres can flatten line breaks while encoding a manifest into a resource.
  const normalize = (b) =>
    b
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .replace(/\0+$/, '')
      .replace(/\s+/g, ' ')
      .replace(/>\s+</g, '><')
      .trim()
  const expected = normalize(expectedManifest)
  check(
    !expected.includes('<!--') &&
      !expected.includes('<!') &&
      (expected.match(/requestedExecutionLevel/g) || []).length === 1 &&
      /<requestedExecutionLevel level="asInvoker" uiAccess="false"\s*\/>/.test(expected),
    'Manifest must request asInvoker with uiAccess=false',
  )
  for (const manifest of resources(24)) check(normalize(manifest) === expected, 'Unexpected Windows manifest')
  for (const info of resources(16)) verifyVersion(info, version)
}

// Only the canonical ZIP32 subset emitted by package-native.cjs is accepted.
// Read every local header and central record. No normalization or extraction.
function verifyZip(bytes, settings, trusted, { contents = false } = {}) {
  const { files, manifest } = trusted
  check(bytes.length >= 22 && bytes.length <= MAX_ARCHIVE, 'Invalid archive size')
  const end = bytes.length - 22
  const u16 = (pos) => bytes.readUInt16LE(pos)
  const u32 = (pos) => bytes.readUInt32LE(pos)
  check(u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0, 'Invalid ZIP trailer')
  check(u16(end + 8) === files.size && u16(end + 10) === files.size, 'Unexpected file count')
  const directory = u32(end + 16)
  check(directory + u32(end + 12) === end, 'Unexpected bytes outside ZIP directory')
  let central = directory
  const seen = new Set()
  const entries = contents ? new Map() : undefined
  const ranges = []
  for (let i = 0; i < files.size; i++) {
    check(central + 46 <= end && u32(central) === 0x02014b50, 'Invalid ZIP central record')
    const flags = u16(central + 8)
    const method = u16(central + 10)
    const crc = u32(central + 16)
    const compressed = u32(central + 20)
    const size = u32(central + 24)
    const length = u16(central + 28)
    const attr = u32(central + 38)
    const local = u32(central + 42)
    check((flags === 0 || flags === 0x800) && (method === 8 || method === 0), 'Unexpected compression or flags')
    check(u16(central + 30) === 0 && u16(central + 32) === 0 && u16(central + 34) === 0, 'Unexpected ZIP metadata')
    check(!(attr & 0x410) && (attr >>> 28 === 8 || attr >>> 28 === 0), 'Unexpected ZIP file type')
    check(length > 0 && central + 46 + length <= end, 'Invalid ZIP name')
    const raw = bytes.subarray(central + 46, central + 46 + length)
    const name = raw.toString('utf8')
    const expected = files.get(name)
    check(expected && Buffer.from(name).equals(raw), 'Unexpected or mis-cased file: ' + name)
    const key = name.toLowerCase()
    check(!seen.has(key), 'Duplicate archive member: ' + name)
    seen.add(key)
    check(local + 30 + length + compressed <= directory && u32(local) === 0x04034b50, 'Invalid ZIP member bounds')
    check(
      u16(local + 26) === length &&
        u16(local + 28) === 0 &&
        bytes.subarray(local + 30, local + 30 + length).equals(raw) &&
        bytes.subarray(central + 6, central + 28).equals(bytes.subarray(local + 4, local + 26)),
      'Central and local ZIP headers differ',
    )
    check(size === expected.length && compressed > 0 && compressed <= MAX_ARCHIVE, 'Unexpected file size: ' + name)
    const from = local + 30 + length
    const through = from + compressed
    ranges.push([local, through])
    const input = bytes.subarray(from, through)
    let data = input
    if (method === 8) {
      const result = inflateRawSync(input, { maxOutputLength: size, info: true })
      check(result.engine.bytesWritten === compressed, 'Unexpected compressed trailer')
      data = result.buffer
    }
    check(
      data.length === size && crc32(data) === crc && sha256(data) === sha256(expected),
      'File hash mismatch: ' + name,
    )
    if (name === executable) verifyExe(data, settings.version, manifest)
    entries?.set(name, data)
    central += 46 + length
  }
  check(central === end, 'Invalid ZIP directory length')
  let next = 0
  for (const [start, stop] of ranges.sort((a, b) => a[0] - b[0])) {
    check(start === next, 'ZIP gap, duplicate member or overlapping records')
    next = stop
  }
  check(next === directory, 'Unexpected ZIP payload')
  const result = { files: files.size, bytes: bytes.length, digest: sha256(bytes) }
  // The caller can stage this exact snapshot only after *all* checks passed.
  // Avoid reopening a replaced ZIP or using a second ZIP parser for execution.
  return entries ? { ...result, entries } : result
}
function verifyNative(project = root, archive, options) {
  const settings = config(project)
  const target = archive ? path.resolve(archive) : path.join(project, 'release', settings.zip)
  check(path.basename(target) === settings.zip, 'Unexpected release filename')
  const zip = readSafe(target, MAX_ARCHIVE)
  const sums = readSafe(path.join(path.dirname(target), settings.sums), 1024).toString('utf8')
  check(sums === sha256(zip) + '  ' + settings.zip + '\n', 'SHA256SUMS mismatch')
  return verifyZip(zip, settings, sourceFiles(settings), options)
}

module.exports = { root, regular, readSafe, config, sourceFiles, verifyExe, verifyZip, verifyNative, sha256 }
if (require.main === module) {
  try {
    check(process.argv.length <= 3, 'Usage: node scripts/verify-native.cjs [archive.zip]')
    const result = verifyNative(root, process.argv[2])
    console.log('Verified', result.files, 'files,', result.bytes, 'bytes, SHA-256', result.digest)
  } catch (e) {
    console.error('Native verification failed:', e.message)
    process.exitCode = 1
  }
}
