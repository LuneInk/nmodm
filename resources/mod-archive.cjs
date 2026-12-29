// 7-Zip runs in an isolated in-memory filesystem. Never mount NODEFS or let
// archive tools choose paths on the host. Only copy verified regular files out.
const { workerData, parentPort } = require('node:worker_threads')
const fs = require('node:fs')
const path = require('node:path')
const SevenZip = require(workerData.library)
const MiB = 1024 * 1024
function validate(name) {
  const parts = name.split('/')
  if (parts.length > 32 || name.length > 512 || parts.some(p =>
    !p || /[. ]$|[<>:"\\|?*\x00-\x1f\ufffd]|^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(p)
  )) throw Error('Invalid archive path: ' + name)
}
async function extract({ source, destination }) {
  const files = new Map()
  let listing = true, metadata = 0, total = 0, current
  function inspect(line) {
    if (!listing) return
    if ((metadata += line.length + 1) > 8 * MiB) throw Error('Archive directory too large')
    if (line.startsWith('Path = ')) {
      const name = line.slice(7).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/$/, '')
      validate(name)
      const key = name.toLowerCase()
      if (files.has(key) || files.size >= 20000) throw Error('Duplicate entry or too many files')
      current = { name, size: null }
      files.set(key, current)
    } else if (line.startsWith('Size = ')) {
      const size = Number(line.slice(7))
      if (!current || current.size !== null || !Number.isSafeInteger(size) || size < 0 || size > 512 * MiB || (total += size) > 768 * MiB) throw Error('Archive exceeds extraction limits')
      current.size = size
    } else if (/^(Encrypted = \+|Symbolic Link = .+|Hard Link = .+|Alternate Stream = \+)/i.test(line)) {
      throw Error('Linked or encrypted archive entry')
    }
  }
  const z = await SevenZip({ print: inspect, printErr: () => {}, stdin: () => null })
  const mem = z.FS
  let rar5 = false
  const file = fs.openSync(source, 'r')
  try {
    const size = fs.fstatSync(file).size
    if (!size || size > 384 * MiB) throw Error('Archive size must be between 1 byte and 384 MiB')
    const data = Buffer.alloc(size)
    if (fs.readSync(file, data, 0, size, 0) !== size) throw Error('Incomplete archive')
    const header = data.subarray(0, 8).toString('hex')
    if (!/^(377abcaf271c|526172211a07)/.test(header)) throw Error('Expected 7z or RAR')
    rar5 = data[6] === 1
    mem.writeFile('archive', data)
  } finally { fs.closeSync(file) }
  const type = /\.rar$/i.test(source) ? (rar5 ? '-tRar5' : '-tRar') : '-t7z'
  if (z.callMain(['l', type, '-slt', '-ba', '-bd', 'archive']) !== 0 || !total) throw Error('Unreadable or empty archive')
  listing = false
  if (z.callMain(['x', type, '-bd', '-y', '-oout', 'archive']) !== 0) throw Error('Archive extraction failed')
  for (const { name, size } of files.values()) {
    let inner = 'out'
    for (const part of name.split('/')) {
      inner += '/' + part
      if (mem.isLink(mem.lstat(inner).mode)) throw Error('Linked archive entry')
    }
    const stat = mem.lstat(inner)
    if (mem.isDir(stat.mode)) continue
    if (!mem.isFile(stat.mode) || stat.size !== size) throw Error('Invalid extracted file: ' + name)
    const target = path.join(destination, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, mem.readFile(inner), { flag:'wx' })
    mem.unlink(inner)
  }
}
extract(workerData).then(() => parentPort.postMessage({ ok: true }), e => parentPort.postMessage({ error: String(e.message || e) }))
