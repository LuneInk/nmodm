import { createModPathInspector } from './modPathAccess'
import * as fs from 'fs-extra'
import * as path from 'node:path'
import { gameDefinition, GameId } from '../../shared/games'
import { currentGameId } from './gameContext'
import { getMe3ConfigTomlPath, getGameWorkspaceDir, getModsDir } from './paths'
import { writeFileAtomically } from './configFiles'
import { getMe3ExecutablePath } from './modManager'
import { readGameModsState, ensureGameProfile } from './gameProfile'
import { launchArguments, startSteamIfRequested } from './managerSettings'
import { orderedMods } from './modOrder'
import { launchLogs } from './launchTracking'

export type GameLaunchMode = 'steam' | 'custom'
export async function getGameLaunchMode(): Promise<GameLaunchMode> {
  try {
    const mode = await fs.readJson(path.join(getGameWorkspaceDir(), 'launch-mode.json'))
    if (mode !== 'steam' && mode !== 'custom') throw new Error('Invalid saved launch mode')
    return mode
  } catch (error: any) { if (error.code === 'ENOENT') return 'steam'; throw error }
}
export async function setGameLaunchMode(mode: unknown): Promise<void> {
  if (mode !== 'steam' && mode !== 'custom') throw new Error('Invalid launch mode')
  await writeFileAtomically(path.join(getGameWorkspaceDir(), 'launch-mode.json'), JSON.stringify(mode))
}
export function buildGameLaunch(id: GameId, profile: string, executable: string | null, mode: unknown): string[] {
  const game = gameDefinition(id)
  if (mode !== 'steam' && mode !== 'custom') throw new Error('Unknown launch mode')
  if (mode === 'custom' && !executable) throw new Error(`Configure ${game.executable} first`)
  return ['launch', '--game', game.cliId, '-p', profile, ...(mode === 'custom' ? ['--exe', executable!, '--skip-steam-init'] : [])]
}
export async function launchGameProfile(executable: string | null, mode?: unknown, presetName?: string, options?: { env?: NodeJS.ProcessEnv; beforeLaunch?: () => Promise<void> }): Promise<void> {
  await launchLogs().start(currentGameId(), async () => {
    await ensureGameProfile()
    mode = mode === undefined ? await getGameLaunchMode() : mode
    const state = await readGameModsState()
    const profile = getMe3ConfigTomlPath()
    orderedMods(state.packages)
    orderedMods(state.natives)
    const args = await launchArguments(buildGameLaunch(currentGameId(), profile, executable, mode))
    if (mode === 'custom') {
      if (!executable || !path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== gameDefinition(currentGameId()).executable || !(await fs.stat(executable)).isFile()) throw new Error('Invalid game executable')
    }
    const inspect = await createModPathInspector()
    for (const item of [...state.packages.map(p => ({ ...p, entry: p.source, folder: true })), ...state.natives.map(n => ({ ...n, entry: n.path, folder: false }))]) {
      if (!item.enabled) continue
      const file = item.isExternal ? item.entry : path.join(getModsDir(), item.entry)
      const stat = await inspect(file)
      if (!stat && !item.folder && 'optional' in item && item.optional === true) continue
      if (!stat || (item.folder ? !stat.isDirectory() : !stat.isFile())) throw new Error(`Missing Mod: ${file}`)
    }
    const me3 = await getMe3ExecutablePath()
    if (!me3) throw new Error('Install ME3 from Tools first')
    if (mode === 'steam') await startSteamIfRequested()
    await options?.beforeLaunch?.()
    return { presetName, executable: me3, args, cwd: path.dirname(profile), env: options?.env }
  })
}
