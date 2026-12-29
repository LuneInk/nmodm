import { createServer, type Server, type RequestListener } from 'http'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import { beforeEach, afterEach, it, expect } from 'vitest'
import { startDownload, cancelDownloadTask, cleanupIncompleteDownloads } from '../src/main/utils/downloadManager'
let server: Server, root: string, url: string
let respond: RequestListener
const windowStub = { isDestroyed: () => false, webContents: { send() {} } } as any
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-download-'))
  respond = (_req, res) => res.end('complete')
  server = createServer((req, res) => respond(req, res))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const address = server.address() as { port: number }
  url = `http://127.0.0.1:${address.port}/tool.zip`
})
afterEach(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); if (path.dirname(root) !== path.resolve(tmpdir())) throw Error('Unsafe test cleanup'); await fs.remove(root) })
const download = (id = 'fixture') => startDownload({ url, savePath: root, filename: 'tool.zip' }, id, windowStub)
it('rejects an incorrect Content-Range without promoting or changing the partial file', async () => {
  await fs.outputFile(path.join(root, 'tool.zip.part'), 'abc')
  await fs.outputFile(path.join(root, 'tool.zip.part.source'), url)
  respond = (_req, res) => { res.writeHead(206, { 'Content-Range': 'bytes 0-2/3', 'Content-Length': '3' }); res.end('xyz') }
  expect((await download()).success).toBe(false)
  expect(await fs.pathExists(path.join(root, 'tool.zip'))).toBe(false)
  expect(await fs.readFile(path.join(root, 'tool.zip.part'), 'utf8')).toBe('abc')
})
it('continues a valid range and publishes the complete file', async () => {
  await fs.outputFile(path.join(root, 'tool.zip.part'), 'abc')
  await fs.outputFile(path.join(root, 'tool.zip.part.source'), url)
  respond = (req, res) => { if (req.headers.range !== 'bytes=3-') { res.writeHead(400); res.end(); return }; res.writeHead(206, { 'Content-Range': 'bytes 3-5/6', 'Content-Length': '3' }); res.end('def') }
  expect((await download()).success).toBe(true)
  expect(await fs.readFile(path.join(root, 'tool.zip'), 'utf8')).toBe('abcdef')
})
it('can cancel immediately and retry the same task without publishing the cancelled transfer', async () => {
  const pending = download()
  const cancelled = cancelDownloadTask('fixture')
  const result = await pending
  expect(cancelled.success).toBe(true)
  expect(result.success).toBe(false)
  expect(result.error).toContain('取消')
  expect(await fs.pathExists(path.join(root, 'tool.zip'))).toBe(false)
  expect((await download()).success).toBe(true)
})
it('restarts when the server ignores Range', async () => {
  await fs.outputFile(path.join(root, 'tool.zip.part'), 'stale')
  expect((await download()).success).toBe(true)
  expect(await fs.readFile(path.join(root, 'tool.zip'), 'utf8')).toBe('complete')
})
it('does not resume bytes belonging to another release URL', async () => {
  await fs.outputFile(path.join(root, 'tool.zip.part'), 'old')
  await fs.outputFile(path.join(root, 'tool.zip.part.source'), 'https://old-release.invalid/file')
  respond = (req, res) => { if (req.headers.range) { res.writeHead(206, { 'Content-Range': 'bytes 3-5/6' }); res.end('new') } else res.end('entire-new') }
  expect((await download()).success).toBe(true)
  expect(await fs.readFile(path.join(root, 'tool.zip'), 'utf8')).toBe('entire-new')
})
it('cleans abandoned parts while keeping completed files', async () => {
  await fs.outputFile(path.join(root, 'tool.zip.part'), 'partial')
  await fs.outputFile(path.join(root, 'tool.zip.part.source'), url)
  await fs.outputFile(path.join(root, 'tool.zip'), 'complete')
  await cleanupIncompleteDownloads([root])
  expect(await fs.pathExists(path.join(root, 'tool.zip.part'))).toBe(false)
  expect(await fs.readFile(path.join(root, 'tool.zip'), 'utf8')).toBe('complete')
})
