import * as fs from 'fs-extra'
import * as path from 'path'
import { getEsrDir, getOnlineFixDir } from './paths'
import { safeExtractZipDetailed } from './zipUtils'

export interface ToolIntegrityItem {
  description: string
  exists: boolean
  size: number
  validFormat: boolean
  status: 'healthy' | 'missing' | 'zero_size' | 'corrupted' | 'read_error'
}

const REQUIRED_TOOLS: Record<string, string> = {
  'WinIPBroadcast.exe': 'IP 广播工具',
  'MicrosoftEdgeWebview2Setup.exe': 'WebView2 安装程序',
}

export function getToolDir(): string {
  return path.join(getEsrDir(), 'tool')
}

export async function checkToolsIntegrity(): Promise<Record<string, ToolIntegrityItem>> {
  const result: Record<string, ToolIntegrityItem> = {}
  for (const [fileName, description] of Object.entries(REQUIRED_TOOLS)) {
    const filePath = path.join(getToolDir(), fileName)
    const item: ToolIntegrityItem = { description, exists: false, size: 0, validFormat: false, status: 'missing' }
    try {
      if (!(await fs.pathExists(filePath))) {
        result[fileName] = item
        continue
      }
      item.exists = true
      const stat = await fs.stat(filePath)
      item.size = stat.size
      if (stat.size === 0) {
        item.status = 'zero_size'
        result[fileName] = item
        continue
      }
      const handle = await fs.open(filePath, 'r')
      const buffer = Buffer.alloc(2)
      await fs.read(handle, buffer, 0, 2, 0)
      await fs.close(handle)
      item.validFormat = buffer.toString('ascii') === 'MZ'
      item.status = item.validFormat ? 'healthy' : 'corrupted'
      result[fileName] = item
    } catch {
      result[fileName] = { ...item, status: 'read_error' }
    }
  }
  return result
}

export async function ensureToolsAvailable(): Promise<{ success: boolean; missing: string[]; error?: string }> {
  try {
    await fs.ensureDir(getToolDir())
    let report = await checkToolsIntegrity()
    let missing = Object.entries(report).filter(([, item]) => item.status !== 'healthy').map(([name]) => name)
    if (missing.length === 0) return { success: true, missing: [] }
    const toolZip = path.join(getOnlineFixDir(), 'tool.zip')
    if (!(await fs.pathExists(toolZip))) return { success: false, missing, error: '未找到 tool.zip' }
    const extracted = await safeExtractZipDetailed(toolZip, getToolDir(), false)
    if (!extracted.success) return { success: false, missing, error: extracted.error || '工具包解压失败' }
    report = await checkToolsIntegrity()
    missing = Object.entries(report).filter(([, item]) => item.status !== 'healthy').map(([name]) => name)
    return { success: missing.length === 0, missing, error: missing.length ? `缺失工具: ${missing.join(', ')}` : undefined }
  } catch (e) {
    return { success: false, missing: Object.keys(REQUIRED_TOOLS), error: e instanceof Error ? e.message : String(e) }
  }
}
