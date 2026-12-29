import * as fs from 'fs-extra'
import * as path from 'path'
import { getEslDir, getOnlineFixDir } from './paths'
import { ensureOnlineFixResources } from './onlineFixResources'
import { installToolArchive } from './toolArchive'
import { ESL_REQUIRED_FILES, validateEslStructure } from './eslManager'
import { replaceFiles, withDataLock } from './fileTransaction'

const USER_FILES = ['configs.user.ini', 'configs.main.ini', 'configs.overlay.ini', 'custom_broadcasts.txt'].map(name => 'steam_settings/' + name)

export async function deployEsl(): Promise<{ success: boolean; error?: string }> {
  return withDataLock(async () => {
    const available = await ensureOnlineFixResources(['esl2.zip'])
    if (!available.success) return available
    const esl = getEslDir()
    const result = await installToolArchive(path.join(getOnlineFixDir(), 'esl2.zip'), esl,
      [...ESL_REQUIRED_FILES, 'steamclient.dll', 'ColdClientLoader.ini', 'unsteam.ini'], 'ESL', false, {
        preservePaths: USER_FILES,
        prepare: async source => {
          if (!validateEslStructure(source).valid) throw Error('ESL 资源结构无效')
          // The old deploy handler extracted into ESL/ESL. Recover settings without deleting it.
          for (const rel of USER_FILES) {
            const legacy = path.join(esl, 'ESL', rel)
            if (!(await fs.pathExists(path.join(esl, rel))) && await fs.pathExists(legacy)) {
              const stat = await fs.lstat(legacy)
              if (!stat.isFile() || stat.isSymbolicLink()) throw Error('旧 ESL 配置不是普通文件: ' + rel)
              await fs.copyFile(legacy, path.join(source, rel))
            }
          }
          const broadcasts = 'steam_settings/custom_broadcasts.txt'
          if (!(await fs.pathExists(path.join(esl, broadcasts))) && !(await fs.pathExists(path.join(esl, 'ESL', broadcasts)))) {
            await fs.outputFile(path.join(source, broadcasts), '# Optional additional LAN peers, one IP per line.\n')
          }
        },
      })
    if (!result.success) return result
    await fs.writeFile(path.join(esl, '.esl_extracted'), new Date().toISOString(), 'utf8')
    return { success: true }
  })
}

/** Mode 2 initializes the Steamclient environment without reopening the manager.
 * ColdClientLoader requires this mode's executable to be named steam.exe.
 * https://github.com/Detanup01/gbe_fork/blob/master/tools/steamclient_loader/win/ColdClientLoader.ini
 */
export async function prepareEslLaunch(game: string) {
  if (!path.isAbsolute(game) || /[\r\n\0]/.test(game) || !(await fs.stat(game)).isFile()) throw Error('请先配置有效的游戏路径')
  const esl = getEslDir()
  const integrity = validateEslStructure(esl)
  if (!integrity.valid) throw Error('请先部署 ESL 环境: ' + integrity.missing.join(', '))
  const loader = path.join(esl, 'steamclient_loader.exe')
  if (!(await fs.stat(path.join(esl, 'steamclient.dll'))).isFile()) throw Error('ESL 缺少 steamclient.dll，请重新部署')
  const executable = path.join(esl, 'steam.exe')
  const config = [
    '[SteamClient]', `Exe=${game}`, `ExeRunDir=${path.dirname(game)}`, 'ExeCommandLine=', 'AppId=2622380',
    'SteamClientDll=steamclient.dll', 'SteamClient64Dll=steamclient64.dll', '',
    '[Injection]', 'ForceInjectSteamClient=0', 'ForceInjectGameOverlayRenderer=0', 'DllsToInjectFolder=',
    'IgnoreInjectionError=0', 'IgnoreLoaderArchDifference=0', '', '[Persistence]', 'Mode=2', '', '[Debug]', 'ResumeByDebugger=0', '',
  ].join('\r\n')
  const unsteam = (await fs.readFile(path.join(esl, 'unsteam.ini'), 'utf8')).replace(/^exe_file=[^\r\n]*/m, () => `exe_file=${game}`)
  const loaderBytes = await fs.readFile(loader)
  await withDataLock(() => replaceFiles([
    { file: executable, data: loaderBytes },
    { file: path.join(esl, 'ColdClientLoader.ini'), data: config },
    { file: path.join(esl, 'unsteam.ini'), data: unsteam },
  ]))
  return { executable, args: [] as string[], cwd: esl }
}
