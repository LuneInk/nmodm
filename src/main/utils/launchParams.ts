import * as fs from 'fs-extra'
import * as path from 'path'
import { randomUUID } from 'node:crypto'
import { getMe3pDir, getUserDataPath } from './paths'
import { writeFileAtomically } from './configFiles'
import { validateLaunchParam } from './dllManager'

const flags = {
  no_boot_boost: '--no-boot-boost', show_logos: '--show-logos',
  skip_steam_init: '--skip-steam-init', online: '--online',
  disable_arxan: '--disable-arxan', diagnostics: '-d',
} as const
const files = () => [path.join(getUserDataPath(), 'launch-params.json'), path.join(getMe3pDir(), 'start', 'launch_params.json')]

export function checkLaunchParams(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(p => typeof p === 'string' && validateLaunchParam(p))) {
    throw new Error('启动参数必须为有效标志数组（--参数 或 -d）')
  }
  return value.map(p => p === '--diagnostics' ? '-d' : p)
}

function legacyObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('旧启动参数配置不是 JSON 对象')
  const config = value as Record<string, unknown>
  for (const key of Object.keys(flags)) {
    if (key in config && typeof config[key] !== 'boolean') throw new Error(`旧启动参数 ${key} 必须为布尔值`)
  }
  return config
}

export async function loadLaunchParams(): Promise<string[]> {
  const [current, legacy] = files()
  if (await fs.pathExists(current)) return checkLaunchParams(await fs.readJson(current))
  if (!(await fs.pathExists(legacy))) return ['--skip-steam-init', '--online']
  const config = legacyObject(await fs.readJson(legacy))
  return Object.entries(flags).filter(([key]) => key === 'skip_steam_init' || config[key] === true).map(([, flag]) => flag)
}

// Serialize IPC saves so a failed mirror write cannot roll back another save.
let saving: Promise<void> = Promise.resolve()
export function saveLaunchParams(value: unknown): Promise<void> {
  const params = checkLaunchParams(value)
  const targets = files()
  const work = saving.then(async () => {
    const previous = await Promise.all(targets.map(async file => {
      try { return await fs.readFile(file) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
    }))
    if (previous[0]) checkLaunchParams(JSON.parse(previous[0].toString('utf8')))
    const oldConfig = previous[1] ? legacyObject(JSON.parse(previous[1].toString('utf8'))) : {}
    const mirror = { ...oldConfig, ...Object.fromEntries(Object.entries(flags).map(([key, flag]) => [key, key === 'skip_steam_init' || params.includes(flag)])) }
    const data = [params, mirror]
    const written: number[] = []
    try {
      for (let i = 0; i < targets.length; i++) {
        await writeFileAtomically(targets[i], JSON.stringify(data[i], null, 2))
        written.push(i)
      }
    } catch (error) {
      for (const i of written.reverse()) {
        try {
          if (previous[i] !== null) await writeFileAtomically(targets[i], previous[i]!)
          else await fs.remove(targets[i])
        } catch {
          const recovery = `${targets[i]}.${randomUUID()}.recovery`
          if (previous[i] !== null) await fs.writeFile(recovery, previous[i]!, { flag: 'wx' })
          throw new Error(`启动参数保存失败且回滚失败；${previous[i] !== null ? `原文件保存在 ${recovery}` : `请移除本次新建文件 ${targets[i]}`}`)
        }
      }
      throw error
    }
  })
  saving = work.catch(() => {})
  return work
}
