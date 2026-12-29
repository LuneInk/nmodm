import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import * as crypto from 'crypto'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import AdmZip from 'adm-zip'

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
    spawn: blocked,
  }
})

// https mock（用于 recordSearcher 与 seamlessModUpdater）
const httpsMockState = vi.hoisted(() => ({
  responses: [] as Array<(url: string) => { statusCode?: number; body?: any; buffer?: Buffer }>,
  requests: [] as string[],
}))

vi.mock('https', () => {
  const { EventEmitter } = require('events')
  const { PassThrough } = require('stream')
  return {
    get: (url: string, _opts: unknown, cb: Function) => {
      httpsMockState.requests.push(String(url))
      const response = httpsMockState.responses.shift()
      const req = Object.assign(new EventEmitter(), {
        destroy: () => req.emit('close'),
        setTimeout: () => {},
      })
      process.nextTick(() => {
        if (!response || response.statusCode !== undefined && response.statusCode !== 200) {
          const res = Object.assign(new EventEmitter(), {
            statusCode: response?.statusCode ?? 500,
            destroy: () => {},
          })
          cb(res)
          res.emit('error', new Error('HTTP ' + (response?.statusCode ?? 500)))
          return
        }
        const res = Object.assign(new PassThrough(), { statusCode: 200, headers: {} })
        cb(res)
        process.nextTick(() => {
          if (response.buffer) {
            res.write(response.buffer)
          } else if (response.body !== undefined) {
            res.write(Buffer.from(JSON.stringify(response.body)))
          }
          res.end()
        })
      })
      return req
    },
  }
})

import {
  backupSaveFile,
  restoreSaveFile,
  listBackupsCompat,
  resolveBackupPath,
  loadBackupConfigCompat,
  saveBackupConfigCompat,
  convertSaveFile,
  BND4Entry,
  DS2_KEY,
} from '../src/main/utils/saveBackup'
import { searchPlayerRecord } from '../src/main/utils/recordSearcher'
import { compareVersions, getLocalModVersion } from '../src/main/utils/seamlessModUpdater'
import { registerIpcHandlers } from '../src/main/ipcHandlers'
import {
  getBackupDir,
  getLegacyBackupDir,
  getLegacyBackupConfigPath,
  getModsDir,
} from '../src/main/utils/paths'

const invoke = (name: string, ...args: unknown[]) => {
  const handler = state.handlers.get(name)
  if (!handler) throw new Error('Missing handler: ' + name)
  return handler({}, ...args)
}

// ─── BND4 测试夹具 ────────────────────────────────
function encryptClean(cleanData: Buffer, iv: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-cbc', DS2_KEY, iv)
  cipher.setAutoPadding(false)
  return Buffer.concat([iv, cipher.update(cleanData), cipher.final()])
}

function decryptEntry(encrypted: Buffer): Buffer {
  const iv = encrypted.subarray(0, 16)
  const payload = encrypted.subarray(16)
  const decipher = crypto.createDecipheriv('aes-128-cbc', DS2_KEY, iv)
  decipher.setAutoPadding(false)
  return Buffer.concat([decipher.update(payload), decipher.final()])
}

function buildBnd4Fixture(numEntries: number): { buffer: Buffer; offsets: number[]; sizes: number[] } {
  const entryHeaderLen = 32
  const headerLen = 64
  const entries: Array<{ clean: Buffer; iv: Buffer }> = []
  for (let i = 0; i < numEntries; i++) {
    const clean = Buffer.alloc(64)
    clean.writeUInt32LE(i, 0)
    if (i === 10) clean.writeBigUInt64LE(76561197960287930n, 8)
    else clean.writeBigUInt64LE(1000n + BigInt(i), 8)
    const iv = crypto.randomBytes(16)
    entries.push({ clean, iv })
  }
  const dataStart = headerLen + entryHeaderLen * numEntries
  const sizes = entries.map((entry) => 16 + entry.clean.length)
  const totalLen = dataStart + sizes.reduce((sum, size) => sum + size, 0)
  const buffer = Buffer.alloc(totalLen)
  buffer.write('BND4', 0, 'ascii')
  buffer.writeUInt32LE(numEntries, 12)

  const offsets: number[] = []
  let cursor = dataStart
  for (let i = 0; i < numEntries; i++) {
    const entryHeader = headerLen + i * entryHeaderLen
    buffer.set(Buffer.from([0x40, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff]), entryHeader)
    buffer.writeUInt32LE(sizes[i], entryHeader + 8)
    buffer.writeUInt32LE(cursor, entryHeader + 16)
    const encrypted = encryptClean(entries[i].clean, entries[i].iv)
    encrypted.copy(buffer, cursor)
    offsets.push(cursor)
    cursor += sizes[i]
  }
  return { buffer, offsets, sizes }
}

describe('第五阶段：存档与 MISC 对齐', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = path.join(tmpdir(), `nmodm-save-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    await fs.ensureDir(tempRoot)
    state.root = tempRoot
    state.handlers.clear()
    httpsMockState.responses = []
    httpsMockState.requests = []
  })

  afterEach(async () => {
    await fs.remove(tempRoot)
  })

  describe('SAVE-01: 旧备份目录兼容（CDBAK）', () => {
    it('列表合并新版 Backup 与旧版 CDBAK，并能解析旧目录中的备份', async () => {
      const newDir = getBackupDir()
      const legacyDir = getLegacyBackupDir()
      await fs.ensureDir(newDir)
      await fs.ensureDir(legacyDir)
      await fs.writeFile(path.join(newDir, 'new-backup.zip'), 'new')
      await fs.writeFile(path.join(legacyDir, 'old-backup.zip'), 'old')

      const list = await listBackupsCompat(newDir)
      expect(list).toContain('new-backup.zip')
      expect(list).toContain('old-backup.zip')

      expect(await resolveBackupPath(newDir, 'old-backup.zip')).toBe(path.join(legacyDir, 'old-backup.zip'))
      expect(await resolveBackupPath(newDir, 'new-backup.zip')).toBe(path.join(newDir, 'new-backup.zip'))
      expect(await resolveBackupPath(newDir, 'missing.zip')).toBeNull()
    })
  })

  describe('SAVE-02: 恢复到明确目标', () => {
    it('父目录相对结构（Python 语义）解压到目标父目录，并先搬移已有目标', async () => {
      const backupDir = getBackupDir()
      await fs.ensureDir(backupDir)
      const zipPath = path.join(backupDir, 'dir-backup.zip')
      const zip = new AdmZip()
      zip.addFile('76561198000000000/save.sl2', Buffer.from('restored-content'))
      zip.writeZip(zipPath)

      const target = path.join(tempRoot, 'saves', '76561198000000000')
      await fs.ensureDir(target)
      await fs.writeFile(path.join(target, 'old.sl2'), 'old-content')

      const result = await restoreSaveFile(zipPath, target, backupDir)
      expect(result.success).toBe(true)

      // 顶层目录被重新创建于目标的父目录
      const restoredFile = path.join(tempRoot, 'saves', '76561198000000000', 'save.sl2')
      expect(await fs.pathExists(restoredFile)).toBe(true)
      expect(await fs.readFile(restoredFile, 'utf-8')).toBe('restored-content')

      // 原目标被搬移保留
      expect(await fs.pathExists(target + '_backup_before_restore')).toBe(true)
    })

    it('拒绝恢复到备份目录内部', async () => {
      const backupDir = getBackupDir()
      await fs.ensureDir(backupDir)
      const zipPath = path.join(backupDir, 'x.zip')
      const zip = new AdmZip()
      zip.addFile('a.txt', Buffer.from('x'))
      zip.writeZip(zipPath)

      const result = await restoreSaveFile(zipPath, path.join(backupDir, 'target'), backupDir)
      expect(result.success).toBe(false)
      expect(result.message).toContain('备份目录')
    })

    it('IPC 恢复到用户指定目标而非备份目录', async () => {
      registerIpcHandlers(null)
      const legacyDir = getLegacyBackupDir()
      await fs.ensureDir(legacyDir)
      const zip = new AdmZip()
      zip.addFile('saved.sl2', Buffer.from('restored'))
      zip.writeZip(path.join(legacyDir, 'old-backup.zip'))

      const target = path.join(tempRoot, 'real-save')
      const result = await invoke('misc:restore-backup', 'old-backup.zip', target) as { success: boolean; message?: string }
      expect(result.success).toBe(true)
      expect(await fs.pathExists(path.join(target, 'saved.sl2'))).toBe(true)
    })
  })

  describe('SAVE-03 (DATA-04): 备份配置双路径', () => {
    it('读取旧版 CDBAK/backup_config.json（snake_case）', async () => {
      await fs.ensureDir(getLegacyBackupDir())
      await fs.writeJson(getLegacyBackupConfigPath(), {
        backup_path: 'C:\\fake\\save',
        auto_backup_enabled: true,
        keep_count: 7,
      })
      const config = await loadBackupConfigCompat(path.join(tempRoot, 'backup-config.json'))
      expect(config).not.toBeNull()
      expect(config?.backupPath).toBe('C:\\fake\\save')
      expect(config?.autoBackupEnabled).toBe(true)
      expect(config?.keepCount).toBe(7)
    })

    it('保存时双向镜像新版与旧版配置', async () => {
      const newPath = path.join(tempRoot, 'backup-config.json')
      await saveBackupConfigCompat(newPath, {
        backupPath: 'C:\\fake\\save',
        autoBackupEnabled: true,
        keepCount: 3,
      })
      expect(await fs.pathExists(newPath)).toBe(true)
      expect(await fs.pathExists(getLegacyBackupConfigPath())).toBe(true)
      const legacy = await fs.readJson(getLegacyBackupConfigPath())
      expect(legacy.backup_path).toBe('C:\\fake\\save')
      expect(legacy.auto_backup_enabled).toBe(true)
      expect(legacy.keep_count).toBe(3)
    })
  })

  describe('SAVE-04: BND4 存档转换', () => {
    it('合法乱序条目保留原索引语义与已有备份', async () => {
      const filePath = path.join(tempRoot, 'unordered.sl2')
      const { buffer, offsets, sizes } = buildBnd4Fixture(12)
      const first = Buffer.from(buffer.subarray(64, 96))
      buffer.copy(buffer, 64, 96, 128)
      first.copy(buffer, 96)
      // Entry +20 may be a filename offset; it is not dataOffset's upper half.
      buffer.writeUInt32LE(123, 64 + 20)
      await fs.writeFile(filePath, buffer)
      await fs.writeFile(filePath + '.bak', 'keep backup')
      expect((await convertSaveFile(filePath, '76561198368389836')).success).toBe(true)
      const output = await fs.readFile(filePath)
      expect(decryptEntry(output.subarray(offsets[10], offsets[10] + sizes[10])).readBigUInt64LE(8)).toBe(76561198368389836n)
      expect(decryptEntry(output.subarray(offsets[0], offsets[0] + sizes[0])).readBigUInt64LE(8)).toBe(1000n)
      expect(await fs.readFile(filePath + '.bak', 'utf8')).toBe('keep backup')
    })

    it('同时只允许一个转换，完成后可再次转换', async () => {
      const filePath = path.join(tempRoot, 'one-at-a-time.sl2')
      await fs.writeFile(filePath, buildBnd4Fixture(12).buffer)
      const pending = convertSaveFile(filePath, '76561198368389836')
      const concurrent = await convertSaveFile(filePath, '76561198368389837')
      expect(concurrent.success).toBe(false)
      expect(concurrent.message).toContain('正在转换')
      expect((await pending).success).toBe(true)
      expect((await convertSaveFile(filePath, '76561198368389837')).success).toBe(true)
    })

    it.each(['overlap', 'partial-overlap', 'out-of-bounds', 'header-overlap', 'unaligned', 'count', 'size-high'])('在解密前拒绝恶意条目 %s，保留原件且不创建备份', async (kind) => {
      const filePath = path.join(tempRoot, 'malicious.sl2')
      const { buffer, offsets, sizes } = buildBnd4Fixture(12)
      if (kind === 'overlap') buffer.writeUInt32LE(offsets[0], 64 + 32 + 16)
      if (kind === 'partial-overlap') buffer.writeUInt32LE(offsets[0] + 16, 64 + 32 + 16)
      if (kind === 'out-of-bounds') buffer.writeUInt32LE(0xfffffff0, 64 + 8)
      if (kind === 'header-overlap') buffer.writeUInt32LE(64, 64 + 16)
      if (kind === 'unaligned') buffer.writeUInt32LE(sizes[0] - 1, 64 + 8)
      if (kind === 'count') buffer.writeUInt32LE(0xffffffff, 12)
      if (kind === 'size-high') buffer.writeUInt32LE(1, 64 + 12)
      await fs.writeFile(filePath, buffer)
      const decrypt = vi.spyOn(BND4Entry.prototype, 'decrypt')
      try {
        expect((await convertSaveFile(filePath, '76561198368389836')).success).toBe(false)
        expect(decrypt).not.toHaveBeenCalled()
        expect(await fs.readFile(filePath)).toEqual(buffer)
        expect(await fs.pathExists(filePath + '.bak')).toBe(false)
      } finally { decrypt.mockRestore() }
    })

    it('拒绝超大稀疏文件，不读取整个文件或生成备份', async () => {
      const filePath = path.join(tempRoot, 'oversized.sl2')
      await fs.writeFile(filePath, 'BND4')
      await fs.truncate(filePath, 65 * 1024 * 1024)
      const result = await convertSaveFile(filePath, '76561198368389836')
      expect(result.success).toBe(false)
      expect(result.message).toContain('64 MiB')
      expect((await fs.stat(filePath)).size).toBe(65 * 1024 * 1024)
      expect(await fs.pathExists(filePath + '.bak')).toBe(false)
    })

    it('仅替换索引 10 的 USERDATA 条目，并重算校验和', async () => {
      const filePath = path.join(tempRoot, 'save.sl2')
      const { buffer, offsets } = buildBnd4Fixture(12)
      await fs.writeFile(filePath, buffer)

      const result = await convertSaveFile(filePath, '76561198368389836')
      expect(result.success).toBe(true)
      expect(await fs.pathExists(filePath + '.bak')).toBe(true)

      const output = await fs.readFile(filePath)
      for (let i = 0; i < 12; i++) {
        const size = output.readUInt32LE(64 + i * 32 + 8)
        const offset = output.readUInt32LE(64 + i * 32 + 16)
        const clean = decryptEntry(output.subarray(offset, offset + size))
        const steamIdAt8 = clean.readBigUInt64LE(8)
        if (i === 10) {
          expect(steamIdAt8).toBe(76561198368389836n)
        } else {
          expect(steamIdAt8).toBe(1000n + BigInt(i))
        }
      }
      expect(offsets.length).toBe(12)
    })

    it('拒绝损坏的 BND4（magic 错误）且不修改原文件', async () => {
      const filePath = path.join(tempRoot, 'bad.sl2')
      const original = Buffer.alloc(128)
      original.write('NOT4', 0, 'ascii')
      await fs.writeFile(filePath, original)

      const result = await convertSaveFile(filePath, '76561198368389836')
      expect(result.success).toBe(false)
      expect(result.message).toContain('BND4')
      const after = await fs.readFile(filePath)
      expect(after.equals(original)).toBe(true)
    })

    it('缺少 USERDATA（索引 10）时报错且不写坏文件，已有 .bak 不被覆盖', async () => {
      const filePath = path.join(tempRoot, 'few.sl2')
      const { buffer } = buildBnd4Fixture(8)
      await fs.writeFile(filePath, buffer)
      await fs.writeFile(filePath + '.bak', 'existing-bak')

      const result = await convertSaveFile(filePath, '76561198368389836')
      expect(result.success).toBe(false)
      expect(result.message).toContain('USERDATA')
      expect(await fs.readFile(filePath + '.bak', 'utf-8')).toBe('existing-bak')
      const after = await fs.readFile(filePath)
      expect(after.equals(buffer)).toBe(true)
    })
  })

  describe('MISC-01: 战绩查询', () => {
    it('用户名搜索并统计胜负与玩家名', async () => {
      httpsMockState.responses.push(
        { body: [{ steamID: '76561198000000000' }] },
        { body: [{ win: true, players: [{ name: 'PlayerA' }] }, { win: false, players: [] }, { win: true, players: [] }] },
      )
      const result = await searchPlayerRecord('PlayerA')
      expect(result.success).toBe(true)
      expect(result.player?.steamID).toBe('76561198000000000')
      expect(result.player?.username).toBe('PlayerA')
      expect(result.player?.totalGames).toBe(3)
      expect(result.player?.totalWins).toBe(2)
      expect(httpsMockState.requests[0]).toContain('searchUser')
      expect(httpsMockState.requests[1]).toContain('getRunHistory')
    })

    it('17 位纯数字直接按 Steam ID 查询', async () => {
      httpsMockState.responses.push({ body: [{ win: false, players: [] }] })
      const result = await searchPlayerRecord('76561198000000000')
      expect(result.success).toBe(true)
      expect(httpsMockState.requests.length).toBe(1)
      expect(httpsMockState.requests[0]).toContain('getRunHistory')
    })

    it('无记录与 HTTP 错误返回明确失败', async () => {
      httpsMockState.responses.push({ body: [] })
      const noData = await searchPlayerRecord('76561198000000001')
      expect(noData.success).toBe(false)
      expect(noData.error).toContain('未找到该玩家')

      httpsMockState.responses.push({ statusCode: 500 })
      const httpError = await searchPlayerRecord('76561198000000002')
      expect(httpError.success).toBe(false)
      expect(httpError.error).toContain('HTTP 500')
    })
  })

  describe('MISC-02: 无缝联机版本', () => {
    it('版本比较语义正确', () => {
      expect(compareVersions('1.0.0', '1.0.1')).toBe(true)
      expect(compareVersions('1.0.1', '1.0.0')).toBe(false)
      expect(compareVersions('1.0.0', '1.0.0')).toBe(false)
      expect(compareVersions('', '1.0.0')).toBe(true)
      expect(compareVersions('2.0.0', '1.9.9')).toBe(false)
    })

    it('读取本地 SeamlessCoop/version.json', async () => {
      const versionFile = path.join(getModsDir(), 'SeamlessCoop', 'version.json')
      await fs.ensureDir(path.dirname(versionFile))
      await fs.writeJson(versionFile, { version: '1.5.0' })
      expect(await getLocalModVersion()).toBe('1.5.0')
    })
  })
})
