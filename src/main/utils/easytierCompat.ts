/**
 * easytierCompat.ts
 * EasyTier 配置与房间的 Python 原版双向兼容（DATA-03 / LAN-04 / LAN-06）
 * - ESR/easytier_config.json（Python 字段名）与根目录 easytier-config.json（Electron 字段名）双向转换
 * - ESR/rooms_config/*.json（Python 房间文件）与根目录 easytier-rooms.json 合并读取、双向镜像
 * - ESR:// 房间码的完整字段解析（n/s/i/d/e/6/l/m/k/q/u/z/w/a/c）与生成
 */
import * as fs from 'fs-extra'
import * as path from 'path'
import { replaceFiles, withDataLock } from './fileTransaction'
import {
  getEasyTierConfigPath,
  getPythonEasyTierConfigPath,
  getEasyTierRoomsPath,
  getRoomsConfigDir,
  getEsrDir,
} from './paths'

export interface EasyTierConfig {
  networkName: string
  machineId: string
  networkSecret: string
  useDhcp: boolean
  peerIp: string
  encryption: boolean
  ipv6: boolean
  latencyFirst: boolean
  multiThread: boolean
  winipBroadcast: boolean
  autoMetric: boolean
  kcpProxy: boolean
  quicProxy: boolean
  smoltcp: boolean
  compression: boolean
  tcpListen: boolean
  publicServers: string[]
  customPeers?: string[]
}

export interface EasyTierRoomEntry {
  name?: string
  networkName?: string
  networkSecret?: string
  [key: string]: unknown
}

/** Electron 侧公共服务器表（id -> uri） */
export const EASYTIER_PUBLIC_SERVERS: Record<string, string> = {
  gz1: 'tcp://gz.minebg.top:11010',
  sz1: 'tcp://119.23.65.180:11010',
  sz2: 'tcp://39.108.52.138:11010',
  sh1: 'tcp://sh.993555.xyz:11010',
  hk1: 'tcp://et-hk.clickor.click:11010',
  sy1: 'tcp://mc.yqst.top:11010',
  sh2: 'tcp://ramon2009.dpdns.org:11010',
  hk2: 'tcp://96.9.229.212:11010',
  us1: 'tcp://38.147.105.194:11010',
}

/** Python 原版公益服务器表（城市名 -> uri），用于房间码 c 字段解析 */
const PYTHON_CHARITY_SERVERS: Array<{ name: string; uri: string }> = [
  { name: '广州', uri: 'tcp://gz.minebg.top:11010' },
  { name: '深圳', uri: 'tcp://119.23.65.180:11010' },
  { name: '合肥', uri: 'tcp://ah.nkbpal.cn:11010' },
  { name: '深圳', uri: 'tcp://39.108.52.138:11010' },
  { name: '武汉', uri: 'tcp://8.148.29.206:11010' },
  { name: '宿迁', uri: 'tcp://turn.js.629957.xyz:11012' },
  { name: '上海', uri: 'tcp://sh.993555.xyz:11010' },
  { name: '香港', uri: 'tcp://et-hk.clickor.click:11010' },
]

const DEFAULT_PEER = 'tcp://public.easytier.top:11010'

function uriToServerId(uri: string): string | null {
  for (const [id, value] of Object.entries(EASYTIER_PUBLIC_SERVERS)) {
    if (value === uri) return id
  }
  return null
}

/**
 * 将 peers 列表拆分为公共服务器 ID 与自定义节点 URI
 */
export function splitPeers(peers: string[] | undefined): { publicServers: string[]; customPeers: string[] } {
  const publicServers: string[] = []
  const customPeers: string[] = []
  for (const peer of peers || []) {
    if (!peer || peer === DEFAULT_PEER) continue
    const id = uriToServerId(peer)
    if (id) publicServers.push(id)
    else customPeers.push(peer)
  }
  return { publicServers, customPeers }
}

function toBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function toString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * Python 配置（snake_case）转 Electron 配置（camelCase）
 */
export function pythonConfigToElectron(raw: Record<string, unknown>): Partial<EasyTierConfig> {
  const networkOptimization = (raw.network_optimization || {}) as Record<string, unknown>
  const { publicServers, customPeers } = splitPeers(Array.isArray(raw.peers) ? (raw.peers as string[]) : undefined)

  let encryption = true
  if (typeof raw.enable_encryption === 'boolean') encryption = raw.enable_encryption
  else if (typeof raw.disable_encryption === 'boolean') encryption = !raw.disable_encryption
  else if (typeof raw.encryption === 'boolean') encryption = raw.encryption

  let ipv6 = true
  if (typeof raw.disable_ipv6 === 'boolean') ipv6 = !raw.disable_ipv6
  else if (typeof raw.ipv6 === 'boolean') ipv6 = raw.ipv6

  return {
    networkName: toString(raw.network_name, toString(raw.networkName)),
    machineId: toString(raw.hostname, toString(raw.machineId)),
    networkSecret: toString(raw.network_secret, toString(raw.networkSecret)),
    useDhcp: toBool(raw.dhcp, toBool(raw.useDhcp, true)),
    peerIp: toString(raw.ipv4, toString(raw.peerIp)),
    encryption,
    ipv6,
    latencyFirst: toBool(raw.latency_first, toBool(raw.latencyFirst, true)),
    multiThread: toBool(raw.multi_thread, toBool(raw.multiThread, true)),
    winipBroadcast: toBool(networkOptimization.winip_broadcast, toBool(raw.winipBroadcast, true)),
    autoMetric: toBool(networkOptimization.auto_metric, toBool(raw.autoMetric, true)),
    kcpProxy: toBool(raw.enable_kcp_proxy, toBool(raw.kcpProxy, true)),
    quicProxy: toBool(raw.enable_quic_proxy, toBool(raw.quicProxy, true)),
    smoltcp: toBool(raw.use_smoltcp, toBool(raw.smoltcp, false)),
    compression: toBool(raw.enable_compression, toBool(raw.compression, false)),
    tcpListen: toBool(raw.tcp_listen, toBool(raw.tcpListen, false)),
    publicServers,
    customPeers,
  }
}

/**
 * Electron 配置（camelCase）转 Python 配置（snake_case）
 */
export function electronConfigToPython(config: EasyTierConfig): Record<string, unknown> {
  const peers: string[] = [DEFAULT_PEER]
  for (const id of config.publicServers || []) {
    const uri = EASYTIER_PUBLIC_SERVERS[id]
    if (uri && !peers.includes(uri)) peers.push(uri)
  }
  for (const uri of config.customPeers || []) {
    if (uri && !peers.includes(uri)) peers.push(uri)
  }

  const result: Record<string, unknown> = {
    network_name: config.networkName,
    hostname: config.machineId,
    network_secret: config.networkSecret,
    dhcp: config.useDhcp,
    peers,
    enable_encryption: config.encryption,
    disable_encryption: !config.encryption,
    disable_ipv6: !config.ipv6,
    latency_first: config.latencyFirst,
    multi_thread: config.multiThread,
    enable_kcp_proxy: config.kcpProxy,
    enable_quic_proxy: config.quicProxy,
    use_smoltcp: config.smoltcp,
    enable_compression: config.compression,
    tcp_listen: config.tcpListen,
    network_optimization: {
      winip_broadcast: config.winipBroadcast,
      auto_metric: config.autoMetric,
    },
  }
  if (!config.useDhcp && config.peerIp) {
    result.ipv4 = config.peerIp
  }
  return result
}

function isEasyTierConfig(value: unknown): value is EasyTierConfig {
  if (!value || typeof value !== 'object') return false
  const config = value as Record<string, unknown>
  const stringKeys = ['networkName', 'machineId', 'networkSecret', 'peerIp']
  const booleanKeys = ['useDhcp', 'encryption', 'ipv6', 'latencyFirst', 'multiThread', 'winipBroadcast', 'autoMetric', 'kcpProxy', 'quicProxy', 'smoltcp', 'compression', 'tcpListen']
  if (!stringKeys.every((key) => typeof config[key] === 'string')) return false
  if (!booleanKeys.every((key) => typeof config[key] === 'boolean')) return false
  if (!Array.isArray(config.publicServers) || !config.publicServers.every((item) => typeof item === 'string')) return false
  if (config.customPeers !== undefined && (!Array.isArray(config.customPeers) || !config.customPeers.every((item) => typeof item === 'string'))) return false
  return true
}

export function validateEasyTierConfig(value: unknown): value is EasyTierConfig {
  return isEasyTierConfig(value)
}

/**
 * 读取配置：优先新版根目录，其次 Python 旧路径（读后写回新版，保留旧文件）
 */
export async function loadEasyTierConfigCompat(): Promise<Partial<EasyTierConfig>> {
  const newPath = getEasyTierConfigPath()
  try {
    if (await fs.pathExists(newPath)) {
      const data = await fs.readJson(newPath) as Record<string, unknown>
      return data as Partial<EasyTierConfig>
    }
  } catch {}

  const pythonPath = getPythonEasyTierConfigPath()
  try {
    if (await fs.pathExists(pythonPath)) {
      const raw = await fs.readJson(pythonPath) as Record<string, unknown>
      const converted = pythonConfigToElectron(raw)
      // 迁移写回新版，旧文件保持不变
      await fs.ensureDir(path.dirname(newPath))
      await fs.writeJson(newPath, converted, { spaces: 2 })
      return converted
    }
  } catch {}

  return {}
}

/**
 * 保存配置：新版根目录为规范位置，同时镜像 Python 旧路径
 */
export async function saveEasyTierConfigCompat(config: unknown): Promise<{ success: boolean; error?: string }> {
  if (!isEasyTierConfig(config)) return { success: false, error: 'EasyTier 配置格式不合法' }
  try {
    await withDataLock(() => replaceFiles([
      { file: getEasyTierConfigPath(), data: JSON.stringify(config, null, 2) },
      { file: getPythonEasyTierConfigPath(), data: JSON.stringify(electronConfigToPython(config), null, 2) },
    ]))
    return { success: true }
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 完整解析 ESR:// 房间码（Python share_room_from_list / _convert_share_config 格式）
 */
export function parseEasyTierRoomCode(roomCode: string, playerName: string): EasyTierConfig {
  if (!roomCode.startsWith('ESR://')) throw new Error('房间码必须以 ESR:// 开头')
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(Buffer.from(roomCode.slice(6), 'base64').toString('utf-8')) as Record<string, unknown>
  } catch {
    throw new Error('房间码格式错误，无法解析')
  }
  const networkName = toString(raw.n ?? raw.network_name)
  const networkSecret = toString(raw.s ?? raw.network_secret)
  if (!networkName || !networkSecret) throw new Error('房间码缺少网络名或密钥')
  validateRoomName(networkName)

  // IP：i 为具体 IPv4；d=false 表示非 DHCP 但无 IP
  let useDhcp = true
  let peerIp = ''
  if (typeof raw.i === 'string' && raw.i) {
    useDhcp = false
    peerIp = raw.i
  } else if (raw.d === false) {
    useDhcp = false
  }

  const { publicServers, customPeers } = resolveCharityCityNames(
    Array.isArray(raw.c) ? (raw.c as string[]) : (typeof raw.c === 'string' ? [raw.c] : []),
  )

  return {
    networkName,
    machineId: playerName,
    networkSecret,
    useDhcp,
    peerIp,
    encryption: toBool(raw.e, false),          // Python 默认禁用加密
    ipv6: toBool(raw['6'], true),              // Python 默认启用 IPv6
    latencyFirst: toBool(raw.l, true),
    multiThread: toBool(raw.m, true),
    kcpProxy: toBool(raw.k, true),
    quicProxy: toBool(raw.q, true),
    smoltcp: toBool(raw.u, false),
    compression: toBool(raw.z, true),          // Python 默认启用压缩
    winipBroadcast: toBool(raw.w, true),
    autoMetric: toBool(raw.a, true),
    tcpListen: false,
    publicServers,
    customPeers,
  }
}

function isValidIpv4(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** 根据 Python 城市名解析公共服务器与自定义节点 */
function resolveCharityCityNames(cityNames: string[]): { publicServers: string[]; customPeers: string[] } {
  const publicServers: string[] = []
  const customPeers: string[] = []
  const usedUris = new Set<string>()
  for (const cityName of cityNames) {
    const entry = PYTHON_CHARITY_SERVERS.find((server) => server.name === cityName)
    if (!entry) continue
    if (usedUris.has(entry.uri)) continue
    usedUris.add(entry.uri)
    const id = uriToServerId(entry.uri)
    if (id) publicServers.push(id)
    else customPeers.push(entry.uri)
  }
  return { publicServers, customPeers }
}

/**
 * 生成 ESR:// 分享房间码（Python share_room_from_list 紧凑格式）
 */
export function buildShareRoomCode(config: EasyTierConfig): string {
  const share: Record<string, unknown> = {
    n: config.networkName,
    s: config.networkSecret,
  }
  if (!config.useDhcp) {
    if (config.peerIp && isValidIpv4(config.peerIp)) share.i = config.peerIp
    else share.d = false
  }
  if (config.encryption) share.e = true
  if (!config.ipv6) share['6'] = false
  if (!config.latencyFirst) share.l = false
  if (!config.multiThread) share.m = false
  if (!config.kcpProxy) share.k = false
  if (!config.quicProxy) share.q = false
  if (config.smoltcp) share.u = true
  if (!config.compression) share.z = false
  if (!config.winipBroadcast) share.w = false
  if (!config.autoMetric) share.a = false

  const cityNames: string[] = []
  const uris = [
    ...(config.publicServers || []).map((id) => EASYTIER_PUBLIC_SERVERS[id]).filter(Boolean),
    ...(config.customPeers || []),
  ]
  for (const uri of uris) {
    const entry = PYTHON_CHARITY_SERVERS.find((server) => server.uri === uri)
    if (entry && !cityNames.includes(entry.name)) cityNames.push(entry.name)
  }
  if (cityNames.length) share.c = cityNames

  const json = JSON.stringify(share)
  return `ESR://${Buffer.from(json, 'utf-8').toString('base64')}`
}

// ─── 房间列表双路径兼容 ─────────────────────────────

function validateRoomName(name: string): void {
  // The Python mirror uses a Windows filename. Reject unsafe names; never sanitize
  // them into another room's identity or let alternate separators/ADS pass.
  if (typeof name !== 'string' || !name.trim() || name.length > 250 ||
      /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) ||
      /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
    throw new Error('房间名称不能用作安全的文件名')
  }
}

/** Preflight before *any* join persistence, and again at the file mutation boundary. */
export async function assertRoomStorageSafe(networkName: string): Promise<string> {
  validateRoomName(networkName)
  const roomsDir = path.resolve(getRoomsConfigDir())
  const target = path.resolve(roomsDir, `${networkName}.json`)
  if (path.dirname(target) !== roomsDir) throw new Error('房间文件超出房间目录')
  for (const directory of [getEsrDir(), roomsDir]) {
    try {
      const stat = await fs.lstat(directory)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('房间目录不能是链接或普通文件')
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  for (const file of [getEasyTierRoomsPath(), target]) {
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('房间文件不能是链接或目录')
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return target
}

/** Python 房间文件转列表条目 */
export function legacyRoomToEntry(raw: Record<string, unknown>): EasyTierRoomEntry {
  const networkName = toString(raw.network_name)
  return {
    name: networkName,
    networkName,
    networkSecret: toString(raw.network_secret),
  }
}

/**
 * 读取房间列表：新版根目录列表 + Python ESR/rooms_config 旧文件（按 networkName 去重）
 */
export async function listRoomsCompat(): Promise<EasyTierRoomEntry[]> {
  const rooms: EasyTierRoomEntry[] = []
  const seen = new Set<string>()

  const push = (entry: EasyTierRoomEntry) => {
    const key = toString(entry.networkName, toString(entry.name))
    if (!key || seen.has(key)) return
    seen.add(key)
    rooms.push(entry)
  }

  const newPath = getEasyTierRoomsPath()
  try {
    if (await fs.pathExists(newPath)) {
      const data = await fs.readJson(newPath)
      if (Array.isArray(data)) for (const room of data) push(room as EasyTierRoomEntry)
    }
  } catch {}

  const roomsDir = getRoomsConfigDir()
  try {
    if (await fs.pathExists(roomsDir)) {
      const files = await fs.readdir(roomsDir)
      for (const file of files) {
        if (!file.toLowerCase().endsWith('.json')) continue
        try {
          const raw = await fs.readJson(path.join(roomsDir, file)) as Record<string, unknown>
          push(legacyRoomToEntry(raw))
        } catch {}
      }
    }
  } catch {}

  return rooms
}

/**
 * 保存/加入房间：新版列表置顶 + 镜像 Python 单个房间文件
 */
export async function saveRoomCompat(room: EasyTierRoomEntry): Promise<{ success: boolean; error?: string }> {
  const networkName = toString(room.networkName, toString(room.name))
  if (!networkName) return { success: false, error: '房间名称不能为空' }
  try {
    return await withDataLock(async () => {
      const legacyFile = await assertRoomStorageSafe(networkName)
      const newPath = getEasyTierRoomsPath()
      let rooms: EasyTierRoomEntry[] = []
      try {
        if (await fs.pathExists(newPath)) {
          const data = await fs.readJson(newPath)
          if (Array.isArray(data)) rooms = data as EasyTierRoomEntry[]
        }
      } catch {}
      rooms = rooms.filter((item) => toString(item.networkName, toString(item.name)) !== networkName)
      rooms.unshift({
        name: networkName,
        networkName,
        networkSecret: room.networkSecret,
        joinedBy: room.joinedBy,
    })
    // 镜像 Python 房间文件
    const legacy: Record<string, unknown> = {
      network_name: networkName,
      network_secret: toString(room.networkSecret),
      dhcp: true,
      peers: [DEFAULT_PEER],
      enable_encryption: true,
      disable_encryption: false,
      disable_ipv6: false,
      latency_first: true,
      multi_thread: true,
      enable_kcp_proxy: true,
      enable_quic_proxy: true,
      use_smoltcp: false,
      enable_compression: false,
      network_optimization: { winip_broadcast: true, auto_metric: true },
    }
    await replaceFiles([
      { file: newPath, data: JSON.stringify(rooms, null, 2) },
      { file: legacyFile, data: JSON.stringify(legacy, null, 2) },
    ])
    return { success: true }
    })
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 删除房间：新版列表与 Python 旧房间文件同步删除（不删除其他数据）
 */
export async function deleteRoomCompat(networkName: string): Promise<{ success: boolean; error?: string }> {
  if (!networkName) return { success: false, error: '房间名称不能为空' }
  try {
    return await withDataLock(async () => {
      const legacyFile = await assertRoomStorageSafe(networkName)
      const newPath = getEasyTierRoomsPath()
      let rooms: EasyTierRoomEntry[] = []
      try {
        if (await fs.pathExists(newPath)) {
          const data = await fs.readJson(newPath)
          if (Array.isArray(data)) rooms = data as EasyTierRoomEntry[]
        }
      } catch {}
      rooms = rooms.filter((item) => toString(item.networkName, toString(item.name)) !== networkName)
      await replaceFiles([
        { file: newPath, data: JSON.stringify(rooms, null, 2) },
        { file: legacyFile, data: null },
      ])
      return { success: true }
    })
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) }
  }
}
