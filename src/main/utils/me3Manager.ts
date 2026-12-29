import { fullMe3Directory, fullMe3Executable, installedFullMe3Directory, queryToolVersion } from './me3Executable'
import { getHttpsJson } from './boundedHttps'
import * as https from 'https'
import * as fs from 'fs-extra'
import * as path from 'path'
import { exec, spawn } from 'child_process'
import { promisify } from 'util'
import { BrowserWindow } from 'electron'
import { startDownload, assertTrustedDownloadUrl } from './downloadManager'
import { getMe3pDir, getEsrDir, getOnlineFixDir } from './paths'
import { installToolArchive, hasToolFiles } from './toolArchive'
import { onlineFixResourceStatus, ensureOnlineFixResources, ONLINEFIX_RESOURCE_FILES } from './onlineFixResources'

const execAsync = promisify(exec)
const GITHUB_DOWNLOAD_HOSTS = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']
const MICROSOFT_DOWNLOAD_HOSTS = ['aka.ms', 'download.visualstudio.microsoft.com']
const ME3_API = 'https://api.github.com/repos/garyttierney/me3/releases/latest'
const EASYTIER_API_LATEST = 'https://api.github.com/repos/EasyTier/EasyTier/releases/latest'
const EASYTIER_API_ALL = 'https://api.github.com/repos/EasyTier/EasyTier/releases'
const ONLINEFIX_URL = 'https://github.com/QykXczj/test/releases/download/tests/OnlineFix.zip'
const VCREDIST_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
const CACHE_TTL = 5 * 60 * 1000

interface ReleaseAsset {
  name: string
  browser_download_url: string
}

interface ReleaseInfo {
  tag_name: string
  name?: string
  published_at?: string
  prerelease?: boolean
  assets?: ReleaseAsset[]
}

interface CacheEntry {
  data: ReleaseSummary
  timestamp: number
}

interface ReleaseSummary {
  tagName: string
  version?: string
  name?: string
  publishedAt?: string
  prerelease: boolean
}

const easytierCache: Record<string, CacheEntry> = {}

function httpsGetJson<T>(url: string, timeoutMs = 15000, redirects = 0): Promise<T> {
  return new Promise((resolve, reject) => {
    assertTrustedDownloadUrl(url, ['api.github.com'])
    const req = https.get(url, { headers: { 'User-Agent': 'nmodm-electron' } }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode || 0)) {
        const loc = res.headers.location
        res.destroy()
        if (!loc || redirects >= 5) { reject(new Error('发布信息重定向无效或超过限制')); return }
        try {
          httpsGetJson<T>(new URL(loc, url).href, timeoutMs, redirects + 1).then(resolve).catch(reject)
        } catch (error) {
          reject(error)
        }
        return
      }
      if (res.statusCode !== 200) {
        res.destroy()
        reject(new Error(`HTTP ${res.statusCode}`))
        return
      }
      let data = ''
      res.on('data', (c: Buffer) => {
        if (data.length + c.length > 2 * 1024 * 1024) { reject(Error('Release information too large')); res.destroy(); return }
        data += c.toString()
      })
      res.on('error', reject)
      res.on('end', () => {
        try {
          resolve(JSON.parse(data) as T)
        } catch (e) {
          reject(e)
        }
      })
    })
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')))
  })
}

function pickAsset(release: ReleaseInfo, name: string): string | null {
  for (const asset of release.assets || []) {
    if (asset.name === name) return asset.browser_download_url
  }
  return null
}

export class Me3Manager {
  private me3Dir: string
  private esrDir: string
  private onlinefixDir: string

  constructor() {
    this.me3Dir = getMe3pDir()
    this.esrDir = getEsrDir()
    this.onlinefixDir = getOnlineFixDir()
  }

  async getMe3Status() {
    const fullExecutable = await fullMe3Executable()
    return {
      portableInstalled: this.isMe3PortableInstalled(),
      portableVersion: await this.getMe3PortableVersion(),
      fullExecutable,
      fullInstalled: fullExecutable !== null,
      fullVersion: fullExecutable ? await queryToolVersion(fullExecutable).catch(() => null) : null,
    }
  }

  async getMe3Latest() {
    const release = await httpsGetJson<ReleaseInfo>(ME3_API)
    return {
      tagName: release.tag_name,
      name: release.name,
      publishedAt: release.published_at,
      prerelease: !!release.prerelease,
      hasPortable: !!pickAsset(release, 'me3-windows-amd64.zip'),
      hasInstaller: !!pickAsset(release, 'me3_installer.exe'),
    }
  }

  isMe3PortableInstalled(): boolean {
    return hasToolFiles(this.me3Dir, ['bin/me3.exe', 'bin/me3-launcher.exe'])
  }

  async getMe3PortableVersion(): Promise<string | null> {
    if (!this.isMe3PortableInstalled()) return null
    const me3Exe = path.join(this.me3Dir, 'bin', 'me3.exe')
    if (fs.existsSync(me3Exe)) {
      try {
        const version = await queryToolVersion(me3Exe)
        if (version) return version
      } catch (e) {}
    }
    const vf = path.join(this.me3Dir, 'version.json')
    if (fs.existsSync(vf)) {
      try {
        return fs.readJsonSync(vf).version || null
      } catch (e) {}
    }
    return null
  }

  async isMe3FullInstalled(): Promise<boolean> {
    return (await fullMe3Executable()) !== null
  }

  async getMe3FullVersion(): Promise<string | null> {
    const executable = await fullMe3Executable()
    if (!executable) return null
    return queryToolVersion(executable).catch(() => null)
  }

  async listVersions() {
    const releases = await getHttpsJson(ME3_API.replace('/latest','?per_page=40'),15000,{'User-Agent':'Nmodm'})
    if (!Array.isArray(releases)) throw Error('ME3 releases unavailable')
    return releases.filter((item:ReleaseInfo) => /^v?\d+\.\d+\.\d+[\w.-]*$/.test(item.tag_name) && pickAsset(item,'me3-windows-amd64.zip'))
      .map((item:ReleaseInfo) => ({ tag: item.tag_name, date: item.published_at?.slice(0,10), prerelease: !!item.prerelease }))
  }

  async downloadMe3Portable(mainWindow: BrowserWindow, tag?: string) {
    if (tag !== undefined && (typeof tag !== 'string' || !/^v?\d+\.\d+\.\d+[\w.-]{0,40}$/.test(tag))) throw Error('Invalid ME3 release tag')
    const release = await httpsGetJson<ReleaseInfo>(tag ? ME3_API.replace('/latest','/tags/'+tag) : ME3_API)
    if (tag && release.tag_name !== tag) throw Error('Unexpected ME3 release')
    const url = pickAsset(release, 'me3-windows-amd64.zip')
    if (!url) return { success: false, error: '未找到 me3-windows-amd64.zip 资源' }
    if (tag && url !== 'https://github.com/garyttierney/me3/releases/download/'+tag+'/me3-windows-amd64.zip') throw Error('Unexpected ME3 publisher')
    const result = await this.downloadFromPublisher(mainWindow, url, this.me3Dir, 'me3-windows-amd64.zip', 'me3-portable')
    if (!result.success) return result
    const zipPath = path.join(this.me3Dir, 'me3-windows-amd64.zip')
    const extracted = await installToolArchive(zipPath, this.me3Dir, ['bin/me3.exe', 'bin/me3-launcher.exe'])
    if (!extracted.success) return { success: false, error: `ME3 解压失败: ${extracted.error || '未知错误'}` }
    await fs.writeJson(path.join(this.me3Dir, 'version.json'), {
      version: release.tag_name,
      tag: release.tag_name,
      published_at: release.published_at,
      download_time: new Date().toISOString(),
    }, { spaces: 2 })
    return { success: true }
  }

  async downloadMe3Installer(mainWindow: BrowserWindow) {
    const release = await httpsGetJson<ReleaseInfo>(ME3_API)
    const url = pickAsset(release, 'me3_installer.exe')
    if (!url) return { success: false, error: '未找到 me3_installer.exe 资源' }
    const result = await this.downloadFromPublisher(mainWindow, url, this.me3Dir, 'me3_installer.exe', 'me3-installer')
    return result.success ? { success: true, installerPath: path.join(this.me3Dir, 'me3_installer.exe') } : result
  }

  async installMe3Installer(installerPath: string) {
    if (!hasToolFiles(path.dirname(installerPath), [path.basename(installerPath)])) return { success: false, error: '安装程序不存在或为空' }
    const installDir = await installedFullMe3Directory() || fullMe3Directory()
    if (!installDir) return { success: false, error: '无法定位本地应用目录' }
    try {
      await fs.ensureDir(installDir)
      return await new Promise<{ success: boolean; installDir?: string; error?: string }>((resolve) => {
        // NSIS requires /D to be the final, unquoted argument even when the path contains spaces.
        const child = spawn(installerPath, ['/S', `/D=${installDir}`], { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, argv0: `"${path.resolve(installerPath)}"` })
        const timer = setTimeout(() => resolve({ success: false, error: '安装超时，请检查安装程序状态后刷新' }), 120000)
        child.once('error', (error) => { clearTimeout(timer); resolve({ success: false, error: error.message }) })
        child.once('close', (code) => {
          clearTimeout(timer)
          const installed = hasToolFiles(installDir, ['bin/me3.exe', 'bin/me3-launcher.exe'])
          resolve(code === 0 && installed ? { success: true, installDir } : { success: false, error: `安装未完成（退出码 ${code}），请检查核心文件` })
        })
      })
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) } }
  }

  async uninstallMe3Full() {
    try {
      const directory = await installedFullMe3Directory()
      if (!directory) return { success: false, error: '未找到 me3 安装路径' }
      const candidates = [path.join(directory, 'uninstall.exe'), path.join(directory, 'bin', 'uninstall.exe')]
      const uninstallPath = candidates.find(item => hasToolFiles(path.dirname(item), [path.basename(item)]))
      if (!uninstallPath) return { success: false, error: '未找到已管理安装目录中的卸载程序' }
      // 静默卸载：/S 参数 + 等待完成 + 验证
      const child = spawn(uninstallPath, ['/S'], { cwd: directory, stdio: 'ignore', windowsHide: true })
      return await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          resolve({ success: false, error: '卸载超时' })
        }, 30000)
        child.on('close', async () => {
          clearTimeout(timeout)
          // 等待 2 秒让文件释放
          await new Promise((r) => setTimeout(r, 2000))
          resolve(hasToolFiles(directory, ['bin/me3.exe', 'bin/me3-launcher.exe']) ? { success: false, error: '卸载后核心文件仍存在' } : { success: true })
        })
        child.on('error', (err: Error) => {
          clearTimeout(timeout)
          resolve({ success: false, error: err.message })
        })
      })
    } catch (e: any) {
      return { success: false, error: e.message }
    }
  }

  async getEasyTierStatus() {
    const vf = path.join(this.esrDir, 'version.json')
    let isPrerelease = false
    if (fs.existsSync(vf)) {
      try {
        isPrerelease = !!fs.readJsonSync(vf).is_prerelease
      } catch (e) {}
    }
    return {
      installed: hasToolFiles(this.esrDir, ['easytier-core.exe', 'easytier-cli.exe']),
      version: await this.getCurrentEasyTierVersion(),
      isPrerelease,
    }
  }

  async getEasyTierLatest(includePrerelease = false) {
    const cacheKey = includePrerelease ? 'prerelease' : 'release'
    const cached = easytierCache[cacheKey]
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.data
    const apiUrl = includePrerelease ? EASYTIER_API_ALL : EASYTIER_API_LATEST
    const data = await httpsGetJson<ReleaseInfo | ReleaseInfo[]>(apiUrl)
    const release = Array.isArray(data) ? data[0] : data
    const result = {
      tagName: release.tag_name,
      version: String(release.tag_name || '').replace(/^v/, ''),
      name: release.name,
      publishedAt: release.published_at,
      prerelease: !!release.prerelease,
    }
    easytierCache[cacheKey] = { data: result, timestamp: Date.now() }
    return result
  }

  async getCurrentEasyTierVersion(): Promise<string | null> {
    if (!hasToolFiles(this.esrDir, ['easytier-core.exe', 'easytier-cli.exe'])) return null
    const exe = path.join(this.esrDir, 'easytier-core.exe')
    if (fs.existsSync(exe)) {
      try {
        const { stdout } = await execAsync(`"${exe}" -V`, { timeout: 5000, windowsHide: true })
        const m = stdout.match(/easytier-core\s+(\d+\.\d+\.\d+)/)
        if (m) return m[1]
      } catch (e) {}
    }
    const vf = path.join(this.esrDir, 'version.json')
    if (fs.existsSync(vf)) {
      try {
        return fs.readJsonSync(vf).version || null
      } catch (e) {}
    }
    return null
  }

  async downloadEasyTier(mainWindow: BrowserWindow, includePrerelease = false) {
    const latest = await this.getEasyTierLatest(includePrerelease)
    if (!latest.version) return { success: false, error: '无法获取 EasyTier 最新版本' }
    const filename = `easytier-windows-x86_64-v${latest.version}.zip`
    const url = `https://github.com/EasyTier/EasyTier/releases/download/v${latest.version}/${filename}`
    const result = await this.downloadFromPublisher(mainWindow, url, this.esrDir, filename, 'easytier')
    if (!result.success) return result
    const extracted = await installToolArchive(path.join(this.esrDir, filename), this.esrDir, ['easytier-core.exe', 'easytier-cli.exe'], 'easytier-')
    if (!extracted.success) return { success: false, error: `EasyTier 解压失败: ${extracted.error || '未知错误'}` }
    await fs.writeJson(path.join(this.esrDir, 'version.json'), {
      version: latest.version,
      is_prerelease: includePrerelease,
      version_type: includePrerelease ? 'prerelease' : 'release',
      download_time: new Date().toISOString(),
    }, { spaces: 2 })
    return { success: true }
  }

  async getOnlineFixStatus() {
    return onlineFixResourceStatus()
  }

  async downloadOnlineFix(mainWindow: BrowserWindow) {
    const result = await this.downloadFromPublisher(mainWindow, ONLINEFIX_URL, this.onlinefixDir, 'OnlineFix.zip', 'onlinefix')
    if (!result.success) return result
    const extracted = await ensureOnlineFixResources(ONLINEFIX_RESOURCE_FILES, true)
    if (!extracted.success) return { success: false, error: `OnlineFix 解压失败: ${extracted.error || '未知错误'}` }
    await fs.writeFile(path.join(this.onlinefixDir, '.onlinefix_extracted'), `OnlineFix extracted at ${new Date().toISOString()}`, 'utf-8')
    // 下载后完整性校验
    const status = await this.getOnlineFixStatus()
    if (!status.available) {
      return { success: false, error: `解压后文件不完整，缺失: ${status.missing.join(', ')}` }
    }
    return { success: true }
  }

  async fixVcredist(mainWindow: BrowserWindow) {
    const toolsDir = path.join(this.me3Dir, 'tools')
    const result = await this.downloadFromPublisher(mainWindow, VCREDIST_URL, toolsDir, 'vc_redist.x64.exe', 'vcredist')
    if (!result.success) return result
    const exe = path.join(toolsDir, 'vc_redist.x64.exe')
    const child = spawn(exe, ['/install', '/passive', '/quiet', '/norestart', `/log=${path.join(toolsDir, 'vcredist_install.log')}`], { windowsHide: true })
    return await new Promise((resolve) => {
      child.on('close', (code: number) => resolve(code === 0 || code === 3010 ? { success: true, code } : { success: false, code, error: `安装失败，错误码: ${code}` }))
      child.on('error', (err: Error) => resolve({ success: false, error: err.message }))
    })
  }

  private async downloadFromPublisher(mainWindow: BrowserWindow, url: string, savePath: string, filename: string, taskId: string) {
    // No independent publisher signature/digest is available for all tools.
    // Do not substitute mirrors for either metadata or executable bytes.
    const trustedHosts = taskId === 'vcredist' ? MICROSOFT_DOWNLOAD_HOSTS : GITHUB_DOWNLOAD_HOSTS
    const result = await startDownload({ url, savePath, filename, trustedHosts }, taskId, mainWindow)
    if (!result.success) return result
    if (!hasToolFiles(savePath, [filename])) return { success: false, error: '下载文件不存在或为空' }
    return result
  }

}
