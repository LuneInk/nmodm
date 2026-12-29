import { safeStorage, shell } from 'electron'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { getUserDataPath } from './paths'
import { getHttpsJson } from './boundedHttps'
import { nexusHeaders } from './nexusMods'
import { writeFileAtomically } from './configFiles'
import { currentJob } from './managerJobs'

interface NexusUser {
  name: string
  premium: boolean
  remembered: boolean
}
const location = () => path.join(getUserDataPath(), 'nexus.account')
let active: { root: string; user: NexusUser; key: string } | null = null
async function forget() {
  active = null
  try {
    await fs.unlink(location())
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e
  }
}
export async function nexusSession() {
  if (active?.root === location()) return active.user
  active = null
  try {
    const stat = await fs.lstat(location())
    if (!stat.isFile() || stat.size > 16384 || !safeStorage.isEncryptionAvailable())
      throw Error('Account storage unavailable')
    const { key, user } = JSON.parse(safeStorage.decryptString(await fs.readFile(location())))
    nexusHeaders(key)
    if (typeof user.name !== 'string' || typeof user.premium !== 'boolean') throw Error('Invalid local account')
    active = { root: location(), key, user: { name: user.name, premium: user.premium, remembered: true } }
    return active.user
  } catch (error: any) {
    if (error.code === 'ENOENT') return null
    throw Error(
      'Cannot read the saved Nexus account. Sign out and reconnect / 无法读取已保存的 Nexus 账户，请退出后重新连接'
    )
  }
}
export async function nexusAuth(oneTime?: unknown) {
  if (typeof oneTime === 'string' && oneTime) return oneTime
  if (!(await nexusSession()) || !active) throw Error('Connect Nexus Mods first / 请先连接 Nexus Mods')
  return active.key
}
export async function nexusConnect(key: unknown, remember: unknown) {
  if (typeof key !== 'string' || typeof remember !== 'boolean') throw Error('Invalid sign-in')
  const data = await getHttpsJson('https://api.nexusmods.com/v1/users/validate.json', 15000, nexusHeaders(key))
  if (typeof data?.name !== 'string' || !data.name) throw Error('Nexus account unavailable')
  const user: NexusUser = { name: data.name.slice(0, 100), premium: data.is_premium === true, remembered: remember }
  if (remember) {
    if (!safeStorage.isEncryptionAvailable())
      throw Error('Secure storage unavailable. Use session only / 无法加密保存，请使用仅本次登录')
    const bytes = safeStorage.encryptString(JSON.stringify({ key, user }))
    await writeFileAtomically(location(), bytes)
  } else await forget()
  active = { root: location(), key, user }
  return user
}
export async function nexusLogout() {
  await forget()
  return true
}

/** Only the project's own registered application slug may be used. Never substitute another client. */
export const nexusSlug = () => {
  const slug = process.env.NMODM_NEXUS_APPLICATION
  return slug && /^[a-z0-9][a-z0-9_-]{1,63}$/i.test(slug) ? slug : null
}
export async function nexusSignIn(remember: unknown) {
  const slug = nexusSlug()
  if (!slug)
    throw Error('No registered Nexus SSO application. Use an API key / 未配置 Nexus 应用标识，请使用 API 密钥')
  const id = randomUUID()
  const signal = currentJob()?.controller.signal
  signal?.throwIfAborted()
  const key = await new Promise<string>((resolve, reject) => {
    const socket = new WebSocket('wss://sso.nexusmods.com', {
      handshakeTimeout: 15000,
      maxPayload: 16384,
      followRedirects: false,
      perMessageDeflate: false,
    })
    let sent = false,
      finished = false
    const done = (key?: string) => {
      if (finished) return
      finished = true
      signal?.removeEventListener('abort', abort)
      clearTimeout(timer)
      socket.terminate()
      if (key) resolve(key)
      else reject(Error('Nexus sign-in ended / Nexus 授权已结束'))
    }
    const timer = setTimeout(() => done(), 180000)
    const abort = () => done()
    socket.on('error', abort)
    socket.on('close', abort)
    signal?.addEventListener('abort', abort, { once: true })
    socket.on('open', () => socket.send(JSON.stringify({ id, token: null, protocol: 2 })))
    socket.on('message', (raw) => {
      if (finished) return
      try {
        const payload = JSON.parse(raw.toString())
        if (!payload.success) return done()
        if (!sent && typeof payload.data?.connection_token === 'string') {
          sent = true
          void shell
            .openExternal('https://www.nexusmods.com/sso?id=' + id + '&application=' + encodeURIComponent(slug))
            .catch(abort)
        } else if (sent && typeof payload.data?.api_key === 'string') done(payload.data.api_key)
      } catch {
        done()
      }
    })
  })
  signal?.throwIfAborted()
  return nexusConnect(key, remember)
}
