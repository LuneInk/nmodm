import { open } from 'node:fs/promises'

/** Check the closing record as well as age and size. A paused transfer can look idle. */
export async function archiveClosed(file: string, size: number, mtime: number) {
  if (size < 20 || size > 384 * 1024 * 1024 || Date.now() - mtime < 2000) return false
  const fd = await open(file, 'r')
  try {
    const read = async (start: number, count: number) => {
      const data = Buffer.alloc(count)
      return (await fd.read(data, 0, count, start)).bytesRead === count ? data : Buffer.alloc(0)
    }
    const before = await fd.stat()
    if (before.size !== size || before.mtimeMs !== mtime) return false
    if (/\.zip$/i.test(file)) {
      const length = Math.min(size, 65557),
        end = await read(size - length, length)
      for (let i = end.length - 22; i >= 0; i--) {
        if (end.readUInt32LE(i) !== 0x06054b50) continue
        return i + 22 + end.readUInt16LE(i + 20) === end.length && end.readUInt16LE(i + 10) > 0
      }
      return false
    }
    if (/\.7z$/i.test(file)) {
      if (size < 32) return false
      const start = await read(0, 32)
      return (
        start.length === 32 &&
        start.subarray(0, 6).toString('hex') === '377abcaf271c' &&
        32n + start.readBigUInt64LE(12) + start.readBigUInt64LE(20) === BigInt(size)
      )
    }
    const head = await read(0, 8)
    if (head.subarray(0, 6).toString('hex') !== '526172211a07') return false
    const tail = await read(size - 16, 16)
    return head[6] === 1
      ? tail.subarray(-4).toString('hex') === '03050400'
      : [7, 9, 11, 13, 14, 16].some((n) => tail[18 - n] === 0x7b && tail.readUInt16LE(21 - n) === n)
  } finally {
    await fd.close()
  }
}
