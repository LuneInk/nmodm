/**
 * downloadManager.ts
 * 异步工具下载器（对应 Python download_manager.py）
 * - 支持重定向跟踪（最多 5 次）
 * - 实时通过 IPC 向渲染进程推送下载进度
 * - 增强优化：支持 HTTP Range 断点续传逻辑，大文件中断后可从上次位置继续下载
 */
import * as https from 'https'
import * as http from 'http'
import * as fs from 'fs-extra'
import * as path from 'path'
import { BrowserWindow } from 'electron'

type DownloadResult = { success: boolean; error?: string }

export interface DownloadTask {
  url: string
  savePath: string
  filename: string
  /** Executable downloads must stay on these publisher-owned HTTPS hosts at every hop. */
  trustedHosts?: readonly string[]
}

export function assertTrustedDownloadUrl(url: string, hosts: readonly string[]): void {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      (parsed.port && parsed.port !== '443') || !hosts.includes(parsed.hostname)) {
    throw new Error('工具下载来源不受信任，必须使用发布方 HTTPS 地址')
  }
}

export interface DownloadProgress {
  taskId: string
  filename: string
  downloaded: number
  total: number
  percent: number
  speed: string
  status: 'downloading' | 'completed' | 'error'
  error?: string
}

const MAX_REDIRECTS = 5
const activeRequests = new Map<string, { destroy: () => void; dest: string; committing?: boolean }>()

export async function cleanupIncompleteDownloads(directories: string[]): Promise<string[]> {
  const removed: string[] = []
  for (const directory of directories) {
    if (!(await fs.pathExists(directory))) continue
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !(entry.name.endsWith('.part') || entry.name.endsWith('.part.source'))) continue
      const file = path.join(directory, entry.name)
      const part = entry.name.endsWith('.source') ? file.slice(0, -7) : file
      if ([...activeRequests.values()].some(active => active.dest === part)) continue
      await fs.remove(file)
      removed.push(entry.name)
    }
  }
  return removed
}

export function cancelDownloadTask(taskId: string): { success: boolean; error?: string } {
  const active = activeRequests.get(taskId)
  if (!active) return { success: false, error: '未找到正在下载的任务' }
  if (active.committing) return { success: false, error: '文件正在完成写入，请稍候' }
  active.destroy()
  // 取消下载时不删除未下载完的文件，保留断点用于下次续传
  return { success: true }
}

function resolveRedirect(originalUrl: string, location: string | undefined): string | null {
  if (!location) return null
  if (location.startsWith('http://') || location.startsWith('https://')) {
    return location
  }
  try {
    return new URL(location, originalUrl).href
  } catch {
    return null
  }
}

function downloadInternal(
  task: DownloadTask,
  taskId: string,
  mainWindow: BrowserWindow,
  redirectCount: number,
  resolve: (value: DownloadResult) => void
): void {
  const { url, savePath, filename } = task
  const dest = path.join(savePath, filename)
  const tempDest = dest + '.part' // 续传临时文件

  let downloaded = 0
  let total = -1
  let settled = false
  const startTime = Date.now()

  const sendProgress = (progress: DownloadProgress) => {
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send('download:progress', progress)
  }

  const finish = (result: DownloadResult) => {
    if (settled) return
    settled = true
    resolve(result)
  }

  const fail = (err: unknown) => {
    if (settled) return
    const message = err instanceof Error ? err.message : String(err)
    activeRequests.delete(taskId)
    sendProgress({
      taskId, filename, downloaded, total,
      percent: 0, speed: '', status: 'error', error: message
    } as DownloadProgress)
    finish({ success: false, error: message })
  }

  activeRequests.set(taskId, { destroy: () => fail(new Error('下载已取消')), dest: tempDest })

  // 1. 获取本地已存在的临时文件字节大小，准备断点续传
  fs.ensureDir(savePath)
    .then(async () => {
      if (settled) return 0
      if (task.trustedHosts) assertTrustedDownloadUrl(url, task.trustedHosts)
      if (redirectCount === 0) {
        const previousSource = await fs.readFile(tempDest + '.source', 'utf8').catch(() => '')
        // Old parts may come from an unverified redirect even when labelled with
        // the same original URL. Only resume bytes from the current trust policy.
        const source = task.trustedHosts ? JSON.stringify(['publisher-https-v1', url, task.trustedHosts]) : url
        if (previousSource !== source) await fs.remove(tempDest)
        await fs.writeFile(tempDest + '.source', source)
      }
      return fs.pathExists(tempDest).then((exists) => {
        return exists ? fs.stat(tempDest).then((s) => s.size) : 0
      })
    })
    .then((existingSize) => {
      if (settled) return
      downloaded = existingSize
      const parsedUrl = new URL(url)
      const options: https.RequestOptions = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: {},
      }

      // 如果有已有字节，在 HTTP 头部请求 Range
      if (downloaded > 0) {
        options.headers = {
          ...options.headers,
          'Range': `bytes=${downloaded}-`
        }
      }

      const proto = url.startsWith('https') ? https : http
      const req = proto.request(options, (res) => {
        activeRequests.set(taskId, { destroy: () => req.destroy(new Error('下载已取消')), dest: tempDest })

        // 处理重定向
        if ([301, 302, 307, 308].includes(res.statusCode || 0)) {
          res.destroy()
          if (redirectCount >= MAX_REDIRECTS) {
            fail(new Error(`重定向次数超过限制 (${MAX_REDIRECTS})`))
            return
          }
          const redirectUrl = resolveRedirect(url, res.headers.location)
          if (redirectUrl) {
            settled = true
            activeRequests.delete(taskId)
            downloadInternal({ ...task, url: redirectUrl }, taskId, mainWindow, redirectCount + 1, resolve)
            return
          }
          fail(new Error('重定向 URL 无效'))
          return
        }

        // 处理 HTTP 状态码
        const isPartial = res.statusCode === 206
        const isOK = res.statusCode === 200

        if (!isOK && !isPartial) {
          res.destroy()
          fail(new Error(`HTTP 错误 ${res.statusCode}`))
          return
        }

        // 确定总文件大小
        if (isPartial) {
          // Content-Range: bytes 100-1000/1001
          const match = res.headers['content-range']?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
          if (!match || Number(match[1]) !== existingSize || Number(match[2]) + 1 !== Number(match[3])) {
            res.destroy()
            fail(new Error('服务器返回了不匹配的断点范围，请重新下载'))
            return
          }
          total = Number(match[3])
        } else {
          total = parseInt(res.headers['content-length'] || '-1', 10)
          downloaded = 0 // 如果服务器不支持 Range 且返回 200，说明需要重头下载，清空已下载字节数
        }

        // 打开写入流
        const fileFlags = isPartial ? 'a' : 'w'
        const file = fs.createWriteStream(tempDest, { flags: fileFlags })

        file.on('error', (err) => {
          res.destroy()
          fail(err)
        })

        res.on('error', (err) => {
          file.destroy()
          fail(err)
        })

        res.on('data', (chunk: Buffer) => {
          downloaded += chunk.length
          const elapsed = (Date.now() - startTime) / 1000
          const speedBps = elapsed > 0 ? (downloaded - existingSize) / elapsed : 0
          const speedStr = speedBps > 1024 * 1024
            ? `${(speedBps / 1024 / 1024).toFixed(1)} MB/s`
            : `${(speedBps / 1024).toFixed(1)} KB/s`

          const percent = total > 0 ? Math.round((downloaded / total) * 100) : -1

          sendProgress({
            taskId, filename, downloaded, total,
            percent, speed: speedStr, status: 'downloading'
          } as DownloadProgress)
        })

        file.on('finish', () => {
          if (settled) return
          file.close((err) => {
            if (settled) return
            if (total >= 0 && downloaded !== total) { fail(new Error('下载文件长度不完整')); return }
            if (err) {
              fail(err)
              return
            }
            const active = activeRequests.get(taskId)
            if (active) active.committing = true
            // 下载完成，将临时文件命名为最终文件
            fs.rename(tempDest, dest)
              .then(async () => {
                await fs.remove(tempDest + '.source').catch(() => {})
                activeRequests.delete(taskId)
                sendProgress({
                  taskId, filename, downloaded, total,
                  percent: 100, speed: '0 KB/s', status: 'completed'
                } as DownloadProgress)
                finish({ success: true })
              })
              .catch((renameErr) => {
                fail(renameErr)
              })
          })
        })

        res.pipe(file)
      })

      activeRequests.set(taskId, { destroy: () => req.destroy(new Error('下载已取消')), dest: tempDest })
      req.on('error', fail)

      req.setTimeout(30000, () => {
        req.destroy(new Error('请求超时，请检查网络连接'))
      })

      req.end()
    })
    .catch(fail)
}

export async function startDownload(
  task: DownloadTask,
  taskId: string,
  mainWindow: BrowserWindow
): Promise<{ success: boolean; error?: string }> {
  if (activeRequests.has(taskId) || [...activeRequests.values()].some(active => active.dest === path.join(task.savePath, task.filename) + '.part')) return { success: false, error: '下载任务已在运行' }
  return new Promise((resolve) => {
    downloadInternal(task, taskId, mainWindow, 0, resolve)
  })
}
