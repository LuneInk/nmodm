import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'

const state = vi.hoisted(() => ({
  root: '',
  handlers: new Map<string, (...args: any[]) => any>(),
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => state.root,
    getPath: (name: string) => path.join(state.root, name === 'appData' ? 'AppData' : 'Nmodm.exe'),
    relaunch: () => {},
    exit: () => {},
  },
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => state.handlers.set(name, fn),
    on: () => {},
  },
  dialog: {},
  shell: {},
}))

vi.mock('child_process', async () => {
  const { promisify } = await import('util')
  const blocked = () => { throw new Error('External process blocked in test') }
  return {
    exec: Object.assign(blocked, { [promisify.custom]: async () => blocked() }),
    execFile: Object.assign(blocked, { [promisify.custom]: async () => blocked() }),
    spawn: blocked,
  }
})

import {
  validateEslStructure,
  parseEslIni,
  updateEslIniConfig,
  isValidSteamId,
  getNightreignSaveDir,
} from '../src/main/utils/eslManager'
import {
  pythonConfigToElectron,
  electronConfigToPython,
  loadEasyTierConfigCompat,
  saveEasyTierConfigCompat,
  parseEasyTierRoomCode,
  buildShareRoomCode,
  listRoomsCompat,
  saveRoomCompat,
  deleteRoomCompat,
  type EasyTierConfig,
} from '../src/main/utils/easytierCompat'
import { collectNetworkOriginals } from '../src/main/utils/networkOptimizer'
import {
  getEslDir,
  getModsDir,
  getPythonEasyTierConfigPath,
  getEasyTierConfigPath,
  getRoomsConfigDir,
  getEasyTierRoomsPath,
} from '../src/main/utils/paths'

const DEFAULT_CONFIG: EasyTierConfig = {
  networkName: 'room-a',
  machineId: 'player1',
  networkSecret: 'secret-1',
  useDhcp: true,
  peerIp: '',
  encryption: true,
  ipv6: true,
  latencyFirst: true,
  multiThread: true,
  winipBroadcast: true,
  autoMetric: true,
  kcpProxy: true,
  quicProxy: true,
  smoltcp: false,
  compression: false,
  tcpListen: false,
  publicServers: [],
  customPeers: [],
}

describe('第四阶段：局域网与虚拟组网对齐', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = path.join(tmpdir(), `nmodm-lan-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    await fs.ensureDir(tempRoot)
    state.root = tempRoot
    state.handlers.clear()
  })

  afterEach(async () => {
    await fs.remove(tempRoot)
  })

  describe('房间文件安全边界', () => {
    it.each(['../outside', '..\\outside', 'a/b', 'a\\b', '/root', 'C:\\root', 'C:relative', 'room:stream', 'NUL', 'con.txt', 'LPT1', 'room.', 'room ', '\u0000bad'])('分享码拒绝危险名称 %j', (name) => {
      for (const payload of [{ n: name, s: 'secret' }, { network_name: name, network_secret: 'secret' }]) {
        const code = 'ESR://' + Buffer.from(JSON.stringify(payload)).toString('base64')
        expect(() => parseEasyTierRoomCode(code, 'Player')).toThrow()
      }
    })

    it.each(['../outside', '..\\outside'])('保存和删除 %j 均不改变目录外 JSON 或现有列表', async (name) => {
      await fs.ensureDir(getRoomsConfigDir())
      const outside = path.join(path.dirname(getRoomsConfigDir()), 'outside.json')
      await fs.writeJson(outside, { keep: true })
      await fs.writeJson(getEasyTierRoomsPath(), [{ networkName: '保留房间' }])
      const before = await fs.readFile(getEasyTierRoomsPath(), 'utf8')
      expect((await saveRoomCompat({ name, networkSecret: 'evil' })).success).toBe(false)
      expect((await deleteRoomCompat(name)).success).toBe(false)
      expect(await fs.readJson(outside)).toEqual({ keep: true })
      expect(await fs.readFile(getEasyTierRoomsPath(), 'utf8')).toBe(before)
    })

    it('拒绝链接房间目录，保留目标文件和列表', async () => {
      const outside = path.join(tempRoot, 'outside')
      await fs.ensureDir(outside)
      await fs.ensureDir(path.dirname(getRoomsConfigDir()))
      await fs.writeJson(path.join(outside, 'safe.json'), { keep: true })
      await fs.writeJson(getEasyTierRoomsPath(), [])
      await fs.symlink(outside, getRoomsConfigDir(), 'junction')
      try {
        expect((await saveRoomCompat({ networkName: 'safe' })).success).toBe(false)
        expect((await deleteRoomCompat('safe')).success).toBe(false)
        expect(await fs.readJson(path.join(outside, 'safe.json'))).toEqual({ keep: true })
        expect(await fs.readJson(getEasyTierRoomsPath())).toEqual([])
      } finally { await fs.unlink(getRoomsConfigDir()) }
    })

    it('房间目标是目录时不会递归删除，也不会先写列表', async () => {
      const target = path.join(getRoomsConfigDir(), 'room.json')
      await fs.outputFile(path.join(target, 'keep.txt'), 'keep')
      await fs.writeJson(getEasyTierRoomsPath(), [{ networkName: 'room' }])
      expect((await saveRoomCompat({ networkName: 'room' })).success).toBe(false)
      expect((await deleteRoomCompat('room')).success).toBe(false)
      expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('keep')
      expect(await fs.readJson(getEasyTierRoomsPath())).toEqual([{ networkName: 'room' }])
    })

    it('中文、空格与标点的正常房间仍能保存和删除', async () => {
      const name = '朋友 房间-1_测试（合作）'
      expect((await saveRoomCompat({ networkName: name, networkSecret: 'secret' })).success).toBe(true)
      expect(await fs.readJson(path.join(getRoomsConfigDir(), name + '.json'))).toMatchObject({ network_name: name })
      expect((await deleteRoomCompat(name)).success).toBe(true)
      expect(await fs.pathExists(path.join(getRoomsConfigDir(), name + '.json'))).toBe(false)
    })

    it('旧版合法长房间名可更新和删除，新房间也可创建', async () => {
      const name = 'r'.repeat(250)
      const roomFile = path.join(getRoomsConfigDir(), name + '.json')
      await fs.outputJson(roomFile, { network_name: name, network_secret: 'old' })
      expect((await saveRoomCompat({ networkName: name, networkSecret: 'updated' })).success).toBe(true)
      expect(await fs.readJson(roomFile)).toMatchObject({ network_secret: 'updated' })
      expect((await deleteRoomCompat(name)).success).toBe(true)
      expect(await fs.pathExists(roomFile)).toBe(false)
      expect((await saveRoomCompat({ networkName: name, networkSecret: 'new' })).success).toBe(true)
      expect(await fs.readJson(roomFile)).toMatchObject({ network_secret: 'new' })
    })
  })

  describe('LAN-01: ESL 结构校验', () => {
    it('要求文件存在、非空、PE 头为 MZ，且 steam_settings 是目录', async () => {
      const eslDir = getEslDir()
      await fs.ensureDir(eslDir)

      // 缺失时全部报告
      const empty = validateEslStructure(eslDir)
      expect(empty.valid).toBe(false)
      expect(empty.missing).toContain('steamclient_loader.exe')

      // 写入伪文件（错误 PE 头）
      await fs.writeFile(path.join(eslDir, 'steamclient_loader.exe'), 'not a pe file')
      await fs.writeFile(path.join(eslDir, 'steamclient64.dll'), 'MZ')
      await fs.writeFile(path.join(eslDir, 'unsteam64.dll'), 'MZ')
      await fs.writeFile(path.join(eslDir, 'steam_api64.dll'), 'MZ')
      await fs.ensureDir(path.join(eslDir, 'steam_settings'))

      const badPe = validateEslStructure(eslDir)
      expect(badPe.valid).toBe(false)
      expect(badPe.issues.some((issue) => issue.item === 'steamclient_loader.exe' && issue.issue.includes('PE'))).toBe(true)

      // 修正 PE 头后有效
      await fs.writeFile(path.join(eslDir, 'steamclient_loader.exe'), 'MZ' + 'x'.repeat(100))
      const good = validateEslStructure(eslDir)
      expect(good.valid).toBe(true)
    })
  })

  describe('LAN-02: ESL INI 配置读写', () => {
    it('解析 [user::general] 段全部键，写回时保留注释与未知字段', async () => {
      const content = [
        '[user::general]',
        '//下面注释应保留',
        'account_name=旧名字',
        'account_steamid=76561197960287930',
        'language=schinese',
        'ip_country=CN',
        'custom_flag=abc',
        '',
        '[other::section]',
        'keep=me',
      ].join('\n')
      const parsed = parseEslIni(content)
      expect(parsed.account_name).toBe('旧名字')
      expect(parsed.language).toBe('schinese')
      expect(parsed.custom_flag).toBe('abc')
      expect(parsed.keep).toBeUndefined()

      const iniPath = path.join(getEslDir(), 'steam_settings', 'configs.user.ini')
      await fs.ensureDir(path.dirname(iniPath))
      await fs.writeFile(iniPath, content, 'utf-8')

      const result = await updateEslIniConfig(iniPath, '76561198368389836', '新玩家')
      expect(result.success).toBe(true)

      const written = await fs.readFile(iniPath, 'utf-8')
      expect(written).toContain('account_name=新玩家')
      expect(written).toContain('account_steamid=76561198368389836')
      expect(written).toContain('//下面注释应保留')
      expect(written).toContain('language=schinese')
      expect(written).toContain('custom_flag=abc')
      expect(written).toContain('[other::section]')
      expect(written).toContain('keep=me')
    })

    it('拒绝非法 Steam ID 与空玩家名，缺失文件时创建 Python 默认配置', async () => {
      const iniPath = path.join(getEslDir(), 'steam_settings', 'configs.user.ini')
      const bad1 = await updateEslIniConfig(iniPath, '123', 'name')
      expect(bad1.success).toBe(false)
      expect(bad1.error).toContain('Steam ID')

      const bad2 = await updateEslIniConfig(iniPath, '76561198368389836', '  ')
      expect(bad2.success).toBe(false)
      expect(bad2.error).toContain('玩家名称')

      expect(isValidSteamId('76561198368389836')).toBe(true)
      expect(isValidSteamId('7656119836838983')).toBe(false)

      const ok = await updateEslIniConfig(iniPath, '76561198368389836', '联机玩家')
      expect(ok.success).toBe(true)
      const created = await fs.readFile(iniPath, 'utf-8')
      expect(created).toContain('[user::general]')
      expect(created).toContain('account_name=联机玩家')
      expect(created).toContain('language=schinese')
      expect(created).toContain('ip_country=CN')
    })

    it('Nightreign 存档目录基于 AppData 解析', () => {
      expect(getNightreignSaveDir('C:\\Users\\abc\\AppData\\Roaming')).toBe(
        path.join('C:\\Users\\abc\\AppData\\Roaming', 'Nightreign'),
      )
    })
  })

  describe('LAN-04 (DATA-03): EasyTier 配置双路径兼容', () => {
    it('Python snake_case 配置转换为 Electron 配置，字段完整', () => {
      const converted = pythonConfigToElectron({
        network_name: 'py-room',
        hostname: 'py-player',
        network_secret: 'py-secret',
        dhcp: false,
        ipv4: '10.126.126.1',
        enable_encryption: false,
        disable_ipv6: true,
        latency_first: false,
        multi_thread: true,
        enable_kcp_proxy: true,
        enable_quic_proxy: false,
        use_smoltcp: true,
        enable_compression: true,
        tcp_listen: true,
        peers: ['tcp://public.easytier.top:11010', 'tcp://gz.minebg.top:11010'],
        network_optimization: { winip_broadcast: false, auto_metric: true },
      })

      expect(converted.networkName).toBe('py-room')
      expect(converted.machineId).toBe('py-player')
      expect(converted.networkSecret).toBe('py-secret')
      expect(converted.useDhcp).toBe(false)
      expect(converted.peerIp).toBe('10.126.126.1')
      expect(converted.encryption).toBe(false)
      expect(converted.ipv6).toBe(false)
      expect(converted.latencyFirst).toBe(false)
      expect(converted.quicProxy).toBe(false)
      expect(converted.smoltcp).toBe(true)
      expect(converted.compression).toBe(true)
      expect(converted.tcpListen).toBe(true)
      expect(converted.publicServers).toContain('gz1')
      expect(converted.winipBroadcast).toBe(false)
      expect(converted.autoMetric).toBe(true)
    })

    it('保存时同时写新版与 Python 旧路径，从旧路径可迁移回读', async () => {
      const saved = await saveEasyTierConfigCompat({ ...DEFAULT_CONFIG, networkName: 'dual-room' })
      expect(saved.success).toBe(true)

      expect(await fs.pathExists(getEasyTierConfigPath())).toBe(true)
      expect(await fs.pathExists(getPythonEasyTierConfigPath())).toBe(true)

      const pythonFile = await fs.readJson(getPythonEasyTierConfigPath()) as Record<string, unknown>
      expect(pythonFile.network_name).toBe('dual-room')
      expect(pythonFile.hostname).toBe('player1')
      expect(Array.isArray(pythonFile.peers)).toBe(true)

      // 删除新版，只留旧路径，回读应迁移
      await fs.remove(getEasyTierConfigPath())
      const loaded = await loadEasyTierConfigCompat()
      expect(loaded.networkName).toBe('dual-room')
      expect(loaded.machineId).toBe('player1')
      expect(await fs.pathExists(getEasyTierConfigPath())).toBe(true)
      expect(await fs.pathExists(getPythonEasyTierConfigPath())).toBe(true)
    })
  })

  describe('LAN-06: 房间码与房间双路径管理', () => {
    it('完整解析 Python 极简房间码（n/s/i/e/6/c 等字段）', () => {
      const payload = JSON.stringify({ n: 'share-room', s: 'share-secret', i: '10.2.3.4', e: true, '6': false, c: ['广州'] })
      const code = `ESR://${Buffer.from(payload, 'utf-8').toString('base64')}`
      const config = parseEasyTierRoomCode(code, '远端玩家')

      expect(config.networkName).toBe('share-room')
      expect(config.networkSecret).toBe('share-secret')
      expect(config.machineId).toBe('远端玩家')
      expect(config.useDhcp).toBe(false)
      expect(config.peerIp).toBe('10.2.3.4')
      expect(config.encryption).toBe(true)
      expect(config.ipv6).toBe(false)
      expect(config.publicServers).toContain('gz1')
      expect(config.winipBroadcast).toBe(true)
      expect(config.compression).toBe(true)
    })

    it('生成分享码后能无损回读核心字段', () => {
      const config: EasyTierConfig = {
        ...DEFAULT_CONFIG,
        useDhcp: false,
        peerIp: '10.9.9.9',
        encryption: false,
        ipv6: false,
        latencyFirst: false,
        smoltcp: true,
        compression: true,
        winipBroadcast: false,
      }
      const code = buildShareRoomCode(config)
      expect(code.startsWith('ESR://')).toBe(true)
      const parsed = parseEasyTierRoomCode(code, 'player2')
      expect(parsed.networkName).toBe(config.networkName)
      expect(parsed.networkSecret).toBe(config.networkSecret)
      expect(parsed.useDhcp).toBe(false)
      expect(parsed.peerIp).toBe('10.9.9.9')
      expect(parsed.encryption).toBe(false)
      expect(parsed.ipv6).toBe(false)
      expect(parsed.latencyFirst).toBe(false)
      expect(parsed.smoltcp).toBe(true)
      expect(parsed.compression).toBe(true)
      expect(parsed.winipBroadcast).toBe(false)
    })

    it('房间列表合并旧 ESR/rooms_config，保存与删除双路径同步', async () => {
      const roomsDir = getRoomsConfigDir()
      await fs.ensureDir(roomsDir)
      await fs.writeJson(path.join(roomsDir, 'legacy-room.json'), {
        network_name: 'legacy-room',
        network_secret: 'legacy-secret',
        dhcp: true,
      })

      // 新版列表也有一个房间
      await fs.writeJson(getEasyTierRoomsPath(), [
        { name: 'new-room', networkName: 'new-room', networkSecret: 'new-secret' },
      ])

      const rooms = await listRoomsCompat()
      expect(rooms.some((room) => room.networkName === 'new-room')).toBe(true)
      expect(rooms.some((room) => room.networkName === 'legacy-room')).toBe(true)

      // 加入一个重复名字的新房间后去重
      await saveRoomCompat({ networkName: 'legacy-room', networkSecret: 'updated-secret' })
      const roomsAfter = await listRoomsCompat()
      expect(roomsAfter.filter((room) => room.networkName === 'legacy-room').length).toBe(1)

      // 镜像旧文件已写入
      expect(await fs.pathExists(path.join(roomsDir, 'legacy-room.json'))).toBe(true)

      // 删除双路径同步
      const deleted = await deleteRoomCompat('legacy-room')
      expect(deleted.success).toBe(true)
      expect(await fs.pathExists(path.join(roomsDir, 'legacy-room.json'))).toBe(false)
      const roomsFinal = await listRoomsCompat()
      expect(roomsFinal.some((room) => room.networkName === 'legacy-room')).toBe(false)
    })
  })

  describe('LAN-07: 网络优化原值备份', () => {
    it('收集每个接口与全局的原始参数', async () => {
      const originals = await collectNetworkOriginals(['IF-A', 'IF-B'], async (key, value) => {
        return `${key}|${value}|original`
      })
      expect(originals.perInterface['IF-A'].tcpAckFrequency).toContain('TcpAckFrequency')
      expect(originals.perInterface['IF-B'].tcpNoDelay).toContain('TCPNoDelay')
      expect(originals.networkThrottling).toContain('NetworkThrottlingIndex')
      expect(originals.systemResponsiveness).toContain('SystemResponsiveness')
      expect(originals.savedAt).toBeTruthy()
    })
  })
})
