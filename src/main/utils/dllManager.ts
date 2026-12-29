import { prepareSteamRestart } from './steamDesktopBroker'
/**
 * dllManager.ts
 * DLL 管理与进程隔离启动（对应 Python dll_manager.py）
 * - steamclient DLL 强制卸载
 * - DLL 目录隔离启动（防止破解 DLL 污染游戏进程）
 * - Steam 进程重启
 * - 环境变量清理
 */
import { exec, spawn, type ChildProcess } from 'child_process'
import { promisify } from 'util'

/**
 * 转义 bat 文件中的双引号路径（防止命令注入）
 * Windows 路径中的双引号需转义为 ""
 */
export function escapeBatPath(p: string): string {
  return p.replace(/"/g, '""')
}

/**
 * 校验启动参数：只允许 -- 开头的标志和字母数字
 */
export function validateLaunchParam(param: string): boolean {
  // 允许 --xxx 或 --xxx=yyy 格式
  return param === '-d' || /^--[a-zA-Z0-9_-]+(=[a-zA-Z0-9._-]+)?$/.test(param)
}

/**
 * 过滤并转义启动参数数组
 */
export function sanitizeLaunchParams(params: string[]): string[] {
  return params.filter(validateLaunchParam)
}

/**
 * 校验文件名安全性（防止路径遍历）
 * 只允许字母、数字、连字符、下划线、点
 */
export function isSafeFilename(name: string): boolean {
  // 禁止路径分隔符和 ..
  if (/[\\/:]/.test(name)) return false
  if (name.includes('..')) return false
  return /^[a-zA-Z0-9._-]+$/.test(name)
}

/**
 * 校验路径是否在指定目录内（防止路径遍历）
 */
export function isPathSafe(filePath: string, baseDir: string): boolean {
  const resolved = path.resolve(filePath)
  const base = path.resolve(baseDir)
  return resolved === base || resolved.startsWith(base + path.sep)
}
import * as fs from 'fs-extra'
import * as path from 'path'

const execAsync = promisify(exec)

/**
 * 按名称终止进程，可排除指定 PID（防止误杀自身）
 */
async function killProcessByName(name: string, excludePid?: number): Promise<void> {
  const { stdout } = await execAsync(`tasklist /FO CSV /NH /FI "IMAGENAME eq ${name}"`, { timeout: 5000, windowsHide: true })
  const pids: number[] = []
  for (const line of stdout.split('\n')) {
    const match = line.match(/".+?","(\d+)"/)
    if (match) {
      const pid = parseInt(match[1], 10)
      if (pid && pid !== excludePid) pids.push(pid)
    }
  }
  for (const pid of pids) {
    await execAsync(`taskkill /F /PID ${pid}`, { timeout: 5000, windowsHide: true })
  }
}

/** spawn() may return a ChildProcess and report ENOENT/EACCES asynchronously. */
export async function waitForProcessSpawn(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/**
 * 清理 Steam 相关环境变量
 */
export function cleanupSteamEnvironment(env: NodeJS.ProcessEnv = { ...process.env }): NodeJS.ProcessEnv {
  const cleaned = { ...env }
  delete cleaned.STEAM_COMPAT_DATA_PATH
  delete cleaned.STEAM_COMPAT_CLIENT_INSTALL_PATH
  return cleaned
}

/**
 * 获取 DLL 目录（Windows SetDllDirectoryW 的 Node.js 等价方案）
 * 通过设置 PATH 环境变量来控制 DLL 搜索路径
 */
export function createDllIsolatedEnv(gameDir: string): NodeJS.ProcessEnv {
  const cleaned = cleanupSteamEnvironment()
  // 将游戏目录从 PATH 中移除，防止破解 DLL 被系统加载
  const pathSep = process.platform === 'win32' ? ';' : ':'
  const pathParts = (cleaned.PATH || cleaned.Path || '').split(pathSep).filter((p) => {
    const normalized = path.resolve(p).toLowerCase()
    return normalized !== path.resolve(gameDir).toLowerCase()
  })
  return {
    ...cleaned,
    PATH: pathParts.join(pathSep),
    Path: pathParts.join(pathSep),
  }
}

/**
 * 在 DLL 隔离上下文中启动游戏（对应 Python safe_launch_game）
 * 防止 steamclient.dll 等破解 DLL 注入游戏进程
 */
export async function safeLaunchGame(
  batPath: string,
  gameDir: string
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!fs.existsSync(batPath)) {
      return { success: false, error: `启动脚本不存在: ${batPath}` }
    }

    // 创建隔离环境
    const isolatedEnv = createDllIsolatedEnv(gameDir)

    // 在隔离环境中启动
    const child = spawn('cmd.exe', ['/c', batPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: isolatedEnv,
      cwd: path.dirname(batPath),
    })
    await waitForProcessSpawn(child)

    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

/**
 * 强制卸载 steamclient DLL（对应 Python force_unload_steamclient）
 * 在 Electron 中通过 taskkill 终止相关进程来间接实现
 */
export async function forceUnloadSteamclient(): Promise<{ success: boolean; message: string }> {
  try {
    // 终止 steamclient_loader 进程
    await killProcessByName('steamclient_loader.exe', process.pid)
    await killProcessByName('steamclient64.exe', process.pid)

    return { success: true, message: 'steamclient 相关进程已清理' }
  } catch (e: any) {
    return { success: false, message: e.message }
  }
}

/**
 * 重启 Steam 进程（对应 Python restart_steam_processes）
 */
export async function restartSteamProcesses(): Promise<{ success: boolean; message: string }> {
  let broker: Awaited<ReturnType<typeof prepareSteamRestart>> | undefined
  try {
    // Verify the desktop broker before terminating any running Steam process.
    broker = await prepareSteamRestart()
    await killProcessByName('steam.exe', process.pid)
    await killProcessByName('steamwebhelper.exe')
    await killProcessByName('steamclient_loader.exe')
    await new Promise(resolve => setTimeout(resolve, 2000))
    await broker.launch()
    return { success: true, message: '已通过桌面请求以普通权限启动 Steam' }
  } catch (e: any) {
    return { success: false, message: 'Steam 重启失败：' + e.message }
  } finally { broker?.cancel() }
}
