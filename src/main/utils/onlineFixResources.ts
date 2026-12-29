import * as fs from 'fs-extra'
import * as path from 'path'
import { createHash } from 'crypto'
import { getOnlineFixDir, getResourcesPath, isPackaged } from './paths'
import { installToolArchive } from './toolArchive'
import baseline from '../../../resources/bundled-onlinefix/manifest.json'

export const ONLINEFIX_CORE_FILES = ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll']
export const ONLINEFIX_RESOURCE_FILES = [...ONLINEFIX_CORE_FILES, 'steam_api64.dll', 'esl2.zip']
let queue: Promise<unknown> = Promise.resolve()

function bundledArchive(): string | null {
  const root = getResourcesPath()
  return root ? path.join(root, ...(isPackaged() ? [] : ['resources']), 'bundled-onlinefix', 'OnlineFix.zip') : null
}
async function regularFile(file: string | null): Promise<boolean> {
  if (!file) return false
  return fs.lstat(file).then(s => s.isFile() && !s.isSymbolicLink() && s.size > 0, () => false)
}
export async function missingOnlineFixFiles(required = ONLINEFIX_CORE_FILES): Promise<string[]> {
  const checks = await Promise.all(required.map(name => regularFile(path.join(getOnlineFixDir(), name))))
  return required.filter((_, i) => !checks[i])
}

/** Read-only: a bundled baseline is usable before its first extraction. */
export async function onlineFixResourceStatus() {
  const localMissing = await missingOnlineFixFiles(ONLINEFIX_RESOURCE_FILES)
  const bundled = await regularFile(bundledArchive())
  const localCore = ONLINEFIX_CORE_FILES.every(name => !localMissing.includes(name))
  return {
    available: localCore || bundled,
    missing: bundled ? [] : localMissing,
    source: localCore ? 'local' as const : bundled ? 'bundled' as const : null,
    eslAvailable: !localMissing.includes('esl2.zip') || bundled,
    bundledVersion: bundled ? baseline.version : null,
  }
}

/** Keep local updates authoritative; fall back to the immutable built-in baseline. */
export function ensureOnlineFixResources(required = ONLINEFIX_CORE_FILES, repair = false): Promise<{ success: boolean; error?: string }> {
  const result = queue.then(async () => {
    try {
      if (!repair && !(await missingOnlineFixFiles(required)).length) return { success: true }
      const local = path.join(getOnlineFixDir(), 'OnlineFix.zip')
      const bundled = bundledArchive()
      const source = await fs.pathExists(local) ? local : bundled
      if (!source || !(await regularFile(source))) return { success: false, error: '缺少可用的 OnlineFix 资源，请修复程序资源或从网络更新补丁' }
      if (source === bundled) {
        if ((await fs.stat(source)).size !== baseline.bytes) throw Error('内置 OnlineFix 资源大小不匹配，请重新获取完整程序')
        const hash = createHash('sha256')
        for await (const chunk of fs.createReadStream(source)) hash.update(chunk)
        if (hash.digest('hex') !== baseline.sha256) throw Error('内置 OnlineFix 资源校验失败，请重新获取完整程序')
      }
      const missing = await missingOnlineFixFiles(ONLINEFIX_RESOURCE_FILES)
      const preservePaths = repair ? [] : ONLINEFIX_RESOURCE_FILES.filter(name => !missing.includes(name))
      const installed = await installToolArchive(source, getOnlineFixDir(), required, undefined, true, { preservePaths })
      if (!installed.success) return installed
      await fs.writeFile(path.join(getOnlineFixDir(), '.onlinefix_extracted'), new Date().toISOString(), 'utf8')
      return { success: true }
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) } }
  })
  queue = result.catch(() => {})
  return result
}
