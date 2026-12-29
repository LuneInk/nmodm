import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { readGameCover, changeGameCover } from '../src/main/utils/gameCovers'
import { COVER_BYTES, coverDimensions, decodeCover } from '../src/main/utils/coverImage'
import { registerGames } from '../src/shared/games'
import { managerSettings, setPreferences } from '../src/main/utils/managerSettings'

const fixture = vi.hoisted(() => ({ root: '', decode: vi.fn(), choose: vi.fn() }))
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => fixture.root, getPath: () => fixture.root },
  dialog: { showOpenDialog: fixture.choose },
  nativeImage: { createFromBuffer: fixture.decode },
  shell: {},
}))

const file = (...parts: string[]) => path.join(fixture.root, ...parts)
const steam = (...parts: string[]) => file('Steam', 'appcache', 'librarycache', ...parts)
const legacyCache = (id: string) => file('Covers', 'steam', id + '.jpg')
const local = (id: string) => file('Covers', 'custom', id + '.jpg')
const custom = 'custom-1b61e249-40c1-4289-94f0-c09a6ed47b48'
const folder = 'd3fec2085d29f131be9ff47b5aea72d360d4e453'
const jpeg = (width = 1920, height = 620) => {
  const bytes = Buffer.alloc(88)
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 6, 0, 0, 0, 0, 0xff, 0xc2, 0, 17, 8]).copy(bytes)
  bytes.writeUInt16BE(height, 15)
  bytes.writeUInt16BE(width, 17)
  return bytes
}
const png = (width = 1600, height = 900) => {
  const bytes = Buffer.alloc(64)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}
const settings = (extra: Record<string, unknown> = {}) =>
  fs.writeJson(file('manager-preferences.json'), { steamPath: file('Steam'), ...extra })

beforeEach(async () => {
  fixture.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-covers-'))
  await settings()
  fixture.choose.mockReset().mockResolvedValue({ canceled: true, filePaths: [] })
  fixture.decode.mockReset().mockImplementation((bytes: Buffer) => {
    const { width, height } = coverDimensions(bytes)!
    return {
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      resize: (size: { width: number; height: number }) => ({ toJPEG: () => jpeg(size.width, size.height) }),
      toJPEG: () => jpeg(width, height),
    }
  })
  registerGames([{ id: custom, name: 'Alternate', baseGame: 'nightreign' }])
})
afterEach(async () => {
  registerGames()
  if (
    path.dirname(fixture.root) !== path.resolve(tmpdir()) ||
    !path.basename(fixture.root).startsWith('nmodm-covers-')
  )
    throw Error('Unexpected fixture root')
  await fs.remove(fixture.root)
})

it.each([
  ['nightreign', '2622380/' + folder + '/library_hero.jpg'],
  ['elden-ring', '1245620/library_hero.jpg'],
  ['sekiro', '814380_library_hero.jpg'],
  ['ds3', '374320/' + 'a'.repeat(40) + '.jpg'],
  ['armoredcore6', '1888160/library_hero_2x.jpg'],
  ['sekiro', '814380/' + 'f'.repeat(40) + '/library_hero.jpg'],
])('finds local Steam library artwork for %s', async (id, relative) => {
  await fs.outputFile(steam(relative), jpeg(3840, 1240))
  expect(await readGameCover(id)).toMatchObject({
    source: 'library',
    image: 'data:image/jpeg;base64,' + jpeg(3840, 1240).toString('base64'),
  })
})
it('returns null when local Steam artwork is absent, ignores legacy preferences/cache and rejects unregistered targets', async () => {
  await settings({ onlineCovers: true })
  expect((await managerSettings()).steamPath).toBe(file('Steam'))
  await expect(setPreferences('manager', { onlineCovers: false })).rejects.toThrow()
  await setPreferences('manager', { zoom: 110 })
  expect((await managerSettings()).zoom).toBe(110)
  await fs.outputFile(steam('2622380', 'library_hero.jpg'), jpeg(192, 62))
  await fs.outputFile(steam('2622380', 'b'.repeat(40) + '.jpg'), jpeg(600, 900))
  await fs.outputFile(legacyCache('2622380'), jpeg())
  expect(await readGameCover('nightreign')).toBeNull()
  for (const id of ['../game', 'https://example.org/cover', '2622380', 'constructor', '__proto__', null]) {
    await expect(readGameCover(id)).rejects.toThrow()
    await expect(changeGameCover(null, id, 'reset', false)).rejects.toThrow()
  }
  expect(fixture.decode).not.toHaveBeenCalled()
})
it('shares a pending local Steam lookup across thumbnails and games using the same base', async () => {
  await fs.outputFile(steam('2622380', 'library_hero.jpg'), jpeg())
  const [full, thumb, other] = await Promise.all([
    readGameCover('nightreign', false),
    readGameCover(custom, true),
    readGameCover(custom, false),
  ])
  expect(full?.source).toBe('library')
  expect(full?.image).toEqual(other?.image)
  expect(coverDimensions(Buffer.from(thumb!.image.split(',')[1], 'base64'))?.width).toBe(360)
})
it('scopes overrides and reset to the chosen game and keeps the input file intact', async () => {
  await fs.outputFile(steam('2622380', 'library_hero.jpg'), jpeg())
  const input = file('自定义图片.png')
  await fs.writeFile(input, png(4500, 2250))
  fixture.choose.mockResolvedValueOnce({ canceled: false, filePaths: [input] })
  expect(await changeGameCover(null, custom, 'choose', true)).toBe(true)
  expect((await readGameCover(custom))?.source).toBe('custom')
  expect(coverDimensions(await fs.readFile(local(custom)))).toMatchObject({
    width: 3840,
    height: 1920,
    mime: 'image/jpeg',
  })
  expect((await readGameCover('nightreign'))?.source).toBe('library')
  expect(await changeGameCover(null, custom, 'choose', false)).toBe(false)
  expect((await readGameCover(custom))?.source).toBe('custom')
  expect(await changeGameCover(null, custom, 'reset', false)).toBe(true)
  expect(await fs.pathExists(local(custom))).toBe(false)
  expect(await fs.readFile(input)).toEqual(png(4500, 2250))
  expect((await readGameCover(custom))?.source).toBe('library')
})
it('preserves previous artwork on an invalid, oversized or unsupported selection', async () => {
  await fs.outputFile(local('sekiro'), jpeg())
  for (const [input, data] of [
    ['x.png', Buffer.from('x')],
    ['x.svg', png()],
    ['over.jpg', Buffer.alloc(COVER_BYTES + 1)],
  ] as const) {
    await fs.writeFile(file(input), data)
    fixture.choose.mockResolvedValueOnce({ canceled: false, filePaths: [file(input)] })
    await expect(changeGameCover(null, 'sekiro', 'choose', false)).rejects.toThrow()
  }
  expect(await fs.readFile(local('sekiro'))).toEqual(jpeg())
  expect(fixture.decode).not.toHaveBeenCalled()
})
it('does not follow a directory link when reading, writing or resetting artwork', async () => {
  const outside = file('outside')
  await fs.outputFile(path.join(outside, 'custom', 'ds3.jpg'), jpeg())
  await fs.symlink(outside, file('Covers'), process.platform === 'win32' ? 'junction' : 'dir')
  try {
    const input = file('sample.jpg')
    await fs.writeFile(input, jpeg())
    fixture.choose.mockResolvedValueOnce({ canceled: false, filePaths: [input] })
    await expect(changeGameCover(null, 'ds3', 'choose', false)).rejects.toThrow()
    await expect(changeGameCover(null, 'ds3', 'reset', false)).rejects.toThrow()
    expect(await readGameCover('ds3')).toBeNull()
    expect(await fs.readdir(outside)).toEqual(['custom'])
    expect(await fs.readFile(path.join(outside, 'custom', 'ds3.jpg'))).toEqual(jpeg())
  } finally {
    await fs.unlink(file('Covers'))
  }
})
it('bounds decoded dimensions, rejects broken segment lengths and checks native decoder output', () => {
  expect(coverDimensions(png())).toEqual({ width: 1600, height: 900, mime: 'image/png' })
  expect(coverDimensions(jpeg())).toEqual({ width: 1920, height: 620, mime: 'image/jpeg' })
  const broken = jpeg()
  broken.writeUInt16BE(0, 4)
  const long = jpeg()
  long.writeUInt16BE(65535, 4)
  for (const data of [
    broken,
    long,
    png(0, 100),
    png(8000, 8000),
    jpeg(9000, 20),
    Buffer.alloc(35, 255),
    Buffer.from('<svg/>'),
  ])
    expect(decodeCover(data, false)).toBeNull()
  expect(fixture.decode).not.toHaveBeenCalled()
  fixture.decode.mockReturnValueOnce({ isEmpty: () => true })
  expect(decodeCover(jpeg(), true)).toBeNull()
})

it('uses a full-sized local PNG without a JPEG conversion', async () => {
  const bytes = png(1920, 620)
  await fs.outputFile(steam('1888160', 'library_hero.png'), bytes)
  expect(await readGameCover('armoredcore6')).toEqual({
    source: 'library',
    image: 'data:image/png;base64,' + bytes.toString('base64'),
  })
})
