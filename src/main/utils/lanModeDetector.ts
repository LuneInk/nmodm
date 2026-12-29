import * as fs from 'fs-extra'
import * as path from 'path'
import { getEslDir } from './paths'

export interface LanModeStatus {
  isLanMode: boolean
  statusFile: string
  detectionMethod: string
  lastUpdate?: string
}

const STATUS_MAX_AGE_MS = 60 * 60 * 1000

export async function setLanMode(active: boolean): Promise<void> {
  const eslDir = getEslDir()
  const statusFile = path.join(eslDir, 'lan_status.json')
  if (!active) {
    await fs.remove(statusFile).catch(() => {})
    return
  }
  await fs.ensureDir(eslDir)
  await fs.writeJson(statusFile, {
    lan_mode_active: true,
    last_update: new Date().toISOString(),
    detection_method: 'electron_launcher',
    process_id: process.pid,
  }, { spaces: 2 })
}

export async function getLanModeStatus(): Promise<LanModeStatus> {
  const statusFile = path.join(getEslDir(), 'lan_status.json')
  try {
    if (!(await fs.pathExists(statusFile))) return { isLanMode: false, statusFile, detectionMethod: 'none' }
    const data = await fs.readJson(statusFile)
    const lastUpdate = String(data.last_update || '')
    if (lastUpdate) {
      const age = Date.now() - new Date(lastUpdate).getTime()
      if (Number.isFinite(age) && age > STATUS_MAX_AGE_MS) {
        await fs.remove(statusFile).catch(() => {})
        return { isLanMode: false, statusFile, detectionMethod: 'expired', lastUpdate }
      }
    }
    return {
      isLanMode: Boolean(data.lan_mode_active),
      statusFile,
      detectionMethod: String(data.detection_method || 'status_file'),
      lastUpdate,
    }
  } catch {
    return { isLanMode: false, statusFile, detectionMethod: 'error' }
  }
}
