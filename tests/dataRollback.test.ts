import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import * as fs from 'fs-extra'
import * as path from 'path'
import { tmpdir } from 'os'
import AdmZip from 'adm-zip'

const state = vi.hoisted(() => ({ root: '', fail: '', once: false, rollbackFail: '', snapshotFail: false, extractFail: false, extractWrites: 0 }))
vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') } }))
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('module')
  const actual = createRequire(import.meta.url)('fs-extra')
  const { Writable } = await import('stream')
  const check = (file: string) => {
    if (state.once && path.resolve(file) === path.resolve(state.fail)) {
      state.once = false
      throw new Error('Injected disk failure')
    }
  }
  return { ...actual,
    createWriteStream: (file: string, ...args: any[]) => {
      if (state.extractFail && file.includes('.nmodm-restore-') && ++state.extractWrites === 2) return new Writable({ write(_chunk, _encoding, callback) { callback(new Error('Disk full during extraction')) } })
      return actual.createWriteStream(file, ...args)
    },
    copyFile: async (from: string, to: string, ...args: any[]) => {
      if (state.snapshotFail && to.endsWith('.recovery')) throw Object.assign(new Error('Snapshot source missing'), { code: 'ENOENT' })
      if (from.endsWith('.recovery') && to === state.rollbackFail) throw new Error('Rollback denied')
      return actual.copyFile(from, to, ...args)
    },
    writeFile: async (file: string, ...args: any[]) => {
      check(file); return actual.writeFile(file, ...args)
    },
    writeJson: async (file: string, ...args: any[]) => { check(file); return actual.writeJson(file, ...args) },
    rename: async (from: string, to: string) => { check(to); return actual.rename(from, to) },
    copy: async (from: string, to: string, ...args: any[]) => { check(to); return actual.copy(from, to, ...args) },
    remove: async (file: string) => { check(file); return actual.remove(file) },
  }
})
import { deleteBackup, pruneAutoBackups, listBackups, backupSaveFile, restoreSaveFile, saveBackupConfigCompat } from '../src/main/utils/saveBackup'
import { saveModsWithDependencies, clearModsConfig } from '../src/main/utils/modManager'
import { applyCrack, removeCrack } from '../src/main/utils/crackManager'
import { replaceFiles, withDataLock } from '../src/main/utils/fileTransaction'
import { saveEasyTierConfigCompat } from '../src/main/utils/easytierCompat'

const file = (relative: string) => path.join(state.root, relative)
const put = async (relative: string, data: string) => { await fs.outputFile(file(relative), data); return file(relative) }
const failAt = (target: string) => { state.fail = target; state.once = true }
const read = (relative: string) => fs.readFile(file(relative), 'utf8')
const zipFixture = async (entries: Record<string, string>) => {
  const zip = new AdmZip()
  for (const [name, data] of Object.entries(entries)) zip.addFile(name, Buffer.from(data))
  const zipPath = file('backup.zip'); zip.writeZip(zipPath); return zipPath
}
beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(tmpdir(), 'nmodm-data-rollback-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
  state.once = false
  state.rollbackFail = ''; state.snapshotFail = false; state.extractFail = false; state.extractWrites = 0
})
afterEach(async () => { state.once = false; vi.unstubAllEnvs(); await fs.remove(state.root) })

describe('存档数据保护', () => {
  it('损坏压缩包恢复失败仍保留当前目录', async () => {
    await put('save/current.sl2', 'original')
    const zip = await put('bad.zip', 'broken archive')
    expect((await restoreSaveFile(zip, file('save'))).success).toBe(false)
    expect(await read('save/current.sl2')).toBe('original')
  })
  it('重复恢复不覆盖上一次回退副本', async () => {
    await put('save/current.sl2', 'original')
    const zip = await zipFixture({ 'save/current.sl2': 'restored' })
    expect((await restoreSaveFile(zip, file('save'))).success).toBe(true)
    expect((await restoreSaveFile(zip, file('save'))).success).toBe(true)
    expect(await read('save_backup_before_restore/current.sl2')).toBe('original')
    const backups = (await fs.readdir(state.root)).filter(name => name.startsWith('save_backup_before_restore'))
    expect(backups.length).toBe(2)
  })
  it('目录备份恢复往返不把文件名重复成目录', async () => {
    await put('source/sub/save.sl2', 'bytes')
    const result = await backupSaveFile({ sourcePath: file('source'), backupDir: file('archives') })
    expect(result.success).toBe(true)
    expect((await restoreSaveFile(result.backupPath!, file('source'))).success).toBe(true)
    expect(await read('source/sub/save.sl2')).toBe('bytes')
  })
  it('替换目录失败时恢复原目录且允许重试', async () => {
    await put('save/current.sl2', 'original')
    const zip = await zipFixture({ 'save/current.sl2': 'replacement' })
    failAt(file('save'))
    expect((await restoreSaveFile(zip, file('save'))).success).toBe(false)
    expect(await read('save/current.sl2')).toBe('original')
    expect((await restoreSaveFile(zip, file('save'))).success).toBe(true)
    expect(await read('save/current.sl2')).toBe('replacement')
  })
  it('部分解压后磁盘写入失败不触碰当前存档或保留半份文件', async () => {
    await put('save/current.sl2', 'original')
    const zip = await zipFixture({ 'save/a.sl2': 'first', 'save/z.sl2': 'last' })
    state.extractFail = true
    expect((await restoreSaveFile(zip, file('save'))).success).toBe(false)
    expect(await read('save/current.sl2')).toBe('original')
    expect(await fs.pathExists(file('save/a.sl2'))).toBe(false)
    expect((await fs.readdir(state.root)).some(name => name.startsWith('.nmodm-restore-'))).toBe(false)
  })
  it('并发恢复保留原存档与中间版本', async () => {
    await put('save/current.sl2', 'original')
    const zip = await zipFixture({ 'save/current.sl2': 'new' })
    const results = await Promise.all([restoreSaveFile(zip, file('save')), restoreSaveFile(zip, file('save'))])
    expect(results.every(result => result.success)).toBe(true)
    expect(await read('save_backup_before_restore/current.sl2')).toBe('original')
    expect((await fs.readdir(state.root)).filter(name => name.startsWith('save_backup_before_restore')).length).toBe(2)
  })
})

describe('多文件配置失败一致性', () => {
  it('EasyTier 旧格式镜像失败不改变当前房间配置', async () => {
    await put('easytier-config.json', '{"networkName":"original"}')
    await put('ESR/easytier_config.json', '{"network_name":"original"}')
    failAt(file('ESR/easytier_config.json'))
    const result = await saveEasyTierConfigCompat({ networkName: 'new', networkSecret: 'secret', machineId: 'Player', useDhcp: true, peerIp: '', encryption: true, ipv6: false, latencyFirst: false, multiThread: false, winipBroadcast: false, autoMetric: false, kcpProxy: false, quicProxy: false, smoltcp: false, compression: false, tcpListen: false, publicServers: [] })
    expect(result.success).toBe(false)
    expect(await read('easytier-config.json')).toBe('{"networkName":"original"}')
    expect(await read('ESR/easytier_config.json')).toBe('{"network_name":"original"}')
  })
  it('旧备份配置写入失败还原新配置原始字节', async () => {
    await put('backup-config.json', '{"keepCount":7}')
    await put('CDBAK/backup_config.json', '{"keep_count":7}')
    failAt(file('CDBAK/backup_config.json'))
    await expect(saveBackupConfigCompat(file('backup-config.json'), { backupPath: 'new', keepCount: 3, autoBackupEnabled: true })).rejects.toThrow()
    expect(await read('backup-config.json')).toBe('{"keepCount":7}')
    expect(await read('CDBAK/backup_config.json')).toBe('{"keep_count":7}')
  })
  it('current.me3 写入失败不报告成功且还原全部配置', async () => {
    const originals = { 'Mods/external_mods.json': '{"packages":{},"natives":{}}', 'me3p/mods-state.json': '{"packages":[],"natives":[]}', 'me3p/config.toml': '# old toml', 'Mods/current.me3': '# old python' }
    for (const [name, value] of Object.entries(originals)) await put(name, value)
    failAt(file('Mods/current.me3'))
    expect(await saveModsWithDependencies([], [])).toBe(false)
    expect(state.once).toBe(false)
    expect(await fs.pathExists(file('me3p/config.toml.nmodm-original.bak'))).toBe(false)
    expect(await fs.pathExists(file('Mods/current.me3.nmodm-original.bak'))).toBe(false)
    for (const [name, value] of Object.entries(originals)) expect(await read(name)).toBe(value)
  })
  it('清空配置中途失败不留下半清空状态', async () => {
    await put('me3p/config.toml', 'original')
    await put('Mods/current.me3', 'python original')
    await put('me3p/mods-state.json', 'state original')
    failAt(file('Mods/current.me3'))
    expect(await clearModsConfig()).toBe(false)
    expect(await read('me3p/config.toml')).toBe('original')
    expect(await read('me3p/mods-state.json')).toBe('state original')
  })
  it('原文件快照失败时不开始写入', async () => {
    await put('config.json', 'original')
    state.snapshotFail = true
    await expect(withDataLock(() => replaceFiles([{ file: file('config.json'), data: 'new' }]))).rejects.toThrow()
    expect(await read('config.json')).toBe('original')
  })
  it('首次保存的第二文件失败移除本次创建的第一文件', async () => {
    failAt(file('CDBAK/backup_config.json'))
    await expect(saveBackupConfigCompat(file('backup-config.json'), { backupPath: 'new', keepCount: 3, autoBackupEnabled: false })).rejects.toThrow()
    expect(await fs.pathExists(file('backup-config.json'))).toBe(false)
  })
  it('Mod 回滚失败向调用方报告恢复路径并保留原始字节', async () => {
    // A valid document reaches the injected write and rollback failures.
    await put('me3p/config.toml', '# original bytes')
    failAt(file('Mods/current.me3'))
    state.rollbackFail = file('me3p/config.toml')
    await expect(saveModsWithDependencies([], [])).rejects.toThrow(/recovery/)
    const recovery = (await fs.readdir(file('me3p'))).filter(name => name.endsWith('.recovery'))
    expect(await Promise.all(recovery.map(name => read('me3p/' + name)))).toContain('# original bytes')
  })
  it('清空操作回滚失败也报告恢复位置', async () => {
    await put('me3p/config.toml', 'original')
    failAt(file('Mods/current.me3'))
    state.rollbackFail = file('me3p/config.toml')
    await expect(clearModsConfig()).rejects.toThrow(/recovery/)
  })
})

const names = ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll']
async function crackFixture() {
  const game = await put('Game/nightreign.exe', 'fixture only')
  await put('OnlineFix/gconfig.ini', game)
  for (const name of names) await put('OnlineFix/' + name, 'new ' + name)
  await put('Game/OnlineFix.ini', 'user ini')
  await put('Game/winmm.dll', 'original proxy')
}
describe('OnlineFix 应用与移除保护', () => {
  it('中途应用失败还原原文件并移除本次新建文件', async () => {
    await crackFixture(); failAt(file('Game/winmm.dll'))
    expect((await applyCrack()).success).toBe(false)
    expect(await read('Game/OnlineFix.ini')).toBe('user ini')
    expect(await read('Game/winmm.dll')).toBe('original proxy')
    expect(await fs.pathExists(file('Game/OnlineFix64.dll'))).toBe(false)
  })
  it('重复应用后移除恢复覆盖前文件且保留无关文件', async () => {
    await crackFixture(); await put('Game/unrelated.dll', 'keep')
    expect((await applyCrack()).success).toBe(true)
    expect((await applyCrack()).success).toBe(true)
    expect((await removeCrack()).success).toBe(true)
    expect(await read('Game/OnlineFix.ini')).toBe('user ini')
    expect(await read('Game/winmm.dll')).toBe('original proxy')
    expect(await fs.pathExists(file('Game/OnlineFix64.dll'))).toBe(false)
    expect(await read('Game/unrelated.dll')).toBe('keep')
  })
  it('移除失败恢复此前已移除项并允许重试', async () => {
    await crackFixture()
    expect((await applyCrack()).success).toBe(true)
    failAt(file('Game/winmm.dll'))
    expect((await removeCrack()).success).toBe(false)
    for (const name of names) expect(await read('Game/' + name)).toBe('new ' + name)
    expect((await removeCrack()).success).toBe(true)
    expect(await read('Game/winmm.dll')).toBe('original proxy')
  })
  it('再次移除不删除刚恢复的原文件，重新应用仍可恢复', async () => {
    await crackFixture()
    expect((await applyCrack()).success).toBe(true)
    expect((await removeCrack()).success).toBe(true)
    expect((await removeCrack()).success).toBe(true)
    expect(await read('Game/winmm.dll')).toBe('original proxy')
    await put('Game/winmm.dll', 'updated original')
    expect((await applyCrack()).success).toBe(true)
    expect((await removeCrack()).success).toBe(true)
    expect(await read('Game/winmm.dll')).toBe('updated original')
  })
  it('旧安装残留的已知 OnlineFix 文件不被当作用户原文件恢复', async () => {
    await crackFixture()
    for (const name of names.slice(0, 3)) await put('Game/' + name, 'new ' + name)
    expect((await applyCrack()).success).toBe(true)
    expect((await removeCrack()).success).toBe(true)
    for (const name of names.slice(0, 3)) expect(await fs.pathExists(file('Game/' + name))).toBe(false)
    expect(await read('Game/winmm.dll')).toBe('original proxy')
  })
  it('已有恢复副本缺失时拒绝再次应用与移除', async () => {
    await crackFixture()
    expect((await applyCrack()).success).toBe(true)
    await fs.remove(file('Game/.nmodm-onlinefix-originals/winmm.dll'))
    expect((await applyCrack()).success).toBe(false)
    expect((await removeCrack()).success).toBe(false)
    for (const name of names) expect(await read('Game/' + name)).toBe('new ' + name)
  })
})

describe('snapshot retention',()=>{
  it('preserves manual archives, old CDBAK entries and directories, including on an aborted backup',async()=>{
    const auto=(i:number)=>'auto-2026-11-22T12-45-0'+i+'-000Z.zip'
    const root=file('Backup')
    for(const name of ['backup-01.zip','manual.zip','auto-personal.zip',auto(1),auto(2),auto(3)])await put('Backup/'+name,'keep')
    await put('CDBAK/'+auto(0),'legacy')
    await put('Backup/test.zip/nested','preserve')
    expect(await deleteBackup(root,'test.zip')).toBe(false)
    expect(await deleteBackup(root,'../CDBAK/'+auto(0))).toBe(false)
    for(const pathName of [undefined,file('Backup/'+auto(4)),file('CDBAK/'+auto(0))])await pruneAutoBackups(root,1,pathName)
    for(const count of [0,-1,NaN])await pruneAutoBackups(root,count,file('Backup/'+auto(3)))
    expect(await listBackups(root)).toHaveLength(6)
    await pruneAutoBackups(root,2,file('Backup/'+auto(3)))
    expect((await listBackups(root)).sort()).toEqual([auto(2),auto(3),'manual.zip','auto-personal.zip','backup-01.zip'].sort())
    expect(await read('CDBAK/'+auto(0))).toBe('legacy')
    expect(await read('Backup/test.zip/nested')).toBe('preserve')
  })
  it('creates unique snapshots when backups coincide and refuses nested destinations',async()=>{
    await put('saves/file.sl2','old')
    const opts={sourcePath:file('saves'),backupDir:file('Backup')}
    const [a,b]=await Promise.all([backupSaveFile(opts),backupSaveFile(opts)])
    expect(a.success&&b.success).toBe(true)
    expect(a.backupPath).not.toBe(b.backupPath)
    expect((await backupSaveFile({...opts,backupName:path.basename(a.backupPath!)})).success).toBe(false)
    expect((await backupSaveFile({...opts,sourcePath:state.root})).success).toBe(false)
    expect((await restoreSaveFile(a.backupPath!,state.root,opts.backupDir)).success).toBe(false)
    expect(await read('saves/file.sl2')).toBe('old')
  })
})
