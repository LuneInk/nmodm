import { dialog, shell, type OpenDialogOptions, type BrowserWindow } from 'electron'
import { getPreferences, setPreferences, appLatest } from './utils/managerSettings'
import { Me3Manager } from './utils/me3Manager'
import { orderedMods } from './utils/modOrder'
import { getMe3ExecutablePath } from './utils/modManager'
import { requirements, bindRequirement } from './utils/profileBindings'
import {
  listProfiles,
  profileEditor,
  saveProfileEditor,
  compareProfiles,
  setProfileDirectory,
} from './utils/profileManager'
import { currentGameId } from './utils/gameContext'
import { ensureGameProfile, saveGameMods } from './utils/gameProfile'
import { getModsDir, getMe3ConfigTomlPath, hasManagedProfile } from './utils/paths'
import { saveModsWithDependencies, scanModsDirectory } from './utils/modManager'
import { assertRevision, inventoryStamp, modRevision } from './utils/modRevision'

export async function managerAction(window: BrowserWindow | null | undefined, args: unknown[]) {
  const [action, value, extra] = args
  const applyScale = (data: Awaited<ReturnType<typeof getPreferences>>) => {
    window?.webContents?.setZoomFactor?.(data.manager.zoom / 100)
    return data
  }
  switch (action) {
    case 'reveal-profile':
      shell.showItemInFolder(getMe3ConfigTomlPath())
      return true
    case 'settings':
      return applyScale(await getPreferences())
    case 'preferences':
      return applyScale(await setPreferences(value, extra))
    case 'settings-browse': {
      if (!['steamPath', 'me3Path', 'config'].includes(String(value))) throw Error('Unknown path')
      const options: OpenDialogOptions =
        value === 'steamPath'
          ? { properties: ['openDirectory'] }
          : {
              properties: ['openFile'],
              filters: [
                { name: value === 'config' ? 'TOML' : 'ME3', extensions: [value === 'config' ? 'toml' : 'exe'] },
              ],
            }
      const selected = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      if (selected.canceled || !selected.filePaths[0]) return null
      if (value === 'config') return setPreferences('launch', { config: selected.filePaths[0] }, true)
      if (value === 'me3Path')
        return setPreferences('manager', { me3Path: selected.filePaths[0], source: 'custom' }, true)
      return setPreferences('manager', { steamPath: selected.filePaths[0] }, true)
    }
    case 'app-latest':
      return appLatest()
    case 'app-release':
      await shell.openExternal('https://github.com/LuneInk/nmodm/releases')
      return true
    case 'me3-status': {
      const probe = await new Me3Manager().getMe3Status()
      const selected = await getMe3ExecutablePath(probe)
      const { fullExecutable, ...versions } = probe
      const source = (await getPreferences()).manager.source
      const version =
        source === 'custom' ? null : selected === fullExecutable ? probe.fullVersion : probe.portableVersion
      return { ...versions, selected, version }
    }
    case 'me3-versions':
      return new Me3Manager().listVersions()
    case 'me3-version': {
      if (!window || typeof value !== 'string') throw Error('Select a release')
      const result = await new Me3Manager().downloadMe3Portable(window, value)
      if (!result.success) throw Error(result.error)
      return setPreferences('manager', { source: 'portable' })
    }
    case 'requirements':
      return requirements(value)
    case 'bind':
      return bindRequirement(value, extra)
    case 'profile':
      return profileEditor(value)
    case 'profile-save':
    case 'profile-preview':
      return saveProfileEditor(value, extra, args[3], action === 'profile-preview')
    case 'profile-compare':
      return compareProfiles(value, extra)
    case 'profile-reset':
      return setProfileDirectory(value, null, extra)
    case 'profile-folder': {
      const options = {
        properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
      }
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      if (result.canceled || !result.filePaths[0]) return null
      return setProfileDirectory(value, result.filePaths[0], extra)
    }
    case 'inventory-stamp':
      return inventoryStamp()
    case 'inventory': {
      if (currentGameId() !== 'nightreign' || hasManagedProfile()) await ensureGameProfile()
      const revision = await modRevision()
      const entries = await scanModsDirectory()
      const stamp = await inventoryStamp()
      await assertRevision(revision)
      return {
        ...entries,
        revision,
        stamp,
        catalog: await listProfiles(),
        modsPath: getModsDir(),
        profilePath: getMe3ConfigTomlPath(),
      }
    }
    case 'inventory-save': {
      if (
        typeof value !== 'string' ||
        !extra ||
        typeof extra !== 'object' ||
        !('packages' in extra) ||
        !('natives' in extra) ||
        !Array.isArray(extra.packages) ||
        !Array.isArray(extra.natives)
      )
        throw Error('Invalid inventory')
      orderedMods(extra.packages)
      orderedMods(extra.natives)
      if (currentGameId() === 'nightreign' && !hasManagedProfile()) {
        if (!(await saveModsWithDependencies(extra.packages, extra.natives, value)))
          throw Error('Could not save Mod rules / 无法保存 Mod 规则')
      } else await saveGameMods(extra.packages, extra.natives, value)
      return { revision: await modRevision(), stamp: await inventoryStamp() }
    }
    default:
      throw Error('Unknown manager operation')
  }
}
