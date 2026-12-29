import * as fs from 'fs-extra'

export const MAX_PROFILE_TEXT_BYTES = 2 * 1024 * 1024

/** Never write a file that the bounded reader cannot open on the next start. */
export function checkedProfileText(content: string) {
  if (Buffer.byteLength(content, 'utf8') > MAX_PROFILE_TEXT_BYTES) throw new Error('Profile 文件超过 2 MiB 上限')
  return content
}

/** Read at most the limit plus one byte, even if the file grows after fstat. */
export async function readProfileText(file: string): Promise<string> {
  return (await readBoundedFile(file, MAX_PROFILE_TEXT_BYTES, 'Profile 文件超过 2 MiB 上限')).toString('utf8')
}

export async function readBoundedFile(file: string, maxBytes: number, limitError: string): Promise<Buffer> {
  const fd = await fs.open(file, 'r')
  try {
    const stat = await fs.fstat(fd)
    if (!stat.isFile() || stat.size > maxBytes) throw new Error(limitError + '或不是普通文件')
    // Size the allocation to the actual document. Most reads are tiny settings files.
    const buffer = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await fs.read(fd, buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset > maxBytes) throw new Error(limitError)
    if (offset !== stat.size) throw new Error('File changed while reading / 文件读取期间发生变化，请重试')
    return buffer.subarray(0, offset)
  } finally {
    await fs.close(fd)
  }
}
