import { currentJob } from './managerJobs'
import * as https from 'https'
import { open, unlink } from 'fs/promises'
import { Transform, Writable } from 'stream'
import { pipeline, finished } from 'stream/promises'
import type { IncomingHttpHeaders } from 'http'

export const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024

async function transfer(url: string, timeoutMs: number, limit: number, headers: Record<string, string>, sink: Writable, body?: string): Promise<void> {
  const controller = new AbortController()
  const job = currentJob()
  const cancel = () => controller.abort(job?.controller.signal.reason)
  job?.controller.signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs)
  let request: ReturnType<typeof https.get> | undefined
  const sinkError = (error: Error) => controller.abort(error)
  sink.on('error', sinkError)
  try {
    job?.controller.signal.throwIfAborted()
    const response = await new Promise<import('http').IncomingMessage>((resolve, reject) => {
      const options = { headers, timeout: timeoutMs, signal: controller.signal }
      const receive = (response: import('http').IncomingMessage) => {
        // Attach synchronously: nextTick errors can precede the awaiting continuation.
        response.on('error', () => {})
        resolve(response)
      }
      request = body === undefined ? https.get(url, options, receive) : https.request(url, { ...options, method: 'POST' }, receive)
      request.on('error', reject)
      request.on('timeout', () => controller.abort(new Error('请求超时')))
      if (body !== undefined) request.end(body)
    })
    const declared = response.headers?.['content-length'] as IncomingHttpHeaders['content-length']
    const length = declared === undefined ? undefined : Number(declared)
    if (response.statusCode !== 200 || (length !== undefined && (!Number.isSafeInteger(length) || length < 0 || length > limit))) {
      response.destroy()
      throw new Error(response.statusCode !== 200 ? `HTTP ${response.statusCode}` : '下载响应超过大小上限')
    }
    let bytes = 0
    const budget = new Transform({ transform(chunk, _encoding, callback) {
      bytes += chunk.length
      if (job && job.view.phase === 'download') { job.view.done = bytes; job.view.total = length || 0 }
      callback(bytes > limit ? new Error('下载响应超过大小上限') : null, bytes > limit ? undefined : chunk)
    } })
    await pipeline(response, budget, sink, { signal: controller.signal })
    if (length !== undefined && bytes !== length) throw new Error('下载响应长度不完整')
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason
    throw error
  } finally {
    job?.controller.signal.removeEventListener('abort', cancel)
    clearTimeout(timer)
    request?.destroy()
    sink.destroy()
    await finished(sink).catch(() => {})
    sink.off('error', sinkError)
  }
}

export async function getHttpsJson(url: string, timeoutMs: number, headers: Record<string, string> = {}, body?: string): Promise<any> {
  const chunks: Buffer[] = []
  const sink = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback() } })
  await transfer(url, timeoutMs, MAX_JSON_RESPONSE_BYTES, headers, sink, body)
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new Error('JSON 解析失败') }
}

export async function downloadHttpsFile(url: string, file: string, maxBytes: number, timeoutMs: number, headers: Record<string, string> = {}): Promise<void> {
  // Only remove a file this request created; never truncate an existing file.
  const handle = await open(file, 'wx')
  try {
    await transfer(url, timeoutMs, maxBytes, headers, handle.createWriteStream())
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(file).catch(() => {})
    throw error
  } finally { await handle.close().catch(() => {}) }
}

export async function getHttpsBytes(url: string, limit = MAX_JSON_RESPONSE_BYTES, headers: Record<string,string> = {}, timeoutMs = 15000) {
  const chunks: Buffer[] = []
  const sink = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback() } })
  await transfer(url, timeoutMs, limit, headers, sink)
  return Buffer.concat(chunks)
}
