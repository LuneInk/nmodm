import * as fs from 'fs-extra'
import * as path from 'path'
import { execFile, spawn, type ChildProcess } from 'child_process'
import { promisify } from 'util'
import { EslSession } from './eslSession'
import { prepareEslLaunch } from './eslDeployment'
import { getEslDir } from './paths'
import { parseEslIni, isValidSteamId } from './eslManager'
import { setLanMode } from './lanModeDetector'
import { waitForEslEnvironment } from './eslReadiness'

async function closeLoader(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (!child.pid) throw Error('无法确定联机客户端进程')
  let timer: ReturnType<typeof setTimeout> | undefined
  let onExit: () => void = () => {}
  const closed = new Promise<void>((resolve, reject) => {
    onExit = resolve
    child.once('exit', onExit)
    timer = setTimeout(() => reject(Error('请关闭联机客户端窗口后重试退出')), 5000)
  })
  // Non-forced taskkill sends WM_CLOSE, allowing ColdClientLoader to restore its registry changes.
  // Only target our owned PID; do not kill the user's Steam process here.
  const request = promisify(execFile)(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe'), ['/PID', String(child.pid)], { windowsHide: true, timeout: 5000 })
  try { await Promise.all([closed, request]) }
  finally { if (timer) clearTimeout(timer); child.removeListener('exit', onExit) }
}
const session = new EslSession({
  prepare: async game => {
    const data = parseEslIni(await fs.readFile(path.join(getEslDir(), 'steam_settings/configs.user.ini'), 'utf8'))
    if (!data.account_name?.trim() || !isValidSteamId(data.account_steamid || '')) throw Error('请先保存有效的玩家名称和 Steam ID')
    return prepareEslLaunch(game)
  },
  spawn: launch => spawn(launch.executable, launch.args, { cwd: launch.cwd, shell: false, windowsHide: true, stdio: 'ignore' }),
  waitReady: (child, launch) => waitForEslEnvironment(child, launch.cwd),
  stop: closeLoader,
  setActive: setLanMode,
})
export const startEslSession = (game: string) => session.start(game)
export const stopEslSession = () => session.stop()
export const isEslSessionRunning = () => session.running()
export const isEslSessionActive = () => session.active()
export const blockEslStarts = () => session.blockStarts()
