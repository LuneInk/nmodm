import * as path from 'path'
import * as fs from 'fs-extra'
import { randomUUID } from 'crypto'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { createInflateRaw } from 'zlib'
import * as yauzl from 'yauzl'

export interface ZipLimits {
  compressedBytes: number; entryBytes: number; totalBytes: number; entries: number; timeoutMs: number
}
const MiB = 1024 * 1024
export const TOOL_ZIP_LIMITS: Readonly<ZipLimits> = Object.freeze({ compressedBytes: 512 * MiB, entryBytes: 512 * MiB, totalBytes: 2048 * MiB, entries: 20000, timeoutMs: 120000 })
export const BACKUP_ZIP_LIMITS: Readonly<ZipLimits> = Object.freeze({ compressedBytes: 64 * MiB, entryBytes: 64 * MiB, totalBytes: 256 * MiB, entries: 4096, timeoutMs: 60000 })
export interface ExtractZipResult { success: boolean; error?: string; files?: string[] }
let extracting = false

const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value >>> 0
})
function crcUpdate(crc: number, data: Buffer): number {
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]
  return crc
}
function entryName(entry: yauzl.Entry): string {
  // Keep the previous UTF-8 decoding, including Chinese ZIPs without the UTF-8 flag.
  const raw = entry.fileName as unknown as Buffer
  const name = raw.toString('utf8').replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  const parts = name.replace(/\/$/, '').split('/')
  if (!name || name.length > 1024 || parts.length > 32 || name.startsWith('/') || parts.some(part =>
    !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) ||
    /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) throw new Error('ZIP 包含无效路径')
  return name
}
async function prepareDestination(root: string, file: string): Promise<void> {
  const relative = path.relative(root, file)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('ZIP 路径越界')
  const parents = [root]
  for (const part of relative.split(path.sep).slice(0, -1)) parents.push(path.join(parents[parents.length - 1], part))
  for (const folder of parents) {
    try {
      const stat = await fs.lstat(folder)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('ZIP 目标目录不能是链接')
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error
      await fs.mkdir(folder)
    }
  }
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('ZIP 目标必须是普通文件')
  } catch (error: any) { if (error.code !== 'ENOENT') throw error }
}

/** Bounded metadata and streaming payloads share one handle. No whole-entry allocation. */
export async function safeExtractZipDetailed(zipPath: string, targetDir: string, removeZip = false, limits: Readonly<ZipLimits> = TOOL_ZIP_LIMITS, job?: { signal: AbortSignal; progress: (done: number, total: number) => void }): Promise<ExtractZipResult> {
  if (extracting) return { success: false, error: '已有 ZIP 正在解压，请稍后重试' }
  extracting = true
  let fd: number | undefined, zip: yauzl.ZipFile | undefined, input: Readable | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const controller = new AbortController()
  const cancel = () => controller.abort(job?.signal.reason)
  job?.signal.addEventListener('abort', cancel, { once: true })
  try {
    job?.signal.throwIfAborted()
    if (Object.values(limits).some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error('ZIP 资源上限无效')
    fd = await fs.open(zipPath, 'r')
    const stat = await fs.fstat(fd)
    if (!stat.isFile() || stat.size > limits.compressedBytes) throw new Error('ZIP 文件超过资源上限或不是普通文件')
    zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.fromFd(fd!, { autoClose: false, lazyEntries: true, decodeStrings: false, validateEntrySizes: true }, (error, archive) => error ? reject(error) : resolve(archive)))
    fd = undefined // yauzl now owns the handle.
    if (!Number.isSafeInteger(zip.entryCount) || zip.entryCount < 0 || zip.entryCount > limits.entries) throw new Error('ZIP 条目数量超过资源上限')
    const archive = zip
    const root = path.resolve(targetDir), source = path.resolve(zipPath).toLowerCase()
    const files: string[] = [], entries: Array<{ entry: yauzl.Entry; name: string }> = []
    let declared = 0, actual = 0, metadataBytes = 0
    const seen = new Set<string>()
    controller.signal.throwIfAborted()
    timer = setTimeout(() => controller.abort(new Error('ZIP 解压超时')), limits.timeoutMs)
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', abort, { once: true })
      archive.on('error', error => { controller.abort(error); reject(error) })
      archive.once('end', () => { controller.signal.removeEventListener('abort', abort); resolve() })
      archive.on('entry', (entry: yauzl.Entry) => {
        try {
          const name = entryName(entry)
          const mode = (entry.externalFileAttributes >>> 16) & 0xf000
          if (mode === 0xa000) throw Error('ZIP symbolic links are not supported')
          metadataBytes += entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength + 46
          if (entries.length >= limits.entries || metadataBytes > 8 * MiB) throw new Error('ZIP 元数据超过资源上限')
          if (entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) throw new Error('不支持加密或此压缩方式的 ZIP')
          for (const n of [entry.uncompressedSize, entry.compressedSize, entry.relativeOffsetOfLocalHeader]) {
            if (!Number.isSafeInteger(n) || n < 0) throw new Error('ZIP 大小或偏移无效')
          }
          if (entry.uncompressedSize > limits.entryBytes) throw new Error('ZIP 单个文件超过资源上限')
          if (entry.compressedSize > stat.size || entry.relativeOffsetOfLocalHeader > stat.size - entry.compressedSize) throw new Error('ZIP 数据范围越界')
          declared += entry.uncompressedSize
          if (declared > limits.totalBytes) throw new Error('ZIP 总解压大小超过资源上限')
          const target = path.resolve(root, name).toLowerCase()
          if (target === source || seen.has(target)) throw new Error('ZIP 包含重复目标或试图覆盖源压缩包')
          seen.add(target)
          entries.push({ entry, name })
          archive.readEntry()
        } catch (error) { reject(error) }
      })
      archive.readEntry()
    })
    await fs.ensureDir(path.dirname(root))
    for (const { entry, name } of entries) {
      controller.signal.throwIfAborted()
      if (name.endsWith('/')) continue
      const destination = path.resolve(root, name)
      await prepareDestination(root, destination)
      // yauzl 2.x streams predate modern destroy/close semantics. Adapt the raw
      // compressed stream and own the inflater so pipeline can always cancel it.
      // @types/yauzl 2.x incorrectly requires every optional read-stream option.
      const options = (entry.compressionMethod === 8 ? { decompress: false } : {}) as yauzl.ZipFileOptions
      const raw = await new Promise<Readable>((resolve, reject) => archive.openReadStream(entry, options, (error, stream) => error ? reject(error) : resolve(stream)))

      // Pull on demand. Switching flowing mode with pause/resume can stall on Node 26.
      let waiting = false
      function pump() {
        waiting = true
        let chunk
        while ((chunk = raw.read()) !== null) {
          if (!adapted.push(chunk)) { waiting = false; break }
        }
      }
      const adapted: Readable = new Readable({
        read() { pump() },
        destroy(error, callback) { raw.destroy(); callback(error) },
      })
      input = adapted
      raw.on('readable', () => { if (waiting) pump() })
      raw.once('end', () => adapted.push(null))
      raw.on('error', error => adapted.destroy(error))
      let size = 0, crc = 0xffffffff
      const budget = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length; actual += chunk.length
        if (size > entry.uncompressedSize || size > limits.entryBytes || actual > limits.totalBytes) return callback(new Error('ZIP 实际解压大小超过资源上限'))
        job?.progress(actual, declared)
        crc = crcUpdate(crc, chunk)
        callback(null, chunk)
      } })
      const temporary = path.join(path.dirname(destination), '.nmodm-zip-' + randomUUID())
      try {
        const output = fs.createWriteStream(temporary, { flags: 'wx' })
        if (entry.compressionMethod === 8) await pipeline(input, createInflateRaw(), budget, output, { signal: controller.signal })
        else await pipeline(input, budget, output, { signal: controller.signal })
        if (size !== entry.uncompressedSize || ((crc ^ 0xffffffff) >>> 0) !== entry.crc32) throw new Error('ZIP 文件长度或 CRC 校验失败')
        await fs.rename(temporary, destination)
      } finally { await fs.remove(temporary).catch(() => {}) }
      files.push(name)
    }
    await new Promise<void>(resolve => { archive.once('close', resolve); archive.close() })
    zip = undefined
    if (removeZip) await fs.remove(zipPath).catch(() => {})
    return { success: true, files }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    job?.signal.removeEventListener('abort', cancel)
    if (timer) clearTimeout(timer)
    input?.destroy()
    if (zip?.isOpen) await new Promise<void>(resolve => { zip!.once('close', resolve); zip!.close() })
    if (fd !== undefined) await fs.close(fd).catch(() => {})
    extracting = false
  }
}

export async function safeExtractZip(zipPath: string, targetDir: string, removeZip = false): Promise<boolean> {
  return (await safeExtractZipDetailed(zipPath, targetDir, removeZip)).success
}
