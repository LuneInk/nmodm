// Audit only: run actual TypeScript handlers against disposable local fixtures.
// Electron IPC transport and OS process execution are replaced; fs is real.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const assert = require('node:assert/strict')
const { promisify } = require('node:util')

const repo = path.resolve(__dirname, '../../..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nmodm-parity-'))
const handlers = new Map()
const originalLoad = Module._load
const originalTs = Module._extensions['.ts']
const originalPortable = process.env.PORTABLE_EXECUTABLE_DIR
const blockedCommands = []
const write = (relative, value) => {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, value)
  return file
}
const json = (relative, value) => write(relative, JSON.stringify(value))
const blocked = () => { throw new Error('Audit prohibits external effects') }
const exec = () => { throw new Error('Audit requires promisified process calls') }
exec[promisify.custom] = async (command) => {
  blockedCommands.push(command)
  throw new Error('Audit prohibits process execution')
}
const app = {
  isPackaged: true,
  getAppPath: () => repo,
  getPath: (key) => {
    if (key === 'exe') return path.join(root, 'Nmodm.exe')
    throw new Error(`Unexpected app path request: ${key}`)
  },
  getVersion: () => 'audit',
}

Module._extensions['.ts'] = (module, filename) => {
  const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  })
  module._compile(result.outputText, filename)
}
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return {
    app, ipcMain: { handle: (name, callback) => handlers.set(name, callback), on: () => {} },
    dialog: { showOpenDialog: blocked }, shell: { openExternal: blocked },
  }
  if (request === 'child_process' || request === 'node:child_process') return { exec, spawn: blocked, execSync: blocked, spawnSync: blocked }
  if (['http', 'https', 'node:http', 'node:https'].includes(request)) return { get: blocked, request: blocked }
  return originalLoad.call(this, request, parent, isMain)
}
process.env.PORTABLE_EXECUTABLE_DIR = root

async function main() {
  const { registerIpcHandlers } = require(path.join(repo, 'src/main/ipcHandlers.ts'))
  const { ensureRuntimeDirectories } = require(path.join(repo, 'src/main/utils/runtimeRoot.ts'))
  await ensureRuntimeDirectories(root)
  registerIpcHandlers(null)
  const invoke = (name, ...args) => {
    assert(handlers.has(name), `Missing handler: ${name}`)
    return handlers.get(name)({}, ...args)
  }
  const results = []
  const record = (id, observed) => results.push({ id, observed })
  const game = write('Game with spaces/中文/nightreign.exe', 'fixture - never execute')
  write('OnlineFix/gconfig.ini', `"${game}"\r\n`)
  record('CFG-01-read-python-path', (await invoke('config:get-game-path')) === game)
  write('OnlineFix/gconfig.ini', '')
  record('CFG-02-empty-config', await invoke('config:get-game-path'))
  const missing = path.join(root, 'missing/nightreign.exe')
  record('CFG-03-save-missing-path', await invoke('config:set-game-path', missing))
  const wrongExe = write('Game with spaces/中文/other.exe', 'fixture')
  record('CFG-04-save-wrong-exe', await invoke('config:set-game-path', wrongExe))
  const dir = path.join(root, 'Game with spaces/中文')
  record('CFG-05-save-directory', await invoke('config:set-game-path', dir))
  record('CFG-05-directory-valid', (await invoke('config:get-game-info')).gamePathValid)
  await invoke('config:set-game-path', game)
  record('CFG-06-written-bytes', fs.readFileSync(path.join(root, 'OnlineFix/gconfig.ini'), 'utf8') === `"${game}"\n`)
  handlers.clear()
  registerIpcHandlers(null)
  record('CFG-06-reregister-read', (await invoke('config:get-game-path')) === game)
  await invoke('config:set-game-path', ` ${game} `)
  record('CFG-07-trim-input', (await invoke('config:get-game-path')) === game)
  await invoke('config:set-game-path', game)
  for (const name of ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll']) write(`OnlineFix/${name}`, 'fixture')
  record('CFG-08-complete-python-onlinefix', (await invoke('config:get-game-info')).onlineFixStatus)
  write('OnlineFix/steam_api64.dll', 'replacement')
  fs.unlinkSync(path.join(root, 'OnlineFix/dlllist.txt'))
  record('CFG-08-missing-dlllist-onlinefix', (await invoke('config:get-game-info')).onlineFixStatus)
  write('OnlineFix/dlllist.txt', 'fixture')
  const steam = write('Game with spaces/中文/steam_api64.dll', 'original')
  const restored = await invoke('config:restore-steam-api')
  record('CFG-09-dll-replace', { result: restored, backupExists: fs.existsSync(steam + '.bak'), content: fs.readFileSync(steam, 'utf8') })
  record('CFG-10-language-save', await invoke('i18n:set-language', 'en_US'))
  handlers.clear()
  registerIpcHandlers(null)
  record('CFG-10-language-reregister-read', await invoke('i18n:get-language'))
  record('CFG-10-language-file-exists', fs.existsSync(path.join(root, 'nmodm-config.json')))
  json('me3p/start/launch_params.json', { skip_steam_init: true, online: false, diagnostics: true })
  record('DATA-01-python-launch-params', await invoke('quick-launch:get-params'))
  write('Mods/list/python-preset.me3', '# name: Python fixture\n[[packages]]\nid = "sample"\nsource = "../sample"\n')
  record('DATA-02-python-presets', await invoke('quick-launch:scan-presets'))
  json('ESR/easytier_config.json', { network_name: 'fixture-room', hostname: 'fixture-player', network_secret: 'fixture-only', dhcp: true })
  record('DATA-03-python-easytier', await invoke('easytier:load-config'))
  json('CDBAK/backup_config.json', { backup_path: dir, auto_backup_enabled: true, keep_count: 9 })
  record('DATA-04-python-backup-settings', await invoke('misc:load-backup-config'))
  const { getModsConfigPreviewContent } = require(path.join(repo, 'src/main/utils/modManager.ts'))
  write('Mods/current.me3', '[[packages]]\nid = "fixture-sentinel"\nsource = "./sample"\n')
  record('DATA-05-python-current-mod-config', (await getModsConfigPreviewContent()).includes('fixture-sentinel'))
  const external = { packages: { sample: dir }, natives: {}, mod_comments: { sample: 'fixture-comment' }, native_comments: {} }
  json('Mods/external_mods.json', external)
  const modManager = require(path.join(repo, 'src/main/utils/modManager.ts'))
  const loaded = await modManager.loadExternalMods()
  record('DATA-06-external-registry-read', loaded.packages.sample === dir && loaded.modComments.sample === 'fixture-comment')
  const nighter = { forceUnlockDeepNight: false, bypassOnlineCheck: true, forceDeepNight: { enable: true, level: 5 }, superNightLordList: [1, 3] }
  json('Mods/nighter/nighter.json', nighter)
  record('DATA-07-nighter-read', JSON.stringify((await invoke('nighter:load-config')).config) === JSON.stringify(nighter))
  console.log(JSON.stringify({ harness: 'actual handlers; stubbed Electron/process/network; real temporary fs', results, blockedProcessCalls: blockedCommands.length }, null, 2))
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => {
  Module._load = originalLoad
  if (originalTs) Module._extensions['.ts'] = originalTs
  else delete Module._extensions['.ts']
  if (originalPortable === undefined) delete process.env.PORTABLE_EXECUTABLE_DIR
  else process.env.PORTABLE_EXECUTABLE_DIR = originalPortable
  // Only the root returned by mkdtemp belongs to this probe.
  assert(path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('nmodm-parity-'))
  fs.rmSync(root, { recursive: true, force: true })
})
