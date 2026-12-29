import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { GameRegistry } from '../src/main/utils/gameRegistry'

vi.mock('fs-extra', async () => {
  const { createRequire } = await import('node:module')
  return { ...createRequire(import.meta.url)('fs-extra') }
})

let root: string
let registry: GameRegistry
let legacy: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-games-'))
  legacy = path.join(root, 'OnlineFix', 'gconfig.ini')
  registry = new GameRegistry(root, legacy)
})
afterEach(async () => { vi.restoreAllMocks(); await fs.remove(root) })

it('imports legacy path once without moving files or rewriting legacy data', async () => {
  await fs.outputFile(legacy, '"D:\\Old Game\\nightreign.exe"\n')
  const first = await registry.read()
  expect(first.activeGameId).toBe('nightreign')
  expect(first.installations.nightreign.executablePath).toBe('D:\\Old Game\\nightreign.exe')
  const original = await fs.readFile(registry.file, 'utf8')
  await fs.outputFile(legacy, 'changed externally')
  expect(await registry.read()).toEqual(first)
  expect(await fs.readFile(registry.file, 'utf8')).toBe(original)
  expect(await fs.readFile(legacy, 'utf8')).toBe('changed externally')
})
it('starts unconfigured and persists game selection separately from legacy path', async () => {
  expect((await registry.read()).installations.nightreign.executablePath).toBeNull()
  expect((await registry.read()).activeGameId).toBe('elden-ring')
  await registry.select('nightreign')
  expect((await registry.read()).activeGameId).toBe('nightreign')
  expect(await fs.pathExists(legacy)).toBe(false)
})
it('opens the existing Nightreign profile when migrating without a game executable', async () => {
  await fs.outputFile(path.join(root, 'me3p', 'config.toml'), '')
  expect((await registry.read()).activeGameId).toBe('nightreign')
})
it.each(['{bad', '{"version":99}', '{"version":1,"activeGameId":"unknown","installations":{}}'])('preserves invalid or future registry %s', async content => {
  await fs.writeFile(registry.file, content)
  await expect(registry.select('nightreign')).rejects.toThrow()
  expect(await fs.readFile(registry.file, 'utf8')).toBe(content)
})
it('validates executable and isolates both game paths', async () => {
  const nr = path.join(root, 'nightreign.exe'), er = path.join(root, 'eldenring.exe')
  await fs.writeFile(nr, 'fixture'); await fs.writeFile(er, 'fixture')
  await registry.savePath('nightreign', nr)
  await registry.savePath('elden-ring', er)
  await expect(registry.savePath('nightreign', er)).rejects.toThrow()
  await expect(registry.savePath('unknown', nr)).rejects.toThrow()
  expect((await registry.read()).installations['elden-ring'].executablePath).toBe(er)
  expect(await fs.readFile(legacy, 'utf8')).toBe(`"${nr}"\n`)
})
it('rolls back both files when the second replacement fails', async () => {
  await fs.outputFile(legacy, '"old"\n')
  await registry.read()
  const original = await fs.readFile(registry.file, 'utf8')
  const exe = path.join(root, 'nightreign.exe'); await fs.writeFile(exe, 'fixture')
  const rename = fs.rename
  vi.spyOn(fs, 'rename').mockImplementation(async (from: any, to: any) => {
    if (to === legacy) throw new Error('denied')
    return rename(from, to)
  })
  await expect(registry.savePath('nightreign', exe)).rejects.toThrow('denied')
  expect(await fs.readFile(registry.file, 'utf8')).toBe(original)
  expect(await fs.readFile(legacy, 'utf8')).toBe('"old"\n')
})
