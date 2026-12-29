/**
 * seamlessModUpdater.ts
 * 无缝 MOD 更新（对应 Python SeamlessModChecker + SeamlessModDownloader）
 * - API: https://zx.xc86.pp.ua
 * - 检查更新: GET ?action=latest
 * - 下载: GET ?version=<version>
 */
import { getHttpsJson, downloadHttpsFile } from './boundedHttps'
import { withDataLock } from './fileTransaction'
import * as fs from 'fs-extra'
import * as path from 'path'
import { getModsDir } from './paths'
import { safeExtractZipDetailed, TOOL_ZIP_LIMITS } from './zipUtils'

const API_URL = 'https://zx.xc86.pp.ua'

export interface ModVersionInfo {
  version: string
  [key: string]: any
}

export interface CheckResult {
  success: boolean
  localVersion?: string | null
  latestVersion?: string
  needsUpdate?: boolean
  latestInfo?: ModVersionInfo | null
  error?: string
}

export interface DownloadResult {
  success: boolean
  message: string
  error?: string
}

function updateHeaders(): Record<string, string> {
  const token = process.env.NMODM_SEAMLESS_TOKEN?.trim()
  if (!token) throw new Error('无缝更新服务尚未配置访问凭据，请配置 NMODM_SEAMLESS_TOKEN 后重启应用')
  if (/[\r\n]/.test(token)) throw new Error('无缝更新访问凭据格式无效')
  return { Authorization: `Bearer ${token}` }
}

/**
 * 获取本地版本
 * 对应 Python get_local_version
 */
export async function getLocalModVersion(): Promise<string | null> {
  try {
    const versionFile = path.join(getModsDir(), 'SeamlessCoop', 'version.json')
    if (await fs.pathExists(versionFile)) {
      const data = await fs.readJson(versionFile)
      return data.version || null
    }
    return null
  } catch {
    return null
  }
}

/**
 * 比较版本号
 * 对应 Python compare_versions
 */
export function compareVersions(local: string, latest: string): boolean {
  if (!local) return true
  try {
    const localParts = local.split('.').map((n) => parseInt(n, 10) || 0)
    const latestParts = latest.split('.').map((n) => parseInt(n, 10) || 0)
    while (localParts.length < 3) localParts.push(0)
    while (latestParts.length < 3) latestParts.push(0)
    for (let i = 0; i < 3; i++) {
      if (latestParts[i] > localParts[i]) return true
      if (latestParts[i] < localParts[i]) return false
    }
    return false
  } catch {
    return true
  }
}

/**
 * 检查 MOD 更新
 * 对应 Python SeamlessModChecker.run
 */
export async function checkSeamlessUpdate(): Promise<CheckResult> {
  try {
    const localVersion = await getLocalModVersion()
    const data = await getHttpsJson(`${API_URL}?action=latest`, 10000, updateHeaders())

    if (!data.success) {
      return { success: false, error: `API 返回错误: ${data.message || '未知错误'}` }
    }

    const latestInfo: ModVersionInfo = data.data
    if (!latestInfo || !latestInfo.version) {
      return { success: false, error: '未获取到版本信息' }
    }

    return {
      success: true,
      localVersion,
      latestVersion: latestInfo.version,
      needsUpdate: localVersion ? compareVersions(localVersion, latestInfo.version) : true,
      latestInfo,
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

/**
 * 下载并安装无缝 MOD
 * 对应 Python SeamlessModDownloader.run
 */
export async function downloadSeamlessUpdate(versionInfo: ModVersionInfo): Promise<DownloadResult> {
  return withDataLock(async () => {
    let tempDir: string | undefined
    try {
      const headers = updateHeaders()
      const version = versionInfo?.version
      if (typeof version !== 'string' || !version.trim()) throw new Error('版本信息无效')
      const modsDir = getModsDir()
      const seamlessDir = path.join(modsDir, 'SeamlessCoop')
      await fs.ensureDir(modsDir)
      tempDir = await fs.mkdtemp(path.join(modsDir, '.seamless-update-'))
      const tempZip = path.join(tempDir, 'download.zip')
      const extractedDir = path.join(tempDir, 'extracted')
      await downloadHttpsFile(`${API_URL}?version=${encodeURIComponent(version)}`, tempZip, TOOL_ZIP_LIMITS.compressedBytes, 30000, headers)
      const extracted = await safeExtractZipDetailed(tempZip, extractedDir, true)
      if (!extracted.success) throw new Error(`解压失败: ${extracted.error || '未知错误'}`)
      const folder = (await fs.readdir(extractedDir)).find(name => name.toLowerCase() === 'seamlesscoop')
      const extractedPath = folder && path.join(extractedDir, folder)
      if (!extractedPath || !(await fs.lstat(extractedPath)).isDirectory()) throw new Error('ZIP 中未找到 SeamlessCoop 文件夹')
      await fs.writeJson(path.join(extractedPath, 'version.json'), versionInfo, { spaces: 2 })
      // Download and validate fully before moving the current installation.
      const backup = path.join(tempDir, 'previous')
      const hadPrevious = await fs.pathExists(seamlessDir)
      if (hadPrevious) await fs.rename(seamlessDir, backup)
      try { await fs.rename(extractedPath, seamlessDir) }
      catch (error) {
        if (hadPrevious) {
          try { await fs.rename(backup, seamlessDir) }
          catch {
            const recovery = backup
            tempDir = undefined // Keep the original installation for manual recovery.
            throw new Error(`安装失败且无法回滚，原文件保存在: ${recovery}`)
          }
        }
        throw error
      }
      return { success: true, message: `无缝 MOD v${version} 安装成功` }
    } catch (e: any) { return { success: false, message: e.message, error: e.message } }
    finally { if (tempDir) await fs.remove(tempDir).catch(() => {}) }
  })
}
