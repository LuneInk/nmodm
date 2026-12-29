import { stringify } from 'smol-toml'
import { launchDefaults, managerDefaults, type LaunchSettings } from '../../shared/managerSettings'
import { version as appVersion } from '../../../package.json'
import { presetMatchesActiveProfile, type PresetDraft } from '../../shared/gamePresets'
import { GAME_METHOD_CHANNELS } from '../../shared/gameApi'
import {
  allGameIds,
  checkedCustomGames,
  customGame,
  registerGames,
  type GameId,
  defaultInstallations,
  gameDefinition,
  type GameRegistryData,
} from '../../shared/games'
import type { ProfileDetail, ProfileSummary, ProfileOptions } from '../../shared/profiles'
import type { ElectronAPI, LaunchPreset, ModItem, NativeItem } from './types'

const noopUnsubscribe = () => {}
const presetLists = new Map<string, any[]>()

const browserGames: GameRegistryData = {
  version: 1,
  activeGameId: 'elden-ring',
  installations: defaultInstallations(),
}
interface PreviewProfile {
  id: string
  name: string
  mods: PresetDraft['state']['packages']
  natives: PresetDraft['state']['natives']
  options?: ProfileOptions
}
interface PreviewGameState {
  mods: any[]
  natives: any[]
  inventoryMods: any[]
  inventoryNatives: any[]
  mode: string
  activeProfileId: string
  profiles: PreviewProfile[]
}
const eldenRingPreviewMods = ['A', 'B', 'C'].map((name) => ({
  id: `Preview Mod ${name}`,
  source: `Preview Mod ${name}`,
  enabled: false,
  isExternal: false,
}))
const eldenRingPreviewNatives = [{ path: 'Preview/sample.dll', enabled: false, isExternal: false }]
const emptyPreviewGame = (): PreviewGameState => ({
  mods: [],
  natives: [],
  inventoryMods: [],
  inventoryNatives: [],
  mode: 'steam',
  activeProfileId: 'default',
  profiles: [{ id: 'default', name: '', mods: [], natives: [] }],
})
const mockGameStates: Record<string, PreviewGameState> = {
  nightreign: emptyPreviewGame(),
  'elden-ring': {
    mods: structuredClone(eldenRingPreviewMods),
    natives: structuredClone(eldenRingPreviewNatives),
    inventoryMods: structuredClone(eldenRingPreviewMods),
    inventoryNatives: structuredClone(eldenRingPreviewNatives),
    mode: 'steam',
    activeProfileId: 'default',
    profiles: [
      {
        id: 'default',
        name: '',
        mods: structuredClone(eldenRingPreviewMods),
        natives: structuredClone(eldenRingPreviewNatives),
      },
    ],
  },
}
for (const id of allGameIds) mockGameStates[id] ??= structuredClone(mockGameStates.nightreign)
// Memory only. The preview must never imply that a game ran or a file was written.
const browserSettings = { ...managerDefaults }
const browserLaunch = new Map<GameId, LaunchSettings>()
const nightPresets = new Map<string, LaunchPreset>()
const ok = (data: unknown) => ({ success: true, data: structuredClone(data) })
const desktopOnly = { success: false, error: 'Desktop only · 请使用桌面版' }
function previewCatalog(action: unknown, value: unknown) {
  if (action === 'modes')
    return ok(
      Object.fromEntries(
        Object.entries(mockGameStates).map(([id, game]) => [id, id === 'nightreign' ? 'custom' : game.mode])
      )
    )
  if (action === 'add') {
    const game = customGame(value, 'custom-' + crypto.randomUUID())
    const next = checkedCustomGames([...(browserGames.customGames || []), game])
    browserGames.customGames = next
    browserGames.installations[game.id] = { executablePath: null }
    browserGames.visibleGames = [...(browserGames.visibleGames || allGameIds), game.id]
    mockGameStates[game.id] = emptyPreviewGame()
  } else if (
    action === 'remove' &&
    typeof value === 'string' &&
    value.startsWith('custom-') &&
    value !== browserGames.activeGameId
  ) {
    browserGames.customGames = browserGames.customGames?.filter((item) => item.id !== value)
    browserGames.visibleGames = browserGames.visibleGames?.filter((id) => id !== value)
    delete browserGames.installations[value as GameId]
    delete mockGameStates[value]
  } else if (action === 'restore') delete browserGames.visibleGames
  else return desktopOnly
  registerGames(browserGames.customGames)
  return ok(browserGames)
}

const mockApi: ElectronAPI = {
  minimize: () => {},
  maximize: () => {},
  close: () => {},

  invokeGame: async (id, channel, args) => {
    if (browserGames.activeGameId !== id) return { success: false, error: 'Game changed' }
    const previewPresets = presetLists.get(id) || []
    presetLists.set(id, previewPresets)
    if (channel === 'game:cover') {
      if (!['read', 'retry', 'thumbnail'].includes(String(args[0]))) return desktopOnly
      const target = args[0] === 'thumbnail' ? args[1] : id
      if (!allGameIds.some((known) => known === target)) return desktopOnly
      return ok(null)
    }
    if (channel === 'game:catalog') return previewCatalog(args[0], args[1])
    if (channel === 'game:job') return desktopOnly
    if (channel === 'game:arrange') {
      browserGames.visibleGames = args[0] as GameRegistryData['visibleGames']
      return { success: true, data: structuredClone(browserGames) }
    }
    if (channel === 'game:library') {
      if (args[0] === 'pending') return ok([])
      if (args[0] === 'nexus-session') return ok({ user: null, sso: false })
      if (args[0] === 'discover') return { success: true, data: {} }
      if (args[0] === 'list')
        return {
          success: true,
          data: {
            installed: mockGameStates[id].inventoryMods.map((item) => ({ name: item.id, kind: 'folder' })),
            backups: [],
          },
        }
      if (args[0] === 'downloads') return { success: true, data: { folder: null, files: [] } }
      return { success: false, error: 'Desktop only' }
    }
    const data = mockGameStates[id]
    const activeProfile = () => data.profiles.find((profile) => profile.id === data.activeProfileId)!
    const mergeInventory = (inventory: any[], saved: any[], key: 'id' | 'path') => {
      const savedByKey = new Map(saved.map((item) => [item[key], item]))
      const combined = [...saved, ...inventory.filter((item) => !savedByKey.has(item[key]))]
      return combined.map((item) => ({
        ...item,
        ...(savedByKey.get(item[key]) || {}),
        enabled: !!savedByKey.get(item[key])?.enabled,
      }))
    }
    const refreshActiveState = () => {
      const profile = activeProfile()
      data.mods = mergeInventory(data.inventoryMods, profile.mods, 'id')
      data.natives = mergeInventory(data.inventoryNatives, profile.natives, 'path')
    }
    const rememberInventory = (items: any[], inventory: any[], key: 'id' | 'path') => {
      for (const item of items) {
        const index = inventory.findIndex((candidate) => candidate[key] === item[key])
        const discovery: Record<string, unknown> = { enabled: false }
        for (const field of ['id', 'name', 'source', 'path', 'isExternal', 'missing']) {
          if (item[field] !== undefined) discovery[field] = item[field]
        }
        if (index < 0) inventory.push(discovery)
        else {
          const previous: Record<string, unknown> = { enabled: false }
          for (const field of ['id', 'name', 'source', 'path', 'isExternal', 'missing']) {
            if (inventory[index][field] !== undefined) previous[field] = inventory[index][field]
          }
          inventory[index] = { ...previous, ...discovery }
        }
      }
    }
    const saveActiveState = (mods: any[], natives: any[]) => {
      rememberInventory(mods, data.inventoryMods, 'id')
      rememberInventory(natives, data.inventoryNatives, 'path')
      const profile = activeProfile()
      profile.mods = structuredClone(mods)
      profile.natives = structuredClone(natives)
      refreshActiveState()
    }
    const profilePath = (profileId: string) =>
      `D:/Nmodm/Games/${id}/${profileId === 'default' ? gameDefinition(id).profileFile || 'default.me3' : `profiles/${profileId}.me3`}`
    const modsPath = `D:/Nmodm/Games/${id}/${gameDefinition(id).modsDir || 'Mods'}`
    const findProfile = (profileId: unknown): PreviewProfile | null =>
      data.profiles.find((profile) => profile.id === profileId) || null
    const summary = (profile: PreviewProfile): ProfileSummary => ({
      id: profile.id,
      name: profile.name,
      path: profilePath(profile.id),
      active: data.activeProfileId === profile.id,
    })
    const profileContent = (profile: PreviewProfile) =>
      stringify({
        profileVersion: 'v1',
        start_online: false,
        ...profile.options,
        supports: profile.options?.supports || [{ game: gameDefinition(id).profileGame }],
        packages: profile.mods.filter((p) => p.enabled).map((p) => ({ id: p.id, path: p.source })),
        natives: profile.natives
          .filter((n) => n.enabled)
          .map((n) => ({ path: n.path, optional: n.optional ?? false })),
      })
    const revision = (profile: PreviewProfile) =>
      JSON.stringify([profile.id, profile.options, profile.mods, profile.natives])
    if (channel === 'game:manager') {
      const [action, value, extra, patch] = args
      const launch = browserLaunch.get(id) || { ...launchDefaults }
      if (action === 'preferences') {
        if (value === 'manager') Object.assign(browserSettings, extra)
        if (value === 'launch') browserLaunch.set(id, Object.assign(launch, extra))
      }
      if (action === 'settings' || action === 'preferences') return ok({ manager: browserSettings, launch })
      if (action === 'me3-status') return ok({ ...(await mockApi.getMe3Status()), selected: null, version: null })
      if (action === 'inventory-stamp') return ok(revision(activeProfile()))
      if (action === 'inventory') {
        refreshActiveState()
        const rev = revision(activeProfile())
        return ok({
          packages: data.mods,
          natives: data.natives,
          revision: rev,
          stamp: rev,
          catalog: { activeId: data.activeProfileId, profiles: data.profiles.map(summary) },
          modsPath,
          profilePath: profilePath(data.activeProfileId),
        })
      }
      if (action === 'inventory-save') {
        if (value !== revision(activeProfile())) return { success: false, error: 'Stale preview revision' }
        const draft = extra as { packages: ModItem[]; natives: NativeItem[] }
        saveActiveState(draft.packages, draft.natives)
        const rev = revision(activeProfile())
        return ok({ revision: rev, stamp: rev })
      }
      const profile = findProfile(value)
      if (!profile) return desktopOnly
      if (action === 'requirements') return ok({ version: revision(profile), rows: [], packages: [], natives: [] })
      if (action === 'profile-compare') {
        const other = findProfile(extra)
        if (!other) return desktopOnly
        const rows = []
        for (const key of ['mods', 'natives', 'options'] as const) {
          const section = key === 'mods' ? 'packages' : key === 'options' ? 'settings' : 'natives'
          const left = JSON.stringify(profile[key]),
            right = JSON.stringify(other[key])
          if (left !== right) rows.push({ section, key: section, left, right })
        }
        return ok(rows)
      }
      const next = structuredClone(profile)
      if (action === 'profile-preview' || action === 'profile-save') {
        if (extra !== revision(profile) || profile.id === 'default')
          return { success: false, error: 'Cannot edit this revision' }
        if (typeof patch === 'string') return desktopOnly
        next.options = { ...next.options, ...(patch as ProfileOptions) }
        for (const key of Object.keys(next.options) as Array<keyof ProfileOptions>)
          if (next.options[key] == null) delete next.options[key]
        if (action === 'profile-save') Object.assign(profile, next)
      } else if (action !== 'profile') return desktopOnly
      return ok({
        ...summary(next),
        defaultMods: modsPath,
        content: profileContent(next),
        options: { start_online: false, supports: [{ game: gameDefinition(id).profileGame }], ...next.options },
        version: revision(next),
      })
    }
    if (channel.startsWith('game:profiles-')) {
      const validName = (value: unknown) => {
        const name = typeof value === 'string' ? value.trim() : ''
        if (!name || name.length > 80) throw new Error('Profile name must contain 1–80 characters')
        return name
      }
      if (channel === 'game:profiles-list') {
        const profiles = data.profiles.map(summary)
        return { success: true, data: { activeId: data.activeProfileId, profiles } }
      }
      if (channel === 'game:profiles-import' || channel === 'game:profiles-export') {
        return { success: false, error: 'Profile file dialogs are unavailable in browser preview' }
      }
      if (channel === 'game:profiles-create') {
        const profile = { id: crypto.randomUUID(), name: validName(args[0]), mods: [], natives: [] }
        data.profiles.push(profile)
        return { success: true, data: summary(profile) }
      }
      if (channel === 'game:profiles-copy') {
        const source = findProfile(args[0])
        if (!source) return { success: false, error: 'Profile not found' }
        const profile = {
          id: crypto.randomUUID(),
          name: validName(args[1]),
          ...structuredClone({ mods: source.mods, natives: source.natives, options: source.options }),
        }
        data.profiles.push(profile)
        return { success: true, data: summary(profile) }
      }
      const profile = findProfile(args[0])
      if (!profile) return { success: false, error: 'Profile not found' }
      if (channel === 'game:profiles-read')
        return {
          success: true,
          data: { ...summary(profile), content: profileContent(profile) } satisfies ProfileDetail,
        }
      if (channel === 'game:profiles-rename') {
        if (profile.id === 'default') return { success: false, error: 'The default Profile cannot be renamed' }
        profile.name = validName(args[1])
        return { success: true }
      }
      if (channel === 'game:profiles-delete') {
        if (profile.id === 'default' || profile.id === data.activeProfileId)
          return { success: false, error: 'The default or active Profile cannot be deleted' }
        data.profiles = data.profiles.filter((item) => item.id !== profile.id)
        return { success: true }
      }
      if (channel === 'game:profiles-activate') {
        data.activeProfileId = profile.id
        refreshActiveState()
        return { success: true }
      }
      return { success: false, error: 'Unsupported preview Profile operation' }
    }
    if (channel.startsWith('game:presets-')) {
      if (channel === 'game:presets-editor') {
        const saved = args[0] == null ? null : previewPresets.find((p) => p.id === args[0])
        if (args[0] != null && !saved) return { success: false, error: 'Preset not found' }
        return {
          success: true,
          data: {
            id: saved?.id || null,
            name: saved?.name || '',
            description: saved?.description || '',
            matchesActiveProfile:
              !!saved &&
              presetMatchesActiveProfile(saved.state, {
                packages: activeProfile().mods,
                natives: activeProfile().natives,
              }),
            state: saved
              ? structuredClone(saved.state)
              : {
                  packages: data.mods.map((p) => ({ ...p, enabled: false })),
                  natives: data.natives.map((n) => ({ ...n, enabled: false })),
                },
          },
        }
      }
      if (channel === 'game:presets-write') {
        const input = structuredClone(args[0]) as any
        const saved = input.id ? previewPresets.find((p) => p.id === input.id) : null
        const value = {
          ...input,
          id: input.id || crypto.randomUUID(),
          createdAt: saved?.createdAt || new Date().toISOString(),
          packages: input.state.packages.filter((p: any) => p.enabled).length,
          natives: input.state.natives.filter((p: any) => p.enabled).length,
        }
        if (saved) Object.assign(saved, value)
        else previewPresets.push(value)
        return { success: true, data: value }
      }
      if (channel === 'game:presets-list') return { success: true, data: structuredClone(previewPresets) }
      if (channel === 'game:presets-save') {
        const preset = {
          id: crypto.randomUUID(),
          name: String(args[0]),
          createdAt: new Date().toISOString(),
          packages: data.mods.filter((p) => p.enabled).length,
          natives: data.natives.filter((p) => p.enabled).length,
          state: { packages: structuredClone(data.mods), natives: structuredClone(data.natives) },
        }
        previewPresets.push(preset)
        return { success: true, data: preset }
      }
      const index = previewPresets.findIndex((p) => p.id === args[0])
      if (index < 0) return { success: false, error: 'Preset not found' }
      if (channel === 'game:presets-delete') previewPresets.splice(index, 1)
      else
        saveActiveState(
          structuredClone(previewPresets[index].state.packages),
          structuredClone(previewPresets[index].state.natives)
        )
      return channel === 'game:presets-launch'
        ? { success: false, error: 'Game launch is unavailable in browser preview' }
        : { success: true }
    }
    if (channel === 'game:workspace') {
      const active = data.profiles.find((profile) => profile.id === data.activeProfileId)
      const managedProfile = data.activeProfileId !== 'default'
      return {
        success: true,
        data: {
          modsPath: `D:/Nmodm/Games/${id}/Mods`,
          profilePath: `D:/Nmodm/Games/${id}/${managedProfile ? `profiles/${data.activeProfileId}` : 'default'}.me3`,
          profileName: active?.name || '',
          managedProfile,
          launchMode: id === 'nightreign' && managedProfile ? 'custom' : data.mode,
        },
      }
    }
    if (channel === 'game:set-mode') {
      data.mode = String(args[0])
      return { success: true }
    }
    if (channel === 'game:launch' || channel === 'game:open-mods')
      return { success: false, error: 'Unavailable in browser preview' }
    if (channel === 'mods:scan') {
      refreshActiveState()
      return { success: true, mods: structuredClone(data.mods) }
    }
    if (channel === 'mods:scan-natives') {
      refreshActiveState()
      return { success: true, natives: structuredClone(data.natives) }
    }
    if (channel === 'mods:save-config') {
      const value = args[0] as any
      saveActiveState(value.mods, value.natives)
      return { success: true }
    }
    if (channel === 'mods:clear-config') {
      refreshActiveState()
      saveActiveState(
        data.mods.map((p) => ({ ...p, enabled: false })),
        data.natives.map((n) => ({ ...n, enabled: false }))
      )
      return { success: true }
    }
    if (channel === 'mods:preview-config') return { content: profileContent(activeProfile()) }
    const method = Object.entries(GAME_METHOD_CHANNELS).find(([, value]) => value === channel)?.[0]
    if (!method) return { success: false, error: 'Unsupported preview operation' }
    return (mockApi[method as keyof ElectronAPI] as (...args: unknown[]) => unknown)(...args)
  },
  // Explicit browser-only fixture for console QA; never represents a real launch.
  getLaunchLog: async (id, cursor) => {
    if (new URLSearchParams(location.search).get('console') !== 'demo') return { success: true, data: null }
    const runId = `preview-${id}`
    const text =
      `[Nmodm] PREVIEW ONLY: ${id}\n` +
      Array.from({ length: 40 }, (_, i) => `INFO Preview output ${i + 1}`).join('\n') +
      '\nWARN Preview warning\nERROR Preview failure\n'
    const bytes = new TextEncoder().encode(text)
    return {
      success: true,
      data: {
        runId,
        gameId: id,
        state: 'failed',
        startedAt: '2026-09-07T10:00:00Z',
        endedAt: '2026-09-07T10:00:01Z',
        exitCode: 1,
        error: null,
        logPath: 'Preview only',
        profilePath: 'Preview/default.me3',
        presetName: 'Preview A+B',
        text: cursor?.runId === runId ? new TextDecoder().decode(bytes.slice(cursor.offset)) : text,
        outputBytes: bytes.length,
        truncated: false,
      },
    }
  },
  openLaunchLog: async () => ({ success: false, error: 'No launch log in browser preview' }),
  getGames: async () => ({ success: true, data: structuredClone(browserGames) }),
  selectGame: async (id) => {
    browserGames.activeGameId = id
    return { success: true, data: structuredClone(browserGames) }
  },
  saveGameInstallation: async (id, executablePath) => {
    browserGames.installations[id] = { executablePath }
    return { success: true, data: structuredClone(browserGames) }
  },
  browseGameInstallation: async () => null,
  getGamePath: async () => null,
  setGamePath: async () => ({ success: true }),
  browseGamePath: async () => null,
  browseSaveFile: async () => ({ success: true, path: null }),
  openExternalUrl: async (url) => {
    window.open(url, '_blank', 'noopener,noreferrer')
    return { success: true }
  },

  getRunningProcesses: async () => ({ success: false as const, error: '浏览器调试模式无法检测运行中的程序' }),
  cleanupProcesses: async () => ({ success: true, message: '浏览器调试模式：已模拟清理进程' }),

  eslDeploy: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  eslGetStatus: async () => ({ deployed: false, progress: 0 }),
  eslReadConfig: async () => ({ name: '', steamId: '' }),
  eslWriteConfig: async () => ({ success: true }),
  eslLaunchLoader: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  eslExitLan: async () => ({ success: true, message: '浏览器调试模式：已模拟退出' }),
  eslCheckDll: async () => ({ success: true, injected: false, message: '未注入' }),
  eslLocateSave: async () => ({ success: false, error: '浏览器调试模式不可用' }),

  startEasyTier: async () => ({ success: false, message: '', error: '浏览器调试模式不可用' }),
  stopEasyTier: async () => ({ success: true, message: '浏览器调试模式：已模拟停止' }),
  getEasyTierStatus: async () => ({ running: false }),
  onEasyTierLog: () => noopUnsubscribe,
  onEasyTierStatusChanged: () => noopUnsubscribe,
  getEasyTierInstallStatus: async () => ({ installed: false, version: null }),
  easytierListRooms: async () => ({ success: true, rooms: [] }),
  easytierJoinRoom: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  easytierDeleteRoom: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  easytierShareRoom: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  easytierPingServer: async () => ({ success: false, latency: -1 }),
  easytierGetPeers: async () => ({ success: true, peers: [] }),
  saveEasyTierConfig: async () => ({ success: true }),
  loadEasyTierConfig: async () => ({ config: {} }),
  getEasyTierConfigFile: async () => ({
    success: true,
    path: 'mock/easytier.toml',
    content: 'instance_name = "Player"\n',
  }),

  scanMods: async () => ({ success: true, mods: [] }),
  saveModsConfig: async () => ({ success: true }),
  scanNatives: async () => ({ success: true, natives: [] }),
  scanModConflicts: async () => ({
    success: true,
    result: {
      hasConflicts: false,
      totalConflicts: 0,
      conflicts: [],
      conflictsByCategory: {},
      conflictsByMod: {},
      winningModsCount: {},
      overwrittenModsCount: {},
    },
  }),
  addExternalMod: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  addExternalNative: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  removeExternalMod: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  removeExternalNative: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  clearModsConfig: async () => ({ success: true }),
  getModsConfigPreview: async () => ({ content: '# 浏览器调试模式：暂无配置' }),
  loadNrscSettings: async () => ({
    success: true,
    settings: { healthScaling: 1, damageScaling: 1, postureScaling: 1 },
  }),
  saveNrscSettings: async () => ({ success: true }),

  quickLaunch: async () => ({ success: false, error: '浏览器调试模式不可启动游戏' }),
  getLaunchParams: async () => ({ params: ['--skip-steam-init', '--online'] }),
  saveLaunchParams: async () => ({ success: true }),
  scanPresets: async () => ({ success: true, presets: structuredClone([...nightPresets.values()]) }),
  launchPreset: async () => ({ success: false, error: '浏览器调试模式不可启动预设' }),
  savePreset: async (input) => {
    const id = input.id || crypto.randomUUID()
    nightPresets.set(id, {
      ...structuredClone(input),
      id,
      description: input.description || '',
      icon: input.icon || '',
      packages: input.packages || [],
      natives: input.natives || [],
      filePath: 'preview/' + id + '.me3',
      dependencies: { packages: [], natives: [] },
      missingDeps: [],
      available: true,
    })
    return { success: true, id }
  },
  deletePreset: async (id) => ({ success: nightPresets.delete(id) }),

  nighterIsInstalled: async () => ({ installed: false }),
  nighterLoadConfig: async () => ({
    success: true,
    config: {
      forceUnlockDeepNight: true,
      bypassOnlineCheck: false,
      forceDeepNight: { enable: false, level: 3 },
      superNightLordList: [0, 1, 2, 3, 4, 5, 6],
    },
  }),
  nighterSaveConfig: async () => ({ success: true }),
  nighterResetConfig: async () => ({ success: true }),

  runBackup: async () => ({ success: false, error: '浏览器调试模式不可用' }),
  onBackupProgress: () => noopUnsubscribe,

  optimizeNetwork: async () => ({ success: false, log: [], error: '浏览器调试模式不可用' }),
  restoreNetwork: async () => ({ success: true, log: ['浏览器调试模式：已模拟恢复'] }),
  getNetworkStatus: async () => ({
    success: true,
    log: [],
    status: {
      optimized: false,
      ipBroadcast: false,
      metricOptimized: false,
      tcpAckFreq: '',
      tcpNoDelay: '',
      networkThrottling: '',
      systemResponsiveness: '',
      autoTuning: '',
      congestionProvider: '',
      ecn: '',
      rss: '',
      interfaces: [],
    },
  }),
  getAppVersion: async () => appVersion,

  getGameInfo: async () => ({
    gameVersion: null,
    steamApi64Size: null,
    onlineFixStatus: false,
    gamePathValid: false,
  }),
  getSoftwarePaths: async () => ({ me3Path: null, easyTierPath: null, onlineFixPath: null, eslPath: null }),
  applyCrack: async () => ({ success: false, message: '浏览器调试模式不可用' }),
  removeCrack: async () => ({ success: false, message: '浏览器调试模式不可用' }),
  restoreSteamApiDll: async () => ({ success: false, message: '浏览器调试模式不可用' }),
  repairOnlineFixFiles: async () => ({ success: false, message: '浏览器调试模式不可用' }),
  getCrackStatus: async () => ({
    applied: false,
    files: [],
    missing: ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll'],
  }),
  checkSystemStatus: async () => ({
    vcredist: false,
    directx: false,
    dotnet: false,
    details: ['浏览器调试模式：无法检测系统环境'],
  }),
  fixSystem: async () => ({ success: false, message: '浏览器调试模式不可用' }),

  getMe3Status: async () => ({
    portableInstalled: false,
    portableVersion: null,
    fullInstalled: false,
    fullVersion: null,
  }),
  getMe3Latest: async () => ({ tagName: 'mock', prerelease: false, hasPortable: false, hasInstaller: false }),
  downloadMe3Portable: async () => ({ success: false, error: '浏览器调试模式不可下载' }),
  downloadMe3Installer: async () => ({ success: false, error: '浏览器调试模式不可下载' }),
  cancelDownload: async () => ({ success: true }),
  browseMe3Installer: async () => ({ success: true, path: null }),
  cleanupIncompleteDownloads: async () => ({ success: true, removed: [] }),
  installMe3Installer: async () => ({ success: false, error: '浏览器调试模式不可安装' }),
  uninstallMe3Full: async () => ({ success: false, error: '浏览器调试模式不可卸载' }),
  getEasyTierToolStatus: async () => ({ installed: false, version: null, isPrerelease: false }),
  getEasyTierLatest: async () => ({ tagName: 'mock', version: 'mock', prerelease: false }),
  downloadEasyTierTool: async () => ({ success: false, error: '浏览器调试模式不可下载' }),
  getOnlineFixStatus: async () => ({
    available: true,
    missing: [],
    source: 'bundled',
    eslAvailable: true,
    bundledVersion: '2025-12-05',
  }),
  downloadOnlineFix: async () => ({ success: false, error: '浏览器调试模式不可下载' }),
  fixVcredist: async () => ({ success: false, error: '浏览器调试模式不可修复' }),
  onDownloadProgress: () => noopUnsubscribe,

  searchRecord: async () => ({ success: false, error: '浏览器调试模式不可查询' }),
  convertSave: async () => ({ success: false, message: '浏览器调试模式不可转换' }),
  checkSeamlessUpdate: async () => ({ success: true, hasUpdate: false }),
  downloadSeamlessUpdate: async () => ({ success: false, message: '浏览器调试模式不可下载' }),
  fixController: async () => ({ success: false, message: '浏览器调试模式不可用' }),
  listBackups: async () => ({ success: true, backups: [] }),
  restoreBackup: async () => ({ success: false, message: '浏览器调试模式不可恢复' }),
  deleteBackup: async () => ({ success: false, error: '浏览器调试模式不可删除' }),
  browseBackupDir: async () => ({ success: true, path: null }),
  loadBackupConfig: async () => ({
    success: true,
    config: { backupPath: '', autoBackupEnabled: false, keepCount: 5 },
  }),
  saveBackupConfig: async () => ({ success: true }),
  openGamepadFixGuide: async () => ({ success: false, message: '浏览器调试模式不可用' }),

  setLanguage: async () => ({ success: true }),
  getLanguage: async () => ({ language: 'zh_CN' }),
  pathForDrop: () => '',
}

export function installMockElectronAPI() {
  if (!window.electronAPI && ['http:', 'https:'].includes(window.location.protocol)) {
    window.electronAPI = mockApi
  }
}
