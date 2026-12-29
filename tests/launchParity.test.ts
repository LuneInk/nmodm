import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  root: '', failReplace: '', failRemove: '', spawnError: false, unloadSuccess: true, restartSuccess: true,
  handlers: new Map<string, (...args: any[]) => any>(),
  relaunch: vi.fn(), exit: vi.fn(),
  children: [] as any[],
}))
vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe'), relaunch: state.relaunch, exit: state.exit },
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => state.handlers.set(name, fn), on: () => {} },
  dialog: {}, shell: {},
}))
vi.mock('child_process', async () => {
  const { promisify } = await import('node:util')
  const { EventEmitter } = await import('node:events')
  const blocked = () => { throw new Error('External processes prohibited') }
  return { exec: Object.assign(blocked, { [promisify.custom]: async (cmd: string) => {
    if (cmd === 'tasklist /FO CSV /NH') return { stdout: '"other.exe","99","Console","1","1 K"', stderr: '' }
    return blocked()
  } }), spawn: () => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn(), pid: state.spawnError ? undefined : 1234, exitCode: null, signalCode: null })
    state.children.push(child)
    child.on('error', () => {})
    queueMicrotask(() => child.emit(state.spawnError ? 'error' : 'spawn', new Error('Loader spawn denied')))
    return child
  }, execFile: Object.assign(() => blocked(), { [promisify.custom]: async (executable: string, args: string[]) => {
    if (!executable.endsWith('powershell.exe') || !args[3]?.includes('HKCU:\\Software\\Valve\\Steam\\ActiveProcess')) return blocked()
    return { stdout: JSON.stringify({
      pid: 1234, client: path.join(state.root, 'ESL/steamclient.dll'), client64: path.join(state.root, 'ESL/steamclient64.dll'), exe: path.join(state.root, 'ESL/steam.exe'),
    }) }
  } }), execSync: blocked }
})
vi.mock('../src/main/utils/dllManager', async () => ({
  ...await vi.importActual<typeof import('../src/main/utils/dllManager')>('../src/main/utils/dllManager'),
  safeLaunchGame: async () => ({ success: true }),
  forceUnloadSteamclient: async () => ({ success: state.unloadSuccess, message: 'unload' }),
  restartSteamProcesses: async () => ({ success: state.restartSuccess, message: 'restart' }),
}))
vi.mock('../src/main/utils/modManager', async () => ({
  ...await vi.importActual<typeof import('../src/main/utils/modManager')>('../src/main/utils/modManager'),
  getMe3ExecutablePath: async () => path.join(state.root, 'me3p/bin/me3.exe'),
}))
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('node:module')
  const actual = createRequire(import.meta.url)('fs-extra') as typeof import('fs-extra')
  return { ...actual, remove: async (file: string) => {
    if (file === state.failRemove) throw new Error('Remove denied')
    return actual.remove(file)
  }, rename: async (from: string, to: string) => {
    if (to === state.failReplace) throw Object.assign(new Error('Replacement denied'), { code: 'EACCES' })
    return actual.rename(from, to)
  } }
})

import { registerIpcHandlers } from '../src/main/ipcHandlers'
import { stopEslSession } from '../src/main/utils/eslLauncher'
import { loadNighterConfig } from '../src/main/utils/nighterManager'
const invoke = (name: string, ...args: unknown[]) => state.handlers.get(name)!({}, ...args)
const fixture = async (relative: string, content: string) => {
  const file = path.join(state.root, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
  return file
}
const json = async (relative: string) => JSON.parse(await readFile(path.join(state.root, relative), 'utf8'))
const legacy = 'me3p/start/launch_params.json'
const nighter = 'Mods/nighter/nighter.json'
const settings = { forceUnlockDeepNight: false, bypassOnlineCheck: true, forceDeepNight: { enable: true, level: 5 } }

beforeEach(async () => {
  state.root = await mkdtemp(path.join(tmpdir(), 'nmodm-closeout-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
  state.failReplace = ''
  state.failRemove = ''; state.spawnError = false
  state.unloadSuccess = state.restartSuccess = true
  state.relaunch.mockClear(); state.exit.mockClear()
  const game = await fixture('Game with spaces/中文/nightreign.exe', 'fixture')
  await fixture('OnlineFix/gconfig.ini', `"${game}"\n`)
  registerIpcHandlers(null)
})
afterEach(async () => {
  for (const child of state.children) child.emit('exit', 0)
  await stopEslSession()
  state.children = []
  vi.useRealTimers(); vi.unstubAllEnvs(); state.handlers.clear()
  if (path.dirname(state.root) !== path.resolve(tmpdir()) || !path.basename(state.root).startsWith('nmodm-closeout-')) throw Error('Invalid cleanup root')
  await rm(state.root, { recursive: true, force: true })
})

describe('RUN-02 启动参数兼容', () => {
  it('读取 Python 六字段，保留 online=false 和诊断 -d', async () => {
    await fixture(legacy, JSON.stringify({ no_boot_boost: true, show_logos: true, skip_steam_init: false, online: false, disable_arxan: true, diagnostics: true }))
    expect(await invoke('quick-launch:get-params')).toEqual({ params: ['--no-boot-boost', '--show-logos', '--skip-steam-init', '--disable-arxan', '-d'] })
  })
  it('新版空数组优先于旧配置', async () => {
    await fixture(legacy, '{"online":true}')
    await fixture('launch-params.json', '[]')
    expect(await invoke('quick-launch:get-params')).toEqual({ params: [] })
  })
  it('保存双路径并保留旧配置未知键', async () => {
    await fixture(legacy, '{"online":true,"custom":{"keep":1}}')
    expect(await invoke('quick-launch:save-params', ['--skip-steam-init', '-d', '--custom=value'])).toMatchObject({ success: true })
    expect(await json(legacy)).toMatchObject({ online: false, skip_steam_init: true, diagnostics: true, custom: { keep: 1 } })
    expect(await json('launch-params.json')).toEqual(['--skip-steam-init', '-d', '--custom=value'])
  })
  it.each([{}, ['--online', '&calc'], [5]].map(value => [value]))('拒绝非法参数 %j 且不覆盖', async value => {
    await fixture('launch-params.json', '[]')
    expect(await invoke('quick-launch:save-params', value)).toMatchObject({ success: false })
    expect(await json('launch-params.json')).toEqual([])
  })
  it('镜像写入失败恢复两个旧文件', async () => {
    await fixture('launch-params.json', '[]')
    state.failReplace = await fixture(legacy, '{"online":false}')
    expect(await invoke('quick-launch:save-params', ['--online'])).toMatchObject({ success: false })
    expect(await json('launch-params.json')).toEqual([])
    expect(await json(legacy)).toEqual({ online: false })
  })
  it('损坏配置阻止读取和保存，不隐式开启在线', async () => {
    const file = await fixture('launch-params.json', '{broken')
    await expect(invoke('quick-launch:get-params')).rejects.toThrow()
    expect(await invoke('quick-launch:save-params', [])).toMatchObject({ success: false })
    expect(await readFile(file, 'utf8')).toBe('{broken')
  })
  it('未传参启动继承旧离线设置并保留 -d', async () => {
    await fixture(legacy, '{"online":false,"diagnostics":true}')
    expect(await invoke('quick-launch:run')).toMatchObject({ success: true })
    const bat = await readFile(path.join(state.root, 'me3p/start/current.bat'), 'utf8')
    expect(bat).not.toContain('--online'); expect(bat).toContain(' -d ')
  })
  it('显式空数组启动不会恢复在线默认值', async () => {
    expect(await invoke('quick-launch:run', [])).toMatchObject({ success: true })
    const bat = await readFile(path.join(state.root, 'me3p/start/current.bat'), 'utf8')
    expect(bat).not.toContain('--online'); expect(bat).not.toContain('--skip-steam-init')
  })
  it('原生预设继承保存的启动参数', async () => {
    await fixture('launch-params.json', '["--skip-steam-init","-d"]')
    await fixture('Mods/list/offline.me3', 'profileVersion = "v1"\n')
    expect(await invoke('quick-launch:launch-preset', 'offline')).toMatchObject({ success: true })
    const bat = await readFile(path.join(state.root, 'me3p/start/current.bat'), 'utf8')
    expect(bat).toContain('--skip-steam-init'); expect(bat).toContain(' -d '); expect(bat).not.toContain('--online')
  })
  it('中文预设名称可以原生启动', async () => {
    await fixture('Mods/list/离线方案.me3', 'profileVersion = "v1"\n')
    expect(await invoke('quick-launch:launch-preset', '离线方案')).toMatchObject({ success: true })
  })
  it.each(['quick-launch:run', 'quick-launch:launch-preset'])('%s 拒绝已失效的游戏路径', async channel => {
    await fixture('Mods/list/offline.me3', 'profileVersion = "v1"\n')
    await fixture('OnlineFix/gconfig.ini', `"${path.join(state.root, 'missing/nightreign.exe')}"\n`)
    expect(await invoke(channel, channel.endsWith('launch-preset') ? 'offline' : undefined)).toMatchObject({ success: false })
  })
})

describe('RUN-04 Nighter', () => {
  it('保存可见设置时保留未知键、嵌套键和自定义领主列表', async () => {
    await fixture(nighter, JSON.stringify({ custom: 42, forceDeepNight: { future: 'keep' }, superNightLordList: [2, 6] }))
    expect(await invoke('nighter:save-config', settings)).toMatchObject({ success: true })
    expect(await json(nighter)).toMatchObject({ ...settings, custom: 42, forceDeepNight: { ...settings.forceDeepNight, future: 'keep' }, superNightLordList: [2, 6] })
  })
  it.each([0, 6, 1.5, '3'])('拒绝非法难度 %j 并保留原文件', async level => {
    await fixture(nighter, '{"custom":42}')
    expect(await invoke('nighter:save-config', { ...settings, forceDeepNight: { enable: true, level } })).toMatchObject({ success: false })
    expect(await json(nighter)).toEqual({ custom: 42 })
  })
  it('损坏 JSON 不被保存覆盖', async () => {
    const file = await fixture(nighter, '{broken')
    expect(await invoke('nighter:save-config', settings)).toMatchObject({ success: false })
    expect(await readFile(file, 'utf8')).toBe('{broken')
  })
  it('写入失败保留旧字节并返回失败', async () => {
    state.failReplace = await fixture(nighter, '{"custom":42}')
    expect(await invoke('nighter:save-config', settings)).toMatchObject({ success: false })
    expect(await json(nighter)).toEqual({ custom: 42 })
  })
  it('默认配置不共享可变对象', async () => {
    const first = await loadNighterConfig()
    first.forceDeepNight.level = 5; first.superNightLordList.length = 0
    expect(await loadNighterConfig()).toMatchObject({ forceDeepNight: { level: 3 }, superNightLordList: [0, 1, 2, 3, 4, 5, 6] })
  })
  it('非法配置字段读取时回退为有效默认值', async () => {
    await fixture(nighter, '{"forceUnlockDeepNight":"false","forceDeepNight":{"enable":1,"level":99},"superNightLordList":"bad"}')
    expect(await loadNighterConfig()).toMatchObject({ forceUnlockDeepNight: true, forceDeepNight: { enable: false, level: 3 }, superNightLordList: [0, 1, 2, 3, 4, 5, 6] })
  })
})

describe('LAN-03 退出状态', () => {
  it('清理失败保留 LAN 状态且不重启应用', async () => {
    state.restartSuccess = false
    await fixture('ESL/lan_status.json', '{"lan_mode_active":true}')
    expect(await invoke('esl:exit-lan')).toMatchObject({ success: false })
    expect(await json('ESL/lan_status.json')).toEqual({ lan_mode_active: true })
    expect(state.relaunch).not.toHaveBeenCalled()
  })
  it('状态文件删除失败返回失败且不重启', async () => {
    state.failRemove = await fixture('ESL/lan_status.json', '{"lan_mode_active":true}')
    expect(await invoke('esl:exit-lan')).toMatchObject({ success: false })
    expect(state.relaunch).not.toHaveBeenCalled()
  })
  it('成功清理后才删除状态并安排应用重启', async () => {
    vi.useFakeTimers()
    const file = await fixture('ESL/lan_status.json', '{"lan_mode_active":true}')
    expect(await invoke('esl:exit-lan')).toMatchObject({ success: true })
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(state.relaunch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1500)
    expect(state.relaunch).toHaveBeenCalledOnce()
    expect(state.exit).toHaveBeenCalledWith(0)
  })
  it.each([true, false])('loader 异步启动错误=%s 时状态与结果一致', async spawnError => {
    state.spawnError = spawnError
    for (const name of ['steamclient_loader.exe', 'steamclient.dll', 'steamclient64.dll', 'unsteam64.dll', 'steam_api64.dll']) await fixture(`ESL/${name}`, 'MZfixture')
    await fixture('ESL/unsteam.ini', '[loader]\nexe_file=..\\Nmodm.exe\n')
    await fixture('ESL/steam_settings/configs.user.ini', '[user::general]\naccount_name=Fixture\naccount_steamid=76561198000000001\n')
    expect(await invoke('esl:launch-loader')).toMatchObject({ success: !spawnError })
    if (spawnError) await expect(readFile(path.join(state.root, 'ESL/lan_status.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    else expect(await json('ESL/lan_status.json')).toMatchObject({ lan_mode_active: true })
  })
})
