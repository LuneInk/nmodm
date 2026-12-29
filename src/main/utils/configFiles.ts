import * as fs from 'fs-extra'
import * as path from 'path'
import { randomUUID } from 'node:crypto'

export async function validateGamePath(value: unknown): Promise<string> {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请选择 nightreign.exe')
  const gamePath = value.trim()
  if (!path.isAbsolute(gamePath) || path.basename(gamePath).toLowerCase() !== 'nightreign.exe') {
    throw new Error('请选择 nightreign.exe 的完整路径')
  }
  try {
    if ((await fs.stat(gamePath)).isFile()) return gamePath
  } catch {}
  throw new Error('游戏文件不存在或路径不是文件，请重新选择 nightreign.exe')
}

/** Write beside the destination, then replace it without truncating the old file. */
export async function writeFileAtomically(file: string, data: string | Buffer): Promise<void> {
  await fs.ensureDir(path.dirname(file))
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(temporary, data, { flag: 'wx' })
    await fs.rename(temporary, file)
  } finally {
    await fs.remove(temporary).catch(() => {})
  }
}
