import * as fs from 'fs-extra'
import * as path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getEsrDir } from './paths'

const execFileAsync = promisify(execFile)

export interface EasyTierTomlConfig {
  networkName: string
  networkSecret: string
  hostname: string
  dhcp: boolean
  ipv4?: string
  peers: string[]
  listeners: string[]
  flags: {
    enableKcpProxy: boolean
    enableQuicProxy: boolean
    latencyFirst: boolean
    multiThread: boolean
    enableEncryption: boolean
    enableIpv6: boolean
    useSmoltcp: boolean
    enableCompression: boolean
  }
}

function quoteToml(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function generateEasyTierToml(config: EasyTierTomlConfig): string {
  const lines: string[] = [
    `hostname = ${quoteToml(config.hostname)}`,
    `instance_name = ${quoteToml(config.networkName)}`,
    `dhcp = ${config.dhcp}`,
    `listeners = [${config.listeners.map(quoteToml).join(', ')}]`,
    `rpc_portal = ${quoteToml('127.0.0.1:15888')}`,
  ]
  if (!config.dhcp && config.ipv4) lines.push(`ipv4 = ${quoteToml(config.ipv4)}`)
  lines.push('', '[network_identity]', `network_name = ${quoteToml(config.networkName)}`, `network_secret = ${quoteToml(config.networkSecret)}`, '')
  for (const peer of config.peers) lines.push('[[peer]]', `uri = ${quoteToml(peer)}`, '')
  lines.push('[flags]')
  lines.push(`enable_kcp_proxy = ${config.flags.enableKcpProxy}`)
  lines.push(`enable_quic_proxy = ${config.flags.enableQuicProxy}`)
  lines.push(`latency_first = ${config.flags.latencyFirst}`)
  lines.push(`multi_thread = ${config.flags.multiThread}`)
  lines.push(`enable_encryption = ${config.flags.enableEncryption}`)
  lines.push(`enable_ipv6 = ${config.flags.enableIpv6}`)
  lines.push(`use_smoltcp = ${config.flags.useSmoltcp}`)
  if (config.flags.enableCompression) lines.push('data_compress_algo = 2')
  return `${lines.join('\n')}\n`
}

export async function saveEasyTierToml(config: EasyTierTomlConfig): Promise<string> {
  const filePath = path.join(getEsrDir(), 'easytier.toml')
  await fs.ensureDir(path.dirname(filePath))
  await fs.writeFile(filePath, generateEasyTierToml(config), 'utf-8')
  return filePath
}

export interface EasyTierPeerInfo {
  hostname: string
  ip: string
  latency: number
}

export async function queryEasyTierPeers(): Promise<EasyTierPeerInfo[]> {
  const cliPath = path.join(getEsrDir(), 'easytier-cli.exe')
  if (!(await fs.pathExists(cliPath))) throw new Error('未找到 easytier-cli.exe')
  const attempts = [
    ['-o', 'json', 'peer', 'list'],
    ['peer', 'list', '-o', 'json'],
    ['get-peers', '-o', 'json'],
  ]
  let lastError = ''
  for (const args of attempts) {
    try {
      const { stdout } = await execFileAsync(cliPath, args, { timeout: 5000, windowsHide: true })
      const data = JSON.parse(stdout || '[]')
      const rawPeers = Array.isArray(data) ? data : (Array.isArray(data.peers) ? data.peers : [])
      return rawPeers.map((peer: Record<string, unknown>) => ({
        hostname: String(peer.hostname || peer.name || peer.node_name || '-'),
        ip: String(peer.ipv4 || peer.ip || peer.virtual_ip || '-'),
        latency: Number(peer.latency_ms || peer.latency || peer.cost || 0),
      }))
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
    }
  }
  throw new Error(lastError || '查询 EasyTier 节点失败')
}
