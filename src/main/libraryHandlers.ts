import { app, dialog, shell, type BrowserWindow, type OpenDialogOptions } from 'electron'
import * as path from 'node:path'
import * as fs from 'fs-extra'
import { currentGameId } from './utils/gameContext'
import { launchArguments } from './utils/managerSettings'
import { gameDefinition } from '../shared/games'
import { exportBundle, importBundle, importDocument, type ImportChoice } from './utils/profileBundles'
import { communityCatalog, communityURL, importCommunity } from './utils/community'
import { askJob, currentJob, progress } from './utils/managerJobs'
import { modUsers } from './utils/modReferences'
import { getModConfig, listModFiles, modFilePath, saveModConfig } from './utils/modFiles'
import {
  type InstallPlan,
  installMod,
  looseAsset,
  renameInstalled,
  installedMods,
  downloads,
  removeInstalled,
  restoreInstalled,
  setDownloads,
  safeModName,
} from './utils/modLibrary'
import { discoverSteam, saveShortcuts, steamAccounts, steamRoot } from './utils/steamLibrary'
import { nexusSession, nexusAuth, nexusConnect, nexusLogout, nexusSignIn, nexusSlug } from './utils/nexusAccount'
import {
  linkSource,
  checkUpdates,
  trackManual,
  untrackManual,
  manualDownloads,
  type NexusRecord,
} from './utils/nexusTracking'
import { nexusId, nexusMods, nexusDetails, nexusFiles, fetchNexus } from './utils/nexusMods'
import { getProfile } from './utils/profileManager'
import { getMe3ExecutablePath } from './utils/modManager'
import { getGameLaunchMode, buildGameLaunch } from './utils/gameLaunch'
import { ensureGameProfile } from './utils/gameProfile'

export async function libraryAction(
  window: BrowserWindow | null | undefined,
  args: unknown[],
  executable: string | null,
  english: boolean
) {
  const [action, value, extra] = args
  const game = gameDefinition(currentGameId())
  const tr = (zh: string, en: string) => (english ? en : zh)
  const pick = async (options: OpenDialogOptions) => {
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return result.canceled ? undefined : result.filePaths[0]
  }
  const confirm = async (message: string, detail: string) => {
    if (currentJob()) return (await askJob(message, detail, [tr('确认', 'Confirm')], true)) === 0
    const options = {
      type: 'question' as const,
      title: 'Nmodm · ' + game.name,
      message,
      detail,
      buttons: [tr('取消', 'Cancel'), tr('确认', 'Confirm')],
      defaultId: 0,
      cancelId: 0,
    }
    const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
    return result.response === 1
  }
  const resources = app.isPackaged ? process.resourcesPath : undefined
  const choices = currentJob()
    ? {
        choose: async (names: string[]) =>
          askJob(
            tr('选择一个版本', 'Choose a variant'),
            tr('只安装所选目录。', 'Only the selected folder will be installed.'),
            names
          ),
        merge: async (names: string[]) => {
          const result = await askJob(
            tr('沿用已有设置？', 'Keep existing settings?'),
            names.join('\n') +
              '\n' +
              tr(
                '沿用新旧配置中的同名项。完整旧文件会保留在备份中。',
                'Retain shared settings. Original files stay in the backup.'
              ),
            [tr('沿用设置', 'Keep settings'), tr('用新版默认值', 'Use new defaults')]
          )
          if (result < 0) throw Error(tr('已取消', 'Cancelled'))
          return result === 0
        },
      }
    : {}
  const users = (names?: string[]) =>
    names?.length ? tr('受影响的配置和预设 · ', 'Affected profiles and presets · ') + names.join(', ') : ''
  const confirmInstall = (plan: InstallPlan) =>
    confirm(
      (plan.replaces
        ? tr('备份并替换整个同名目录', 'Back up and replace the entire folder')
        : tr('安装到当前游戏', 'Install for this game')) +
        ' · ' +
        plan.name,
      [
        plan.source,
        ...plan.dlls.slice(0, 6),
        users(plan.references),
        tr(
          '仅安装可信来源的文件。请在 Mod 管理中核对并保存。',
          'Install only trusted files. Review and save in Mods.'
        ),
      ].join('\n')
    )
  const importChoice: ImportChoice = async (plan) => {
    const title = tr('导入配置 · ', 'Import profile · ') + plan.name
    const detail = [
      plan.packages + ' Mod · ' + plan.natives + ' DLL · ' + plan.unresolved + tr(' 个待匹配', ' unresolved'),
      plan.bundled && tr('文件将解到独立的 Mod 目录。', 'Assets will use an isolated Mods directory.'),
      plan.online &&
        tr('此配置含联网设置，请检查后再启动。', 'This profile requests online play. Review it before launching.'),
      plan.script &&
        tr(
          '附带安装脚本，已跳过。部分功能可能需要手动配置。',
          'Installation script skipped. Some setup may be incomplete.'
        ),
      tr(
        '两种导入都会新建配置，保留当前方案。仅导入可信来源。',
        'Both options create a new profile. The current one stays unchanged. Only import trusted sources.'
      ),
    ]
      .filter(Boolean)
      .join('\n')
    if (!currentJob()) return (await confirm(title, detail)) ? 'new' : null
    const choice = await askJob(title, detail, [
      tr('单独导入', 'Import separately'),
      tr('合并当前配置', 'Merge with current'),
    ])
    return choice === 0 ? 'new' : choice === 1 ? 'merge' : null
  }
  const importProfile = (file: string) => importDocument(file, path.parse(file).name, importChoice, true)
  switch (action) {
    case 'community':
      return communityCatalog(value === true)
    case 'community-open':
      await shell.openExternal(communityURL)
      return true
    case 'community-import':
      return importCommunity(value, extra, importChoice)
    case 'profile-import': {
      const source =
        value === undefined || value === null
          ? await pick({
              properties: ['openFile'],
              filters: [{ name: 'ME3', extensions: ['me3', 'toml', 'zip', '7z', 'rar'] }],
            })
          : value
      if (!source) return null
      if (typeof source !== 'string') throw Error('Invalid import')
      if (value && !(await confirm(tr('读取所选配置？', 'Read selected profile?'), source))) return null
      return importBundle(source, importChoice, resources)
    }
    case 'profile-pack': {
      const item = await getProfile(value)
      const options = {
        defaultPath: (item.name || game.id).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') + '.zip',
        filters: [{ name: 'ZIP', extensions: ['zip'] }],
      }
      const destination = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options)
      if (destination.canceled || !destination.filePath) return null
      return exportBundle(value, destination.filePath, extra === 'v2', (plan) =>
        confirm(
          tr('导出配置和资源？', 'Export profile with assets?'),
          [
            plan.target,
            plan.files + tr(' 个文件', ' files') + ' · ' + (plan.bytes / 1048576).toFixed(1) + ' MiB',
            tr(
              '请检查配置中的个人信息及资源再分发许可。',
              'Review personal data in settings and redistribution permissions.'
            ),
            plan.skipped.length
              ? tr('外部或缺失文件不随包导出 · ', 'External or missing items omitted · ') + plan.skipped.join(', ')
              : '',
          ]
            .filter(Boolean)
            .join('\n')
        )
      )
    }
    case 'files':
      return listModFiles(await modFilePath(safeModName(value), true))
    case 'config':
      return getModConfig(value)
    case 'config-save':
      return saveModConfig(value, extra, args[3])
    case 'show': {
      const target = await modFilePath(value, extra === 'folder')
      if (extra === 'folder') {
        const error = await shell.openPath(target)
        if (error) throw Error(error)
      } else shell.showItemInFolder(target)
      return true
    }
    case 'rename': {
      const old = safeModName(value),
        next = safeModName(extra)
      if (
        !(await confirm(
          tr('重命名文件夹并更新引用？', 'Rename folder and update references?'),
          old + ' → ' + next + '\n' + users(await modUsers(old))
        ))
      )
        return null
      progress('commit', old)
      return renameInstalled(old, next)
    }
    case 'discover':
      return discoverSteam(await steamRoot())
    case 'list':
      return installedMods()
    case 'downloads':
      return downloads()
    case 'watch': {
      const folder = await pick({ properties: ['openDirectory'], defaultPath: app.getPath('downloads') })
      if (!folder) return null
      await setDownloads(folder)
      return downloads()
    }
    case 'stop':
      await setDownloads(null)
      return downloads()
    case 'remove': {
      const name = safeModName(value)
      if (
        !(await confirm(
          tr('卸载并保留备份？', 'Uninstall and keep a backup?'),
          name +
            '\n' +
            users(await modUsers(name)) +
            '\n' +
            tr('其他配置和预设可能仍会引用此目录。', 'Other profiles and presets may still use this folder.')
        ))
      )
        return null
      if (game.id !== 'nightreign') await ensureGameProfile()
      progress('commit', name)
      await removeInstalled(name)
      return true
    }
    case 'restore': {
      const name = safeModName(extra)
      if (
        !(await confirm(
          tr('还原此备份？', 'Restore this backup?'),
          name + '\n' + tr('当前版本将另存为备份。', 'The current version will be backed up.')
        ))
      )
        return null
      progress('commit', name)
      await restoreInstalled(value, name)
      return true
    }
    case 'pick-many': {
      const options: OpenDialogOptions = {
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: 'Mods',
            extensions: [
              'zip',
              '7z',
              'rar',
              'dll',
              'me3',
              'toml',
              'bin',
              'dcx',
              'pak',
              'bnd',
              'bhd',
              'bdt',
              'emevd',
              'tpf',
              'hkx',
            ],
          },
        ],
      }
      const choice = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      return choice.canceled ? [] : choice.filePaths
    }
    case 'bundle': {
      if (
        !Array.isArray(value) ||
        !value.length ||
        value.length > 500 ||
        !value.every((item) => typeof item === 'string' && looseAsset(item))
      )
        throw Error('Select loose Mod files')
      const name = safeModName(extra)
      if (!(await confirm(tr('将文件合并为一个 Mod？', 'Group files into one Mod?'), value.join('\n')))) return null
      return installMod(value[0], undefined, confirmInstall, resources, {
        ...choices,
        group: value,
        suggestedName: name,
      })
    }
    case 'drop':
    case 'file':
    case 'folder':
    case 'download': {
      let source: string | undefined
      let linked: (NexusRecord & { filename: string }) | undefined
      if (action === 'drop') {
        if (typeof value !== 'string') throw Error('Drop a local file in the desktop app')
        source = value
        if (!(await confirm(tr('读取所选 Mod？', 'Read selected Mod?'), source))) return null
      } else if (action === 'download') {
        const files = await downloads()
        if (!files.folder || typeof value !== 'string' || !files.files.some((f) => f.name === value))
          throw Error('Download missing')
        source = path.join(files.folder, value)
        linked = files.files.find((f) => f.name === value)?.nexus
      } else {
        source = await pick(
          action === 'folder'
            ? { properties: ['openDirectory'] }
            : { properties: ['openFile'], filters: [{ name: 'Mod', extensions: ['zip', '7z', 'rar', 'dll'] }] }
        )
      }
      if (!source) return null
      const override = extra === undefined || extra === null ? undefined : safeModName(extra)
      const result = await installMod(source, override, confirmInstall, resources, {
        ...choices,
        nexus: linked,
        importProfile,
      })
      if (result && linked) await untrackManual(linked.filename)
      return result
    }
    case 'nexus-session':
      return { user: await nexusSession(), sso: !!nexusSlug() }
    case 'nexus-connect':
      return nexusConnect(value, extra)
    case 'nexus-logout':
      return nexusLogout()
    case 'nexus-sso':
      return nexusSignIn(value === true)
    case 'nexus-key':
      await shell.openExternal('https://www.nexusmods.com/users/myaccount?tab=api')
      return true
    case 'nexus-link':
      return linkSource(safeModName(value), extra, args[3])
    case 'nexus-details':
      return nexusDetails(game.nexus, value, await nexusAuth(extra))
    case 'nexus-check': {
      const installed = (await installedMods()).installed
      const targets = value ? installed.filter((m) => m.name === value) : installed
      return checkUpdates(targets, await nexusAuth(), extra === true)
    }
    case 'pending':
      return manualDownloads()
    case 'forget-download': {
      if (typeof value !== 'string') throw Error('Invalid download')
      await untrackManual(value)
      return true
    }
    case 'nexus-manual': {
      const id = nexusId(value, game.nexus)
      const item = (await nexusFiles(game.nexus, id, await nexusAuth())).find((row) => row.id === extra)
      if (!item) throw Error('Unknown Nexus file')
      if (!(await downloads()).folder)
        throw Error(tr('请先选择下载监控目录', 'Choose a watched download folder first'))
      await shell.openExternal(
        'https://www.nexusmods.com/' + game.nexus + '/mods/' + id + '?tab=files&file_id=' + item.id
      )
      await trackManual(id, item)
      return item
    }
    case 'nexus-open': {
      const base = 'https://www.nexusmods.com/' + game.nexus
      const url = value ? base + '/mods/' + nexusId(value, game.nexus) + '?tab=files' : base + '/mods/'
      await shell.openExternal(url)
      return true
    }
    case 'nexus':
      return nexusMods(game.nexus, value, await nexusAuth(extra))
    case 'nexus-files':
      return nexusFiles(game.nexus, value, await nexusAuth(extra))
    case 'nexus-install': {
      const target = args[4] ? safeModName(args[4]) : undefined
      const id = nexusId(value, game.nexus)
      const key = await nexusAuth(extra)
      const file = (await nexusFiles(game.nexus, id, key)).find((item) => item.id === args[3])
      if (!file) throw Error('Unknown Nexus file')
      if (!(await confirm(tr('从 Nexus Mods 下载？', 'Download from Nexus Mods?'), file.name))) return null
      return fetchNexus(game.nexus, id, key, file, (source) =>
        installMod(source, target, confirmInstall, resources, {
          ...choices,
          importProfile,
          nexus: { id, domain: game.nexus, fileId: file.id, filename: file.name, version: file.version || '' },
        })
      )
    }
    case 'accounts':
      return steamAccounts(await steamRoot())
    case 'shortcut': {
      const profile = await getProfile(value)
      if (!(await fs.pathExists(profile.path))) throw Error(tr('请先保存配置', 'Save the profile first'))
      const me3 = await getMe3ExecutablePath()
      if (!me3) throw Error(tr('请先安装 ME3', 'Install ME3 first'))
      const mode = game.id === 'nightreign' ? 'custom' : await getGameLaunchMode()
      const launch = await launchArguments(buildGameLaunch(game.id, profile.path, executable, mode))
      const root = await steamRoot()
      const folders: string[] = []
      if (Array.isArray(extra)) {
        const available = await steamAccounts(root)
        if (!extra.length || !extra.every((id) => typeof id === 'string' && available.includes(id)))
          throw Error('Select available Steam accounts')
        for (const id of extra) folders.push(path.join(root, 'userdata', id))
      } else {
        const folder = await pick({
          properties: ['openDirectory'],
          defaultPath: path.join(root, 'userdata'),
          title: tr(
            '选择 Steam userdata 下的数字账号目录',
            'Select a numeric Steam account folder inside userdata'
          ),
        })
        if (!folder) return null
        folders.push(folder)
      }
      const name = 'Nmodm · ' + game.name + ' · ' + (profile.name || 'Default')
      if (
        !(await confirm(
          tr('添加 Steam 快捷方式？请先完全退出 Steam。', 'Add Steam shortcut? Exit Steam first.'),
          [
            ...folders,
            name,
            me3,
            ...launch,
            tr(
              '直接运行 ME3，不执行管理器的备份和联机操作。',
              'Starts ME3 directly, without manager backups or co-op setup.'
            ),
          ].join('\n')
        ))
      )
        return null
      progress('commit', name)
      return (await saveShortcuts(folders, {
        name,
        executable: me3,
        args: launch,
        cwd: path.dirname(profile.path),
        profileKey: game.id + '/' + profile.id,
      }))
        ? 'created'
        : 'duplicate'
    }
    default:
      throw Error('Unsupported library action')
  }
}
