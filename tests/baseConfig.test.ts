import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AdmZip from 'adm-zip'

const state = vi.hoisted(() => ({
  root: '',
  failReplace: false,
  handlers: new Map<string, (...args: any[]) => any>(),
}))

// Keep actual handlers and filesystem behavior. Only the native app and process
// boundary are replaced; tests must never execute fixture executables or Steam.
vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => state.root, getPath: () => path.join(state.root, 'Nmodm.exe') },
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => state.handlers.set(name, fn), on: () => {} },
  dialog: {}, shell: {},
}))
vi.mock('child_process', async () => {
  const { promisify } = await import('node:util')
  const blocked = () => { throw new Error('External processes prohibited in config tests') }
  const exec = Object.assign(blocked, { [promisify.custom]: async () => blocked() })
  return { exec, spawn: blocked, execSync: blocked }
})
vi.mock('fs-extra', async () => {
  const { createRequire } = await import('node:module')
  const actual = createRequire(import.meta.url)('fs-extra') as typeof import('fs-extra')
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (state.failReplace) throw Object.assign(new Error('File replacement denied'), { code: 'EACCES' })
      return actual.rename(from, to)
    },
  }
})

import { registerIpcHandlers } from '../src/main/ipcHandlers'
import { ensureOnlineFixAvailable } from '../src/main/utils/crackManager'

let game: string
let config: string
let language: string
const invoke = (name: string, ...args: unknown[]) => {
  const handler = state.handlers.get(name)
  if (!handler) throw new Error(`Missing handler: ${name}`)
  return handler({}, ...args)
}
const fixture = async (relative: string, content: string) => {
  const file = path.join(state.root, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
  return file
}

beforeEach(async () => {
  state.root = await mkdtemp(path.join(tmpdir(), 'nmodm-config-test-'))
  vi.stubEnv('PORTABLE_EXECUTABLE_DIR', state.root)
  state.failReplace = false
  game = await fixture('Game with spaces/中文/nightreign.exe', 'fixture, never execute')
  config = await fixture('OnlineFix/gconfig.ini', `"${game}"\n`)
  language = path.join(state.root, 'nmodm-config.json')
  state.handlers.clear()
  registerIpcHandlers(null)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  state.handlers.clear()
  state.failReplace = false
  // Only the absolute directory returned by mkdtemp belongs to this suite.
  if (path.dirname(state.root) !== path.resolve(tmpdir()) || !path.basename(state.root).startsWith('nmodm-config-test-')) {
    throw new Error('Refusing cleanup outside test root')
  }
  await rm(state.root, { recursive: true, force: true })
})

describe('路径', () => {
  it.each(['missing', 'other', 'eldenring', 'directory', 'relative', 'empty', 'null', 'object'])('拒绝 %s 并保留原配置', async (kind) => {
    let value: unknown
    if (kind === 'missing') value = path.join(state.root, 'missing/nightreign.exe')
    if (kind === 'other') value = await fixture('Game/other.exe', 'fixture')
    if (kind === 'eldenring') value = await fixture('Game/eldenring.exe', 'fixture')
    if (kind === 'directory') { value = path.join(state.root, 'directory/nightreign.exe'); await mkdir(value as string, { recursive: true }) }
    if (kind === 'relative') value = 'nightreign.exe'
    if (kind === 'empty') value = '  '
    if (kind === 'null') value = null
    if (kind === 'object') value = {}
    expect((await invoke('config:set-game-path', value)).success).toBe(false)
    expect(await readFile(config, 'utf8')).toBe(`"${game}"\n`)
  })

  it('规范化中文空格路径并可重新加载', async () => {
    expect(await invoke('config:set-game-path', ` ${game} `)).toMatchObject({ success: true })
    expect(await readFile(config, 'utf8')).toBe(`"${game}"\n`)
    state.handlers.clear()
    registerIpcHandlers(null)
    expect(await invoke('config:get-game-path')).toBe(game)
  })

  it('旧配置中的目录不能被检测为有效游戏', async () => {
    const directory = path.join(state.root, 'folder/nightreign.exe')
    await mkdir(directory, { recursive: true })
    await writeFile(config, `"${directory}"\n`)
    expect((await invoke('config:get-game-info')).gamePathValid).toBe(false)
  })

  it('替换配置失败时返回失败且原字节保留', async () => {
    const next = await fixture('another/nightreign.exe', 'fixture')
    state.failReplace = true
    expect((await invoke('config:set-game-path', next)).success).toBe(false)
    expect(await readFile(config, 'utf8')).toBe(`"${game}"\n`)
    expect(await readdir(path.dirname(config))).toEqual(['gconfig.ini'])
  })
})

describe('CFG-13 OnlineFix 修复', () => {
  const core = ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll']
  it('子目录包按 Python 语义扁平修复且保留用户路径配置', async () => {
    const zip = new AdmZip()
    for (const name of core) zip.addFile(`bundle/files/${name}`, Buffer.from('repaired'))
    zip.addFile('bundle/gconfig.ini', Buffer.from('bundled config'))
    zip.writeZip(path.join(state.root, 'OnlineFix/OnlineFix.zip'))
    const before = await readFile(config, 'utf8')
    expect(await invoke('config:repair-onlinefix')).toMatchObject({ success: true })
    for (const name of core) expect(await readFile(path.join(state.root, 'OnlineFix', name), 'utf8')).toBe('repaired')
    expect(await readFile(config, 'utf8')).toBe(before)
  })
  it('残缺包不能覆盖已安装文件', async () => {
    await fixture('OnlineFix/OnlineFix.ini', 'original')
    const zip = new AdmZip()
    zip.addFile('OnlineFix.ini', Buffer.from('incomplete update'))
    zip.writeZip(path.join(state.root, 'OnlineFix/OnlineFix.zip'))
    expect(await invoke('config:repair-onlinefix')).toMatchObject({ success: false })
    expect(await readFile(path.join(state.root, 'OnlineFix/OnlineFix.ini'), 'utf8')).toBe('original')
  })
  it('扁平化重名歧义拒绝修复且保留原文件', async () => {
    await fixture('OnlineFix/OnlineFix.ini', 'original')
    const zip = new AdmZip()
    for (const name of core) zip.addFile(`a/${name}`, Buffer.from('first'))
    zip.addFile('b/OnlineFix.ini', Buffer.from('second'))
    zip.writeZip(path.join(state.root, 'OnlineFix/OnlineFix.zip'))
    expect(await invoke('config:repair-onlinefix')).toMatchObject({ success: false })
    expect(await readFile(path.join(state.root, 'OnlineFix/OnlineFix.ini'), 'utf8')).toBe('original')
  })
})

describe('OnlineFix', () => {
  beforeEach(async () => {
    for (const file of ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll']) await fixture(`OnlineFix/${file}`, 'fixture')
  })
  it('核心四文件齐全无需 Steam 替换 DLL', async () => {
    expect((await invoke('config:get-game-info')).onlineFixStatus).toBe(true)
    expect(await ensureOnlineFixAvailable()).toBe(true)
  })
  it('缺少 dlllist 时即使有 Steam DLL 也不完整', async () => {
    await rm(path.join(state.root, 'OnlineFix/dlllist.txt'))
    await fixture('OnlineFix/steam_api64.dll', 'replacement')
    expect((await invoke('config:get-game-info')).onlineFixStatus).toBe(false)
    expect(await ensureOnlineFixAvailable()).toBe(false)
  })
  it('同名目录不能冒充核心文件', async () => {
    const file = path.join(state.root, 'OnlineFix/winmm.dll')
    await rm(file)
    await mkdir(file)
    expect(await ensureOnlineFixAvailable()).toBe(false)
  })
  it('状态返回准确缺失项且不自动解压', async () => {
    const missing = path.join(state.root, 'OnlineFix/dlllist.txt')
    await rm(missing)
    const zip = new AdmZip()
    zip.addFile('dlllist.txt', Buffer.from('fixture'))
    await writeFile(path.join(state.root, 'OnlineFix/OnlineFix.zip'), zip.toBuffer())
    expect((await invoke('config:get-game-info')).onlineFixMissing).toEqual(['dlllist.txt'])
    await expect(readFile(missing)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('DLL', () => {
  let dest: string
  beforeEach(async () => {
    dest = await fixture('Game with spaces/中文/steam_api64.dll', 'original')
    await fixture('OnlineFix/steam_api64.dll', 'replacement')
  })
  it('恢复前保留原字节并支持重复恢复', async () => {
    expect((await invoke('config:restore-steam-api')).success).toBe(true)
    expect(await readFile(dest + '.bak', 'utf8')).toBe('original')
    expect(await readFile(dest, 'utf8')).toBe('replacement')
    expect((await invoke('config:restore-steam-api')).success).toBe(true)
    expect(await readFile(dest + '.bak', 'utf8')).toBe('original')
  })
  it('已有不同备份时拒绝覆盖并保留当前 DLL', async () => {
    await writeFile(dest + '.bak', 'older-original')
    expect((await invoke('config:restore-steam-api')).success).toBe(false)
    expect(await readFile(dest, 'utf8')).toBe('original')
    expect(await readFile(dest + '.bak', 'utf8')).toBe('older-original')
  })
  it('已有相同备份时允许恢复', async () => {
    await writeFile(dest + '.bak', 'original')
    expect((await invoke('config:restore-steam-api')).success).toBe(true)
    expect(await readFile(dest, 'utf8')).toBe('replacement')
    expect(await readFile(dest + '.bak', 'utf8')).toBe('original')
  })
  it.each(['source', 'destination'])('缺少 %s 时不修改其他文件', async (missing) => {
    await rm(missing === 'source' ? path.join(state.root, 'OnlineFix/steam_api64.dll') : dest)
    expect((await invoke('config:restore-steam-api')).success).toBe(false)
    await expect(readFile(dest + '.bak')).rejects.toMatchObject({ code: 'ENOENT' })
    if (missing === 'source') expect(await readFile(dest, 'utf8')).toBe('original')
  })
  it('替换失败时原 DLL 仍可用且备份保留', async () => {
    state.failReplace = true
    expect((await invoke('config:restore-steam-api')).success).toBe(false)
    expect(await readFile(dest, 'utf8')).toBe('original')
    expect(await readFile(dest + '.bak', 'utf8')).toBe('original')
    expect((await readdir(path.dirname(dest))).sort()).toEqual(['nightreign.exe', 'steam_api64.dll', 'steam_api64.dll.bak'])
  })
})

describe('语言', () => {
  it('保存后重新加载并保留其他配置字段', async () => {
    await writeFile(language, JSON.stringify({ language: 'zh_CN', custom: { keep: 1 } }))
    expect((await invoke('i18n:set-language', 'en_US')).success).toBe(true)
    expect(JSON.parse(await readFile(language, 'utf8'))).toEqual({ language: 'en_US', custom: { keep: 1 } })
    state.handlers.clear()
    registerIpcHandlers(null)
    expect(await invoke('i18n:get-language')).toEqual({ language: 'en_US' })
  })
  it('首次保存创建配置', async () => {
    expect((await invoke('i18n:set-language', 'en_US')).success).toBe(true)
    expect(JSON.parse(await readFile(language, 'utf8'))).toEqual({ language: 'en_US' })
  })
  it.each(['{broken', 'null', '[]'])('损坏或非对象配置 %s 不被覆盖', async (content) => {
    await writeFile(language, content)
    const result = await invoke('i18n:set-language', 'en_US')
    expect(result.success).toBe(false)
    expect(result.error).toBeTruthy()
    expect(await readFile(language, 'utf8')).toBe(content)
  })
  it('替换失败不误报成功且原配置保留', async () => {
    const original = '{"language":"zh_CN","custom":7}'
    await writeFile(language, original)
    state.failReplace = true
    expect((await invoke('i18n:set-language', 'en_US')).success).toBe(false)
    expect(await readFile(language, 'utf8')).toBe(original)
    expect((await readdir(state.root)).filter(name => name.includes('nmodm-config'))).toEqual(['nmodm-config.json'])
  })
  it('不支持的语言不写配置', async () => {
    expect((await invoke('i18n:set-language', 'unsupported')).success).toBe(false)
    await expect(readFile(language)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})


describe('game context boundary', () => {
  it('does not switch context while an existing IPC is still reading', async () => {
    const reading = invoke('config:get-game-path')
    expect(await invoke('games:select', 'elden-ring')).toMatchObject({ success: false })
    expect(await reading).toBe(game)
    expect(await invoke('games:select', 'elden-ring')).toMatchObject({ success: true })
  })
  it('blocks old writes when the game registry is damaged', async () => {
    await fixture('games.json', '{broken')
    expect(await invoke('config:set-game-path', game)).toMatchObject({ success: false })
    expect(await readFile(config, 'utf8')).toBe(`"${game}"\n`)
    expect(await readFile(path.join(state.root, 'games.json'), 'utf8')).toBe('{broken')
  })

  it('rejects legacy operations for Elden Ring and preserves Nightreign config', async () => {
    expect((await invoke('games:select', 'elden-ring')).success).toBe(true)
    expect((await invoke('config:set-game-path', game)).success).toBe(false)
    expect((await invoke('config:apply-crack')).success).toBe(false)
    expect(await readFile(config, 'utf8')).toBe(`"${game}"\n`)
    expect((await invoke('games:select', 'nightreign')).success).toBe(true)
    expect((await invoke('config:set-game-path', game)).success).toBe(true)
  })
})
