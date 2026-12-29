/**
 * saveBackup.ts
 * Elden Ring / Nightreign 存档备份与 BND4 加解密工具
 * - 完整对应 Python misc_page.py 中的 BND4Entry / SaveBackupWorker / SaveConverterWorker / SaveRestoreWorker
 * - AES-128-CBC 加解密（Node.js crypto）
 * - MD5 校验和修复
 * - 存档转换（Steam ID 替换）
 */
import * as crypto from 'crypto'
import * as fs from 'fs-extra'
import { open } from 'fs/promises'
import * as path from 'path'
import AdmZip from 'adm-zip'
import { randomUUID } from 'crypto'
import { replaceFiles, withDataLock } from './fileTransaction'
import { safeExtractZipDetailed, BACKUP_ZIP_LIMITS } from './zipUtils'
import { getLegacyBackupDir, getLegacyBackupConfigPath } from './paths'

// AES-128-CBC 固定密钥（与 Python DS2_KEY 一致）
export const DS2_KEY = Buffer.from([
  0x18, 0xF6, 0x32, 0x66, 0x05, 0xBD, 0x17, 0x8A,
  0x55, 0x24, 0x52, 0x3A, 0xC0, 0xA0, 0xC6, 0x09
])

const IV_SIZE = 0x10
const PADDING_SIZE = 0xC
const START_OF_CHECKSUM_DATA = 4
const END_OF_CHECKSUM_DATA = PADDING_SIZE + 16

// BND4 格式常量
const BND4_MAGIC = Buffer.from('BND4', 'ascii')
const BND4_HEADER_LEN = 64
const BND4_ENTRY_HEADER_LEN = 32
const BND4_ENTRY_MAGIC = Buffer.from([0x40, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff])
// Application resource budgets, not general BND4 format limits.
const MAX_CONVERT_BYTES = 64 * 1024 * 1024
const MAX_CONVERT_ENTRIES = 1024
let conversionInProgress = false

async function readConversionInput(filePath: string): Promise<Buffer> {
  const file = await open(filePath, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('存档必须是普通文件')
    if (stat.size > MAX_CONVERT_BYTES) throw new Error('存档超过转换资源上限（64 MiB）')
    const data = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw new Error('读取期间存档发生变化，请重试')
      offset += bytesRead
    }
    // Fixed-size reads on one handle cannot grow with an attacker-controlled file.
    if ((await file.read(Buffer.alloc(1), 0, 1, offset)).bytesRead || (await file.stat()).size !== stat.size) {
      throw new Error('读取期间存档发生变化，请重试')
    }
    return data
  } finally { await file.close() }
}

// ─── BND4 存档条目 ────────────────────────────────
export class BND4Entry {
  public decrypted = false
  private cleanData: Buffer = Buffer.alloc(0)
  private iv: Buffer
  private encryptedPayload: Buffer

  constructor(
    rawData: Buffer,
    public index: number,
    public size: number,
    public dataOffset: number
  ) {
    const encryptedData = rawData.subarray(dataOffset, dataOffset + size)
    this.iv = encryptedData.subarray(0, IV_SIZE)
    this.encryptedPayload = encryptedData.subarray(IV_SIZE)
  }

  /** 解密条目 AES-128-CBC */
  decrypt(): void {
    const decipher = crypto.createDecipheriv('aes-128-cbc', DS2_KEY, this.iv)
    decipher.setAutoPadding(false)
    this.cleanData = Buffer.concat([
      decipher.update(this.encryptedPayload),
      decipher.final()
    ])
    this.decrypted = true
  }

  /** 计算 MD5 校验和 */
  calculateChecksum(): Buffer {
    const checksumEnd = this.cleanData.length - END_OF_CHECKSUM_DATA
    const dataForHash = this.cleanData.subarray(START_OF_CHECKSUM_DATA, checksumEnd)
    return crypto.createHash('md5').update(dataForHash).digest()
  }

  /** 修复存档校验和 */
  patchChecksum(): void {
    const checksum = this.calculateChecksum()
    const checksumEnd = this.cleanData.length - END_OF_CHECKSUM_DATA
    checksum.copy(this.cleanData, checksumEnd)
  }

  /** 重新加密 AES-128-CBC */
  encryptData(): Buffer {
    const cipher = crypto.createCipheriv('aes-128-cbc', DS2_KEY, this.iv)
    cipher.setAutoPadding(false)
    const payload = Buffer.concat([cipher.update(this.cleanData), cipher.final()])
    return Buffer.concat([this.iv, payload])
  }

  /** 替换 Steam ID（在 USERDATA 条目偏移 0x8 处写入 8 字节小端） */
  replaceSteamId(newSteamId: bigint): boolean {
    if (!this.decrypted) return false
    // 检查是否为 USERDATA 条目
    if (this.cleanData.length < 0x10) return false
    // 在偏移 0x8 处写入 8 字节小端 Steam ID
    const idBuffer = Buffer.alloc(8)
    idBuffer.writeBigUInt64LE(newSteamId, 0)
    idBuffer.copy(this.cleanData, 0x8)
    return true
  }

  getCleanData(): Buffer {
    return this.cleanData
  }
}

// ─── 存档转换 ────────────────────────────────────
export interface ConvertResult {
  success: boolean
  message: string
  error?: string
}

/**
 * 转换存档 Steam ID（对应 Python SaveConverterWorker）
 * 完整流程：校验 BND4 → 解析头部 → 逐条解密 → 替换 Steam ID → 修复校验和 → 重新加密
 */
export async function convertSaveFile(
  filePath: string,
  newSteamId: string
): Promise<ConvertResult> {
  if (conversionInProgress) return { success: false, message: '已有存档正在转换，请稍后重试' }
  conversionInProgress = true
  try {
    if (!fs.existsSync(filePath)) {
      return { success: false, message: `存档文件不存在: ${filePath}` }
    }

    const steamId = BigInt(newSteamId)
    if (steamId <= 0n || steamId > 0xffffffffffffffffn) {
      return { success: false, message: 'Steam ID 无效' }
    }

    // 读取存档文件
    const rawData = await readConversionInput(filePath)

    // 校验 BND4 magic
    if (rawData.length < BND4_HEADER_LEN) {
      return { success: false, message: '文件太小，不是有效的 BND4 存档' }
    }

    const magic = rawData.subarray(0, 4)
    if (!magic.equals(BND4_MAGIC)) {
      return { success: false, message: `不是 BND4 格式存档，magic: ${magic.toString('ascii')}` }
    }

    // 解析头部：entry 数量在偏移 12:16
    const numEntries = rawData.readUInt32LE(12)
    if (numEntries > MAX_CONVERT_ENTRIES) throw new Error('存档条目超过转换资源上限（1024）')
    const tableEnd = BND4_HEADER_LEN + numEntries * BND4_ENTRY_HEADER_LEN
    if (tableEnd > rawData.length) throw new Error('BND4 条目表超出文件范围')
    if (numEntries <= 10) throw new Error('未找到 USERDATA 条目（索引 10），无法替换 Steam ID')

    // 解析所有条目
    const entries: Array<{ index: number; size: number; dataOffset: number }> = []
    let headerOffset = BND4_HEADER_LEN

    for (let i = 0; i < numEntries; i++) {
      if (headerOffset + BND4_ENTRY_HEADER_LEN > rawData.length) {
        return { success: false, message: `条目 ${i} 头部超出文件范围` }
      }

      // 校验 entry header magic
      const entryMagic = rawData.subarray(headerOffset, headerOffset + 8)
      if (!entryMagic.equals(BND4_ENTRY_MAGIC)) {
        return { success: false, message: `条目 ${i} 头部 magic 不匹配` }
      }

      // BND4 compressedSize is 64-bit; dataOffset is 32-bit. Do not truncate size.
      const declaredSize = rawData.readBigUInt64LE(headerOffset + 8)
      if (declaredSize > BigInt(rawData.length)) throw new Error(`条目 ${i} 长度超出文件范围`)
      const size = Number(declaredSize)
      const dataOffset = rawData.readUInt32LE(headerOffset + 16)
      if (size < IV_SIZE + 32 || (size - IV_SIZE) % 16 !== 0 ||
          dataOffset < tableEnd || dataOffset > rawData.length - size) {
        throw new Error(`条目 ${i} 数据范围或加密长度不合法`)
      }
      entries.push({ index: i, size, dataOffset })
      headerOffset += BND4_ENTRY_HEADER_LEN
    }

    const byOffset = [...entries].sort((a, b) => a.dataOffset - b.dataOffset)
    for (let i = 1; i < byOffset.length; i++) {
      if (byOffset[i].dataOffset < byOffset[i - 1].dataOffset + byOffset[i - 1].size) {
        throw new Error('BND4 条目数据范围重叠')
      }
    }
    // Validate the entire table before backup or crypto, then retain only one
    // plaintext entry at a time. Disjoint ranges bound aggregate crypto work.
    const outputBuffer = Buffer.from(rawData)
    for (const meta of entries) {
      const entry = new BND4Entry(rawData, meta.index, meta.size, meta.dataOffset)
      entry.decrypt()
      if (meta.index === 10) entry.replaceSteamId(steamId)
      entry.patchChecksum()
      entry.encryptData().copy(outputBuffer, meta.dataOffset)
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    const backupPath = filePath + '.bak'
    // Back up exactly the bytes that were validated; preserve an existing backup.
    try { await fs.writeFile(backupPath, rawData, { flag: 'wx' }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    await fs.writeFile(filePath, outputBuffer)

    return {
      success: true,
      message: `存档转换成功！已替换 1 个条目的 Steam ID，原文件备份至 ${backupPath}`
    }
  } catch (e: any) {
    return { success: false, message: e.message, error: e.message }
  } finally {
    conversionInProgress = false
  }
}

// ─── 存档备份 ────────────────────────────────────
export interface BackupOptions {
  sourcePath: string
  backupDir: string
  backupName?: string
  steamId?: string
  onProgress?: (percent: number, msg: string) => void
}

function containsPath(parent:string, child:string) {
  const relative=path.relative(path.resolve(parent),path.resolve(child))
  return relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative)
}
function overlap(a:string,b:string) {return containsPath(a,b)||containsPath(b,a)}
export async function backupSaveFile(opts: BackupOptions): Promise<{ success: boolean; error?: string; backupPath?: string }> {
  const { sourcePath, backupDir, steamId } = opts
  const onProgress = opts.onProgress ?? (() => {})

  try {
    if(!sourcePath?.trim()||path.resolve(sourcePath)===path.parse(path.resolve(sourcePath)).root)throw Error('请选择存档目录')
    if(overlap(sourcePath,backupDir))throw Error('存档目录和备份目录不能相互包含')
    onProgress(10, '正在准备备份环境...')
    await fs.ensureDir(backupDir)

    const source = path.resolve(sourcePath)
    if (!(await fs.pathExists(source))) {
      throw new Error(`存档源路径不存在: ${source}`)
    }

    const now = new Date()
    const ts = `${now.getFullYear().toString().slice(-2)}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}_${String(now.getHours()).padStart(2,'0')}-${String(now.getMinutes()).padStart(2,'0')}`
    const backupName = opts.backupName ?? (steamId ? `${steamId}-backup-${ts}.zip` : `backup-${ts}.zip`)
    if (typeof backupName !== 'string' || !backupName || backupName === '.' || backupName === '..' ||
        /[<>:"/\\|?*\x00-\x1f]/.test(backupName) || /[. ]$/.test(backupName) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(backupName) || !/\.zip$/i.test(backupName)) {
      throw new Error('备份名称必须是单个有效的 ZIP 文件名')
    }
    const backupRoot = path.resolve(backupDir)
    const archive = path.resolve(backupRoot, backupName)
    if (path.dirname(archive) !== backupRoot) throw new Error('备份名称不能超出备份目录')

    onProgress(30, '正在压缩存档文件...')

    const zip = new AdmZip()
    const stat = await fs.lstat(source)
    if(stat.isSymbolicLink()||(!stat.isDirectory()&&!stat.isFile()))throw Error('存档须为普通目录或文件')
    if((await fs.lstat(backupRoot)).isSymbolicLink())throw Error('备份目录不能是链接')
    if(overlap(await fs.realpath(source),await fs.realpath(backupRoot)))throw Error('存档目录和备份目录不能相互包含')

    if (stat.isDirectory()) {
      await addDirToZip(zip, source, path.basename(source),{entries:0,total:0})
    } else {
      if(stat.size>BACKUP_ZIP_LIMITS.entryBytes)throw Error('单个存档超过可恢复的大小限制')
      zip.addLocalFile(source)
    }

    onProgress(70, '正在写入 ZIP 备份包...')
    if(!zip.getEntryCount())throw Error('没有可备份的文件')
    const data=zip.toBuffer()
    if(data.length>BACKUP_ZIP_LIMITS.compressedBytes)throw Error('备份包超过可恢复的大小限制')
    const backupFilePath=await withDataLock(async()=>{
      let target=archive
      // Never replace an earlier snapshot when the user clicks twice within a minute.
      if(await fs.pathExists(target)){
        if(opts.backupName!=null)throw Error('同名备份已存在')
        let n=2
        do {target=archive.slice(0,-4)+'-'+String(n++).padStart(3,'0')+'.zip'} while(await fs.pathExists(target))
      }
      await replaceFiles([{file:target,data}])
      return target
    })

    onProgress(100, `备份完成！保存至: ${backupFilePath}`)
    return { success: true, backupPath: backupFilePath }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
}

/**
 * 递归将目录添加到 ZIP
 */
async function addDirToZip(zip: AdmZip, dirPath: string, relativePath: string,budget:{entries:number;total:number}): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name)
    const rel = relativePath ? `${relativePath}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      await addDirToZip(zip, full, rel,budget)
    } else if (entry.isFile()) {
      const info=await fs.lstat(full)
      budget.total+=info.size
      if(!info.isFile()||++budget.entries>BACKUP_ZIP_LIMITS.entries||info.size>BACKUP_ZIP_LIMITS.entryBytes||budget.total>BACKUP_ZIP_LIMITS.totalBytes)throw Error('存档数量或体积超过可恢复的限制')
      zip.addLocalFile(full, relativePath)
    }
  }
}

// ─── 存档恢复 ────────────────────────────────────
export interface RestoreResult {
  success: boolean
  message: string
  error?: string
}

/**
 * 恢复存档备份（对应 Python SaveRestoreWorker）
 * 解压前先备份当前存档
 */
export async function restoreSaveFile(
  backupZipPath: string,
  targetPath: string,
  backupDir?: string,
): Promise<RestoreResult> {
  return withDataLock(async () => {
    let staging = ''
    let recovery = ''
    let moved = false
    const resolvedTarget = path.resolve(targetPath)
    try {
      if (!targetPath.trim() || path.dirname(resolvedTarget) === resolvedTarget) throw new Error('恢复目标不能为空或磁盘根目录')
      if ((backupDir&&overlap(backupDir,resolvedTarget))||containsPath(resolvedTarget,backupZipPath))throw Error('恢复目标与备份目录不能相互包含')
      if(backupDir&&await fs.pathExists(resolvedTarget)&&await fs.pathExists(backupDir)&&overlap(await fs.realpath(backupDir),await fs.realpath(resolvedTarget)))throw Error('恢复目标与备份目录不能相互包含')
      await fs.ensureDir(path.dirname(resolvedTarget))
      staging = await fs.mkdtemp(path.join(path.dirname(resolvedTarget), '.nmodm-restore-'))
      const extracted = await safeExtractZipDetailed(backupZipPath, staging, false, BACKUP_ZIP_LIMITS)
      if (!extracted.success) throw new Error(`解压失败: ${extracted.error}`)
      const files = extracted.files || []
      if (!files.length) throw new Error('备份包中没有文件')
      const topName = path.basename(resolvedTarget)
      const wrapped = files.every(name => {
        const parts = name.split('/')
        return parts.length > 1 && (process.platform==='win32'?parts[0].toLowerCase()===topName.toLowerCase():parts[0]===topName)
      })
      const candidate = wrapped ? path.join(staging, topName) : staging
      if (await fs.pathExists(resolvedTarget)) {
        const stat = await fs.lstat(resolvedTarget)
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('恢复目标必须为普通存档目录')
        recovery = resolvedTarget + '_backup_before_restore'
        if (await fs.pathExists(recovery)) recovery += '_' + randomUUID()
        await fs.move(resolvedTarget, recovery, { overwrite: false })
        moved = true
      }
      try { await fs.rename(candidate, resolvedTarget) }
      catch (error) {
        if (moved) {
          try { await fs.rename(recovery, resolvedTarget); moved = false }
          catch { throw new Error(`恢复失败且回滚失败，原存档保存在: ${recovery}；${String(error)}`) }
        }
        throw error
      }
      return { success: true, message: `备份恢复完成: ${path.basename(backupZipPath)}${moved ? `；原存档保存在: ${recovery}` : ''}` }
    } catch (e: any) {
      return { success: false, message: e.message, error: e.message }
    } finally {
      if (staging) await fs.remove(staging).catch(() => {})
    }
  })
}

// ─── 备份列表管理 ────────────────────────────────
export async function listBackups(backupDir: string): Promise<string[]> {
  try {
    const stat=await fs.lstat(backupDir)
    if(!stat.isDirectory()||stat.isSymbolicLink())return []
    const files=await fs.readdir(backupDir,{withFileTypes:true})
    return files.filter(f=>f.isFile()&&/\.zip$/i.test(f.name)).map(f=>f.name).sort().reverse()
  } catch {return []}
}

async function ordinaryArchive(backupDir:string,backupName:string) {
  if(!backupName||/[<>:"/\\|?*\x00-\x1f]/.test(backupName)||!/\.zip$/i.test(backupName))return null
  const file=path.resolve(backupDir,backupName)
  if(path.dirname(file)!==path.resolve(backupDir))return null
  try {
    const dir=await fs.lstat(backupDir)
    if(!dir.isDirectory()||dir.isSymbolicLink())return null
    const stat=await fs.lstat(file)
    return stat.isFile()&&!stat.isSymbolicLink()?file:null
  }catch{return null}
}
export async function deleteBackup(backupDir: string, backupName: string): Promise<boolean> {
  try {
    const file=await ordinaryArchive(backupDir,backupName)
    if(!file)return false
    await fs.unlink(file)
    return true
  } catch {return false}
}

// Automatic retention must never consider manual saves or legacy archives.
const generatedAuto=/^auto-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.zip$/
export async function pruneAutoBackups(backupDir:string,keep:number,created?:string) {
  if(!created||!Number.isInteger(keep)||keep<1||keep>100)return
  const newest=path.basename(created)
  if(!generatedAuto.test(newest)||await ordinaryArchive(backupDir,newest)!==path.resolve(created))return
  const candidates=(await listBackups(backupDir)).filter(name=>generatedAuto.test(name)&&name<newest)
  for(const name of candidates.slice(keep-1))await deleteBackup(backupDir,name)
}

// ─── 旧数据兼容（CDBAK / backup_config.json，DATA-04） ─────────────────

export interface BackupConfig {
  backupPath: string
  autoBackupEnabled: boolean
  keepCount: number
}

/** 合并新版 Backup 与旧版 CDBAK 中的备份列表，按名称去重 */
export async function listBackupsCompat(backupDir: string): Promise<string[]> {
  const names = new Set<string>()
  for (const dir of [backupDir, getLegacyBackupDir()]) {
    for(const name of await listBackups(dir))names.add(name)
  }
  return [...names].sort().reverse()
}

/** 解析备份文件所在目录（新版优先，其次旧版 CDBAK） */
export async function resolveBackupPath(backupDir: string, backupName: string): Promise<string | null> {
  for (const dir of [backupDir, getLegacyBackupDir()]) {
    const candidate=await ordinaryArchive(dir,backupName)
    if(candidate)return candidate
  }
  return null
}

/** 读取备份配置：新版根目录优先，否则读取旧版 CDBAK/backup_config.json（snake_case） */
export async function loadBackupConfigCompat(newConfigPath: string): Promise<BackupConfig | null> {
  try {
    if (await fs.pathExists(newConfigPath)) {
      const data = await fs.readJson(newConfigPath)
      const config: BackupConfig = {
        backupPath: String(data.backupPath || data.backup_path || ''),
        autoBackupEnabled: Boolean(data.autoBackupEnabled ?? data.auto_backup_enabled ?? false),
        keepCount: Number(data.keepCount ?? data.keep_count ?? 5),
      }
      if (Number.isFinite(config.keepCount)) return config
    }
  } catch {}
  try {
    const legacyPath = getLegacyBackupConfigPath()
    if (await fs.pathExists(legacyPath)) {
      const data = await fs.readJson(legacyPath)
      return {
        backupPath: String(data.backup_path || data.backupPath || ''),
        autoBackupEnabled: Boolean(data.auto_backup_enabled ?? data.autoBackupEnabled ?? false),
        keepCount: Number(data.keep_count ?? data.keepCount ?? 5),
      }
    }
  } catch {}
  return null
}

/** 保存备份配置：新版为规范位置，同时镜像旧版 CDBAK/backup_config.json */
export async function saveBackupConfigCompat(newConfigPath: string, config: BackupConfig): Promise<void> {
  await withDataLock(() => replaceFiles([
    { file: newConfigPath, data: JSON.stringify(config, null, 2) },
    { file: getLegacyBackupConfigPath(), data: JSON.stringify({
      backup_path: config.backupPath,
      auto_backup_enabled: config.autoBackupEnabled,
      keep_count: config.keepCount,
    }, null, 2) },
  ]))
}
