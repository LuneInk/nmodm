/**
 * networkOptimizer.ts
 * Windows 网络参数优化工具（对应 Python network_optimizer.py）
 * - 通过 netsh / reg 命令调整 TCP 栈参数，降低游戏联机延迟
 * - 包含：TcpAckFrequency / TcpNoDelay / NetworkThrottlingIndex / SystemResponsiveness
 * - 增强优化：添加管理员特权预检校验，在执行注册表及系统网络栈修改前进行主动拦截提示
 */
import { exec, execFile } from 'child_process'
import { promisify } from 'util'
import * as fs from 'fs-extra'
import * as path from 'path'
import { replaceFiles, withDataLock } from './fileTransaction'
import { getUserDataPath } from './paths'

const execAsync = promisify(exec)

export interface OptimizeResult {
  success: boolean
  log: string[]
  error?: string
}

const TCP_INTERFACES_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces'
const GAME_SCHED_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile\\Tasks\\Games'
const SYSTEM_PROFILE_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile'

export interface SavedNetworkOriginals {
  perInterface: Record<string, { tcpAckFrequency: string; tcpNoDelay: string }>
  networkThrottling: string
  systemResponsiveness: string
  savedAt: string
  gpuPriority?: string
  gamePriority?: string
  tcp?: TcpOriginals
}

function getNetworkStatePath(): string {
  return path.join(getUserDataPath(), 'network-optimization-state.json')
}

function restoreInterfaceKey(key: string): string {
  const canonical = key.replace(/^HKEY_LOCAL_MACHINE\\/i, 'HKLM\\')
  if (canonical.toLowerCase() === TCP_INTERFACES_KEY.toLowerCase()) return TCP_INTERFACES_KEY // Legacy enumeration fallback.
  const prefix = TCP_INTERFACES_KEY + '\\'
  if (!canonical.toLowerCase().startsWith(prefix.toLowerCase()) || !/^\{[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\}$/i.test(canonical.slice(prefix.length))) throw new Error('网络恢复配置含有无效的接口注册表路径')
  return canonical
}

async function saveNetworkState(state: SavedNetworkOriginals): Promise<void> {
  const statePath = getNetworkStatePath()
  await replaceFiles([{ file: statePath, data: JSON.stringify(state, null, 2) }])
}

async function loadNetworkState(): Promise<SavedNetworkOriginals | null> {
  try {
    const state: unknown = await fs.readJson(getNetworkStatePath())
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('网络恢复配置格式无效')
    const value = state as SavedNetworkOriginals
    if (!value.perInterface || typeof value.perInterface !== 'object' || Array.isArray(value.perInterface)) throw new Error('网络接口恢复配置无效')
    for (const [key, original] of Object.entries(value.perInterface)) {
      restoreInterfaceKey(key)
      if (!original || typeof original !== 'object') throw new Error('网络接口恢复配置无效')
      validateDword(original.tcpAckFrequency); validateDword(original.tcpNoDelay)
    }
    validateDword(value.networkThrottling); validateDword(value.systemResponsiveness)
    if (value.gpuPriority !== undefined) validateDword(value.gpuPriority)
    if (value.gamePriority !== undefined) validateDword(value.gamePriority)
    if (value.tcp !== undefined) validateTcp(value.tcp)
    return value
  } catch (error: any) { if (error.code === 'ENOENT') return null; throw error }
}

function validateDword(value: unknown): string | null {
  if (value === '未设置') return null
  if (typeof value !== 'string' || !/^(?:[0-9]{1,10}|0x[0-9a-f]{1,8})$/i.test(value) || Number(value) > 0xffffffff) throw new Error('网络恢复值必须为有效 DWORD 或未设置')
  return String(Number(value))
}
const registryExecutable = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')

async function removeNetworkState(): Promise<void> {
  await fs.remove(getNetworkStatePath())
}

/**
 * 收集应用前的原始值（query 注入以便测试）
 */
export async function collectNetworkOriginals(
  interfaces: string[],
  query: (keyPath: string, valueName: string) => Promise<string>,
): Promise<SavedNetworkOriginals> {
  const perInterface: Record<string, { tcpAckFrequency: string; tcpNoDelay: string }> = {}
  for (const iface of interfaces) {
    perInterface[iface] = {
      tcpAckFrequency: await query(iface, 'TcpAckFrequency'),
      tcpNoDelay: await query(iface, 'TCPNoDelay'),
    }
  }
  return {
    perInterface,
    networkThrottling: await query(SYSTEM_PROFILE_KEY, 'NetworkThrottlingIndex'),
    systemResponsiveness: await query(SYSTEM_PROFILE_KEY, 'SystemResponsiveness'),
    gpuPriority: await query(GAME_SCHED_KEY, 'GPU Priority'),
    gamePriority: await query(GAME_SCHED_KEY, 'Priority'),
    savedAt: new Date().toISOString(),
  }
}

export async function isProcessElevated(): Promise<boolean> {
  try {
    const { stdout } = await execAsync('whoami /groups', { timeout: 3000 })
    return stdout.includes('S-1-16-12288') || stdout.includes('S-1-16-16384')
  } catch {
    try {
      await execAsync('net session', { timeout: 3000 })
      return true
    } catch {
      return false
    }
  }
}

async function regSet(keyPath: string, valueName: string, type: string, data: string, log: string[]): Promise<void> {
  const value = validateDword(data)
  try {
    if (value === null) {
      if (await regQuery(keyPath, valueName) !== '未设置') await promisify(execFile)(registryExecutable(), ['delete', keyPath, '/v', valueName, '/f'], { windowsHide: true, timeout: 5000 })
    } else {
      await promisify(execFile)(registryExecutable(), ['add', keyPath, '/v', valueName, '/t', type, '/d', value, '/f'], { windowsHide: true, timeout: 5000 })
    }
    log.push(`[OK] ${valueName} = ${data}`)
  } catch (e: any) {
    log.push(`[ERROR] ${valueName} 设置失败: ${e.message}`)
    throw e
  }
}

async function regQuery(keyPath: string, valueName: string): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(registryExecutable(), ['query', keyPath, '/v', valueName], { timeout: 3000, windowsHide: true })
    const match = stdout.match(new RegExp(`${valueName}\\s+REG_\\w+\\s+([^\\r\\n]+)`, 'i'))
    return match?.[1]?.trim() || '未设置'
  } catch {
    // A failed value query may mean access denied, not absence. Verify the key is readable.
    await promisify(execFile)(registryExecutable(), ['query', keyPath], { timeout: 3000, windowsHide: true })
    return '未设置'
  }
}

async function interfaceKeyExists(key: string): Promise<boolean> {
  try {
    await promisify(execFile)(registryExecutable(), ['query', key], { timeout: 3000, windowsHide: true })
    return true
  } catch (error) {
    if (key === TCP_INTERFACES_KEY) throw error
    // Enumerate the readable parent to prove absence. A listed but unreadable key
    // is an error, so denied access never discards the saved restoration state.
    const { stdout } = await promisify(execFile)(registryExecutable(), ['query', TCP_INTERFACES_KEY], { timeout: 3000, windowsHide: true, maxBuffer: 1024 * 1024 })
    const listed = stdout.split(/\r?\n/).some(line => line.trim().replace(/^HKEY_LOCAL_MACHINE\\/i, 'HKLM\\').toLowerCase() === key.toLowerCase())
    if (listed) throw error
    return false
  }
}

async function netshQuery(keyword: string): Promise<string> {
  try {
    const { stdout } = await execAsync('netsh int tcp show global', { timeout: 5000 })
    const line = stdout.split('\n').find((item) => item.toLowerCase().includes(keyword.toLowerCase()))
    return line?.split(':').pop()?.trim() || '未知'
  } catch {
    return '未知'
  }
}

interface TcpOriginals { autoTuning: string; congestionProvider: string; ecn: string; rss: string }
const tcpAllowed = {
  autoTuning: ['disabled', 'highlyrestricted', 'restricted', 'normal', 'experimental'],
  congestionProvider: ['none', 'ctcp', 'dctcp', 'cubic', 'bbr2', 'default'],
  ecn: ['enabled', 'disabled', 'default'], rss: ['enabled', 'disabled', 'default'],
}
function validateTcp(value: unknown): asserts value is TcpOriginals {
  if (!value || typeof value !== 'object') throw new Error('TCP 恢复配置无效')
  for (const [key, allowed] of Object.entries(tcpAllowed)) {
    const setting = (value as any)[key]
    if (typeof setting !== 'string' || !allowed.includes(setting)) throw new Error(`无法安全恢复 TCP 参数: ${key}`)
  }
}
const systemTool = (name: string) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name)
async function collectTcpOriginals(): Promise<TcpOriginals> {
  const script = "$ErrorActionPreference = 'Stop'; $t = Get-NetTCPSetting -SettingName Internet; $o = Get-NetOffloadGlobalSetting; @{ autoTuning = [string]$t.AutoTuningLevelLocal; congestionProvider = [string]$t.CongestionProvider; ecn = [string]$t.EcnCapability; rss = [string]$o.ReceiveSideScaling } | ConvertTo-Json -Compress"
  const { stdout } = await promisify(execFile)(systemTool('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 10000, windowsHide: true })
  const parsed = JSON.parse(stdout.trim())
  const tcp = Object.fromEntries(Object.keys(tcpAllowed).map(key => [key, String(parsed[key]).toLowerCase()]))
  validateTcp(tcp)
  return tcp
}
async function setTcp(tcp: TcpOriginals, log: string[]): Promise<void> {
  validateTcp(tcp)
  const commands = [
    ['global', `autotuninglevel=${tcp.autoTuning}`],
    ['supplemental', 'template=internet', `congestionprovider=${tcp.congestionProvider}`],
    ['global', `ecncapability=${tcp.ecn}`], ['global', `rss=${tcp.rss}`],
  ]
  for (const command of commands) {
    await promisify(execFile)(systemTool('netsh.exe'), ['int', 'tcp', 'set', ...command], { timeout: 10000, windowsHide: true })
    log.push(`[OK] TCP ${command.join(' ')}`)
  }
}
async function enumerateNetworkInterfaces(): Promise<string[]> {
  const { stdout } = await promisify(execFile)(registryExecutable(), ['query', TCP_INTERFACES_KEY], { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 })
  const prefix = TCP_INTERFACES_KEY + '\\'
  const interfaces = stdout.split('\n').map(line => line.trim().replace(/^HKEY_LOCAL_MACHINE\\/i, 'HKLM\\')).filter(line => line.toLowerCase().startsWith(prefix.toLowerCase()) && !line.slice(prefix.length).includes('\\'))
  if (!interfaces.length) throw new Error('未能读取网络接口，未修改网络配置')
  return interfaces
}

export async function applyNetworkOptimizations(): Promise<OptimizeResult> {
  return withDataLock(async () => {
  const log: string[] = []

  try {
    log.push('执行网络优化提权预检...')
    const hasElevation = await isProcessElevated()
    if (!hasElevation) {
      log.push('[ERROR] 未检测到管理员权限！请右键选择“以管理员身份运行”启动程序后再试。')
      return { success: false, log, error: '需要管理员特权' }
    }
    log.push('[OK] 管理员权限验证通过，开始应用网络优化参数...')

    const interfaces = await enumerateNetworkInterfaces()
    log.push(`发现 ${interfaces.length} 个网络接口，正在写入低延迟参数...`)
    const previous = await loadNetworkState()
    if (previous && (!previous.tcp || previous.gpuPriority === undefined || previous.gamePriority === undefined)) throw new Error('旧备份缺少完整网络状态，请先恢复已记录的参数')
    const current = await collectNetworkOriginals(interfaces, regQuery)
    for (const [key, original] of Object.entries(current.perInterface)) {
      restoreInterfaceKey(key)
      validateDword(original.tcpAckFrequency); validateDword(original.tcpNoDelay)
    }
    validateDword(current.networkThrottling); validateDword(current.systemResponsiveness)
    validateDword(current.gpuPriority); validateDword(current.gamePriority)
    const originals: SavedNetworkOriginals = previous
      ? { ...previous, perInterface: { ...current.perInterface, ...previous.perInterface } }
      : { ...current, tcp: await collectTcpOriginals() }
    await saveNetworkState(originals)
    log.push('[OK] 已保存优化前的完整参数；重复优化保留首次备份')
    for (const iface of interfaces) {
      await regSet(iface, 'TcpAckFrequency', 'REG_DWORD', '1', log)
      await regSet(iface, 'TCPNoDelay', 'REG_DWORD', '1', log)
    }

    await regSet(GAME_SCHED_KEY, 'GPU Priority', 'REG_DWORD', '8', log)
    await regSet(GAME_SCHED_KEY, 'Priority', 'REG_DWORD', '6', log)
    await regSet(SYSTEM_PROFILE_KEY, 'NetworkThrottlingIndex', 'REG_DWORD', '0xffffffff', log)
    await regSet(SYSTEM_PROFILE_KEY, 'SystemResponsiveness', 'REG_DWORD', '0', log)

    await setTcp({ autoTuning: 'normal', congestionProvider: 'ctcp', ecn: 'enabled', rss: 'enabled' }, log)

    log.push('网络优化参数全部应用完成！建议重启生效。')
    return { success: true, log }
  } catch (e: any) {
    log.push(`[ERROR] 网络优化失败: ${e.message}`)
    return { success: false, log, error: e.message }
  }
  })
}

export async function restoreNetworkDefaults(): Promise<OptimizeResult> {
  return withDataLock(async () => {
  const log: string[] = []
  try {
    // Reject the entire persisted state before running even a partial restore.
    const originals = await loadNetworkState()
    const hasElevation = await isProcessElevated()
    if (!hasElevation) {
      log.push('[ERROR] 未检测到管理员权限！请右键选择“以管理员身份运行”启动程序后再试。')
      return { success: false, log, error: '需要管理员特权' }
    }

    const interfaces = originals ? Object.keys(originals.perInterface) : await enumerateNetworkInterfaces()
    for (const iface of interfaces) {
      const saved = originals?.perInterface[iface]
      const key = restoreInterfaceKey(iface)
      if (!(await interfaceKeyExists(key))) {
        log.push(`[INFO] 跳过已移除的网络接口: ${key}`)
        continue
      }
      await regSet(key, 'TcpAckFrequency', 'REG_DWORD', saved?.tcpAckFrequency || '未设置', log)
      await regSet(key, 'TCPNoDelay', 'REG_DWORD', saved?.tcpNoDelay || '未设置', log)
    }
    await regSet(SYSTEM_PROFILE_KEY, 'NetworkThrottlingIndex', 'REG_DWORD', originals?.networkThrottling || '10', log)
    await regSet(SYSTEM_PROFILE_KEY, 'SystemResponsiveness', 'REG_DWORD', originals?.systemResponsiveness || '20', log)
    if (originals?.gpuPriority !== undefined) await regSet(GAME_SCHED_KEY, 'GPU Priority', 'REG_DWORD', originals.gpuPriority, log)
    if (originals?.gamePriority !== undefined) await regSet(GAME_SCHED_KEY, 'Priority', 'REG_DWORD', originals.gamePriority, log)
    if (originals?.tcp) await setTcp(originals.tcp, log)
    else log.push('[WARN] 旧备份未记录 GPU/TCP 扩展参数，无法推断其原值；这些设置保持不变。')
    await removeNetworkState()
    log.push(originals?.tcp ? '网络参数已恢复为优化前的原始值，建议重启生效。' : '已恢复可确定的参数；缺少备份的扩展参数需要手动检查。')
    return { success: true, log }
  } catch (e: any) {
    log.push(`[ERROR] 恢复默认网络参数失败: ${e.message}`)
    return { success: false, log, error: e.message }
  }
  })
}

export interface NetworkInterfaceStatus {
  name: string
  metric: number
  mtu: string
  state: string
  type: string
}

export interface OptimizationStatus {
  optimized: boolean
  ipBroadcast: boolean
  metricOptimized: boolean
  tcpAckFreq: string
  tcpNoDelay: string
  networkThrottling: string
  systemResponsiveness: string
  autoTuning: string
  congestionProvider: string
  ecn: string
  rss: string
  interfaces: NetworkInterfaceStatus[]
}

function detectInterfaceType(name: string): string {
  const lowerName = name.toLowerCase()
  if (lowerName.includes('easytier') || lowerName.includes('tap') || lowerName.includes('tun')) return 'EasyTier'
  if (lowerName.includes('ethernet') || lowerName.includes('以太网')) return '有线网卡'
  if (lowerName.includes('wi-fi') || lowerName.includes('wlan') || lowerName.includes('无线')) return '无线网卡'
  if (lowerName.includes('loopback') || lowerName.includes('回环')) return '回环接口'
  return '其他'
}

export async function getNetworkInterfaces(): Promise<NetworkInterfaceStatus[]> {
  try {
    const { stdout } = await execAsync('netsh int ip show interface')
    const lines = stdout.split('\n')
    const interfaces: NetworkInterfaceStatus[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('Idx') || trimmed.startsWith('---')) continue
      const parts = trimmed.split(/\s{2,}/)
      if (parts.length >= 5) {
        interfaces.push({
          name: parts[4],
          metric: parseInt(parts[1] || '0', 10),
          mtu: parts[0] || '1500',
          state: parts[2] || 'unknown',
          type: detectInterfaceType(parts[4] || ''),
        })
      }
    }
    return interfaces
  } catch {
    return []
  }
}

async function isProcessRunning(processName: string): Promise<boolean> {
  try {
    const { stdout } = await execAsync(`tasklist /FI "IMAGENAME eq ${processName}"`, { timeout: 3000 })
    return stdout.toLowerCase().includes(processName.toLowerCase())
  } catch {
    return false
  }
}

export async function getOptimizationStatus(): Promise<OptimizeResult & { status?: OptimizationStatus }> {
  try {
    const interfaces = await getNetworkInterfaces()
    const registryInterfaces = await enumerateNetworkInterfaces()
    const firstInterface = registryInterfaces[0] || TCP_INTERFACES_KEY
    const tcpAckFreq = await regQuery(firstInterface, 'TcpAckFrequency')
    const tcpNoDelay = await regQuery(firstInterface, 'TCPNoDelay')
    const networkThrottling = await regQuery(SYSTEM_PROFILE_KEY, 'NetworkThrottlingIndex')
    const systemResponsiveness = await regQuery(SYSTEM_PROFILE_KEY, 'SystemResponsiveness')
    const autoTuning = await netshQuery('接收窗口自动调谐级别')
    const congestionProvider = await netshQuery('拥塞控制提供程序')
    const ecn = await netshQuery('ECN')
    const rss = await netshQuery('接收方缩放状态')
    const ipBroadcast = await isProcessRunning('WinIPBroadcast.exe')
    const metricOptimized = interfaces.some((item) => item.metric > 0 && item.metric <= 10)
    const optimized = tcpAckFreq !== '未设置' || tcpNoDelay !== '未设置' || networkThrottling !== '未设置' || systemResponsiveness !== '未设置'

    return {
      success: true,
      log: [],
      status: {
        optimized,
        ipBroadcast,
        metricOptimized,
        tcpAckFreq,
        tcpNoDelay,
        networkThrottling,
        systemResponsiveness,
        autoTuning,
        congestionProvider,
        ecn,
        rss,
        interfaces,
      },
    }
  } catch (e: any) {
    return { success: false, log: [], error: e.message }
  }
}
