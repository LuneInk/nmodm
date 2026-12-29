import { afterEach, beforeEach, expect, it } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'os'
import AdmZip from 'adm-zip'
import { safeExtractZipDetailed, TOOL_ZIP_LIMITS } from '../src/main/utils/zipUtils'

let root: string
beforeEach(async () => { root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-zip-security-')) })
afterEach(async () => { if (path.dirname(root) !== path.resolve(tmpdir())) throw Error('Unsafe cleanup'); await fs.remove(root) })
const fixture = async (entries: Record<string, Buffer>) => {
  const zip = new AdmZip()
  for (const [name, data] of Object.entries(entries)) zip.addFile(name, data)
  const file = path.join(root, 'fixture.zip'); await fs.writeFile(file, zip.toBuffer()); return file
}
const extract = (file: string, limits = TOOL_ZIP_LIMITS) => safeExtractZipDetailed(file, path.join(root, 'out'), false, limits)

it('streams ordinary, empty and Chinese files; removes source only after success', async () => {
  const file = await fixture({ '存档/角色.sl2': Buffer.from('中文内容'), 'empty': Buffer.alloc(0) })
  const bytes = await fs.readFile(file)
  for (let i = 0; i < bytes.length - 30; i++) {
    if (bytes.readUInt32LE(i) === 0x04034b50) bytes.writeUInt16LE(bytes.readUInt16LE(i + 6) & ~0x800, i + 6)
    if (bytes.readUInt32LE(i) === 0x02014b50) bytes.writeUInt16LE(bytes.readUInt16LE(i + 8) & ~0x800, i + 8)
  }
  await fs.writeFile(file, bytes)
  expect(await safeExtractZipDetailed(file, path.join(root, 'out'), true)).toMatchObject({ success: true, files: expect.arrayContaining(['empty', '存档/角色.sl2']) })
  expect(await fs.readFile(path.join(root, 'out/存档/角色.sl2'), 'utf8')).toBe('中文内容')
  expect(await fs.pathExists(file)).toBe(false)
})

it('drains a multi-chunk entry and continues after an empty file', async () => {
  const payload = randomBytes(1024 * 1024)
  const file = await fixture({ 'a-empty': Buffer.alloc(0), 'b-data': payload, 'c-last': Buffer.from('ok') })
  expect((await extract(file)).success).toBe(true)
  expect((await fs.readFile(path.join(root, 'out/b-data'))).equals(payload)).toBe(true)
  expect(await fs.readFile(path.join(root, 'out/c-last'), 'utf8')).toBe('ok')
})

it.each(['compressedBytes', 'entryBytes', 'totalBytes', 'entries'] as const)('rejects the %s budget before extracting', async field => {
  const file = await fixture({ 'a': Buffer.alloc(100), 'b': Buffer.alloc(100) })
  const limit = field === 'totalBytes' ? 199 : field === 'entries' ? 1 : field === 'compressedBytes' ? (await fs.stat(file)).size - 1 : 99
  expect(await extract(file, { ...TOOL_ZIP_LIMITS, [field]: limit })).toMatchObject({ success: false })
  expect(await fs.pathExists(path.join(root, 'out/a'))).toBe(false)
  expect(await fs.pathExists(file)).toBe(true)
})

it('rejects a giant declared entry without allocating its size', async () => {
  const file = await fixture({ 'save.sl2': Buffer.alloc(32) })
  const bytes = await fs.readFile(file), central = bytes.indexOf(Buffer.from('504b0102', 'hex'))
  bytes.writeUInt32LE(0x7fffffff, central + 24)
  await fs.writeFile(file, bytes)
  expect((await extract(file)).error).toContain('单个文件')
  expect(await fs.pathExists(path.join(root, 'out'))).toBe(false)
})

it('stops real inflate output exceeding a forged small size and keeps the old file', async () => {
  const file = await fixture({ 'save.sl2': Buffer.alloc(128 * 1024) })
  const bytes = await fs.readFile(file), central = bytes.indexOf(Buffer.from('504b0102', 'hex'))
  bytes.writeUInt32LE(1, central + 24)
  await fs.writeFile(file, bytes)
  await fs.outputFile(path.join(root, 'out/save.sl2'), 'original')
  expect(await extract(file)).toMatchObject({ success: false })
  expect(await fs.readFile(path.join(root, 'out/save.sl2'), 'utf8')).toBe('original')
  expect(await fs.readdir(path.join(root, 'out'))).toEqual(['save.sl2'])
})

it('rejects corrupt CRC and source collisions without truncating either file', async () => {
  const file = await fixture({ 'fixture.zip': Buffer.from('replacement') })
  const before = await fs.readFile(file)
  expect(await safeExtractZipDetailed(file, root, true)).toMatchObject({ success: false })
  expect(await fs.readFile(file)).toEqual(before)
  const ordinary = await fixture({ 'save.sl2': Buffer.from('replacement') })
  const bytes = await fs.readFile(ordinary), central = bytes.indexOf(Buffer.from('504b0102', 'hex'))
  bytes.writeUInt32LE(1, central + 16); await fs.writeFile(ordinary, bytes)
  expect(await extract(ordinary)).toMatchObject({ success: false })
  expect(await fs.pathExists(path.join(root, 'out/save.sl2'))).toBe(false)
})

it('rejects excessive path depth and case-insensitive duplicate destinations', async () => {
  expect(await extract(await fixture({ ['a/'.repeat(33) + 'save']: Buffer.from('x') }))).toMatchObject({ success: false })
  expect(await extract(await fixture({ 'Save': Buffer.from('a'), 'save': Buffer.from('b') }))).toMatchObject({ success: false })
})
