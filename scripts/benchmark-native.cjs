'use strict'
// Isolated, offline, process-cold Windows benchmark. No games or loaders are started.
// The privileged Electron package launcher is *never* executed. We load just this
// project's known legacy ASAR under a clean, unprivileged Electron runtime.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const http = require('node:http')
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const asar = require('@electron/asar')
const { verifyExe, config, sha256, regular } = require('./verify-native.cjs')

const project = path.resolve(__dirname, '..')
const electronVersion = '45.8.2'
const legacyVersion = '1.3.0-beta.2'
const baselineDigest = '0d0df248aa7037643a4970dc5f16b8090f0a0787f2a3f446fea7922f71b59ce7'
const legacyAsar = path.join(project, 'release/win-unpacked/resources/app.asar')
let nativeBytes
const electronFolder = path.join(project, 'node_modules/electron/dist')
const enginePins = require('../src-tauri/crates/engines/bundles.json')
const legacyRuntime = [
  'electron.exe',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'd3dcompiler_47.dll',
  'dxcompiler.dll',
  'electron_wer.dll',
  'ffmpeg.dll',
  'icudtl.dat',
  'resources.pak',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  'vk_swiftshader_icd.json',
  'vk_swiftshader.dll',
  'vulkan-1.dll',
  'locales/en-US.pak',
  'locales/zh-CN.pak',
]
const round = (n) => Math.round(n * 10) / 10
const idleMs = 4000
const assertProjectFile = (file) => regular(file)
function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}
function copy(from, into) {
  assertProjectFile(from)
  fs.mkdirSync(path.dirname(into), { recursive: true })
  fs.copyFileSync(from, into, fs.constants.COPYFILE_EXCL)
}
function stageApp(home, kind, release, image = nativeBytes, resourceRoot = project) {
  const target = path.join(home, 'Nmodm.exe')
  if (kind === 'native') {
    fs.writeFileSync(target, image, { flag: 'wx' })
    verifyExe(
      fs.readFileSync(target),
      config().version,
      fs.readFileSync(path.join(project, 'src-tauri/windows-app-manifest.xml')),
      release ? 2 : 3,
    )
    for (const [engine, pin] of Object.entries(enginePins)) {
      for (const [name, digest] of Object.entries(pin.files)) {
        const relative = path.join('resources/engines', engine, name)
        assert.ok(/^resources[\\/]engines[\\/](?:me3|yafsml)[\\/](?:bin[\\/])?[\w.-]+$/.test(relative))
        copy(path.join(resourceRoot, relative), path.join(home, relative))
        assert.equal(sha256(fs.readFileSync(path.join(home, relative))), digest)
      }
    }
  } else {
    const localAsar = path.join(home, 'resources/app.asar')
    copy(legacyAsar, localAsar)
    assert.equal(sha256(fs.readFileSync(localAsar)), baselineDigest, 'The Electron baseline changed')
    const metadata = JSON.parse(asar.extractFile(localAsar, 'package.json'))
    assert.equal(metadata.name, 'nmodm-electron')
    assert.equal(metadata.version, legacyVersion)
    assert.equal(metadata.main, 'dist-electron/main/index.js')
    assert.equal(fs.readFileSync(path.join(electronFolder, 'version'), 'utf8').trim(), electronVersion)
    // The default electron.exe name forces app.isPackaged=false on Windows,
    // which would make the legacy app write its folders inside read-only ASAR.
    for (const file of legacyRuntime)
      copy(path.join(electronFolder, file), file === 'electron.exe' ? target : path.join(home, file))
    const pe = fs.readFileSync(target)
    assert.ok(pe.includes('asInvoker') && !pe.includes('requireAdministrator') && !pe.includes('highestAvailable'))
  }
  return target
}
function fixtures(base, home) {
  const steamPath = path.join(home, 'fixture-steam')
  fs.mkdirSync(steamPath)
  fs.writeFileSync(path.join(steamPath, 'steam.exe'), 'inert test placeholder')
  save(path.join(home, 'manager-preferences.json'), {
    steamPath,
    source: 'auto',
    checkApp: false,
    checkMe3: false,
    checkMods: false,
    startSteam: false,
    startSteamOnOpen: false,
  })
  const profile = path.join(base, 'fixture-user')
  for (const folder of ['AppData/Roaming', 'AppData/Local', 'Temp'])
    fs.mkdirSync(path.join(profile, folder), { recursive: true })
  return profile
}
function stageMods(root) {
  const packages = []
  for (let i = 0; i < 1000; i++) {
    const id = 'Sample-' + String(i).padStart(4, '0')
    const folder = path.join(root, id)
    fs.mkdirSync(path.join(folder, 'parts'), { recursive: true })
    for (const file of [id + '.dcx', id + '.tpf', 'parts/' + id + '.dcx', 'parts/shared-' + (i % 100) + '.dcx']) {
      const bytes = Buffer.alloc(128)
      bytes.write(id + '/' + file)
      fs.writeFileSync(path.join(folder, file), bytes)
    }
    packages.push({ id, source: id, enabled: true, isExternal: false })
  }
  return { packages, natives: [] }
}
function port() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const result = server.address().port
      server.close(() => resolve(result))
    })
  })
}
function endpoints(debugPort) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: debugPort, path: '/json/list', agent: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (text) => {
        body += text
      })
      response.once('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch (err) {
          reject(err)
        }
      })
      response.once('error', reject)
    })
    req.setTimeout(400, () => req.destroy(new Error('No CDP response')))
    req.once('error', reject)
  })
}
function session(endpoint, debugPort) {
  const url = new URL(endpoint)
  assert.ok(
    url.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && Number(url.port) === debugPort,
  )
  url.hostname = '127.0.0.1'
  const ws = new WebSocket(url)
  const pending = new Map()
  let count = 0
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data)
    const request = pending.get(msg.id)
    if (!request) return
    pending.delete(msg.id)
    clearTimeout(request.timer)
    if (msg.error || msg.result?.exceptionDetails) {
      request.reject(
        new Error(msg.error?.message || msg.result.exceptionDetails.exception?.description || 'Page script failed'),
      )
    } else {
      request.resolve(msg.result.result.value)
    }
  }
  const disconnected = () => {
    for (const job of pending.values()) {
      clearTimeout(job.timer)
      job.reject(new Error('Benchmark page closed'))
    }
    pending.clear()
  }
  ws.onclose = disconnected
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error('CDP connection timed out'))
    }, 2500)
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error('CDP connection failed'))
    }
    ws.onopen = () => {
      clearTimeout(timer)
      resolve({
        evaluate(fn) {
          return new Promise((resolve, reject) => {
            const id = ++count
            const timer = setTimeout(() => {
              pending.delete(id)
              reject(new Error('Benchmark API timed out'))
            }, 120000)
            pending.set(id, { resolve, reject, timer })
            ws.send(
              JSON.stringify({
                id,
                method: 'Runtime.evaluate',
                params: {
                  expression: '(' + fn.toString() + ')()',
                  awaitPromise: true,
                  returnByValue: true,
                },
              }),
            )
          })
        },
        close: () => ws.close(),
      })
    }
  })
}
async function attach(child, debugPort, kind, home) {
  const until = performance.now() + 30000
  let urls = []
  while (performance.now() < until) {
    if (child.exitCode != null || child.signalCode) throw new Error('App exited before attaching: ' + child.exitCode)
    const pages = await endpoints(debugPort).catch(() => [])
    urls = pages.map((p) => p.url)
    const page = pages.find((p) => {
      if (p.type !== 'page') return false
      if (kind === 'native') return /^https?:\/\/tauri\.localhost(?:\/|$)/.test(p.url)
      if (!p.url.startsWith('file:///')) return false
      const disk = require('node:url').fileURLToPath(p.url)
      return disk.toLowerCase() === path.join(home, 'resources/app.asar/dist/index.html').toLowerCase()
    })
    if (page) return session(page.webSocketDebuggerUrl, debugPort)
    await delay(15)
  }
  throw new Error('Local app page unavailable. Origins ' + urls.map((u) => new URL(u).origin).join(', '))
}
async function dashboardReady() {
  const deadline = performance.now() + 40000
  while (performance.now() < deadline) {
    // The pinned 1.3 ASAR opens its launch page. Current builds expose
    // the same controls in the persistent Mod workspace after inventory sync.
    const dashboard = document.querySelector('.mod-workspace .mods-page[data-syncing="false"], .desk-home')
    const button = dashboard?.querySelector('button.hero-launch')
    const state = dashboard?.querySelector('.hero-status')?.dataset.state
    if (
      typeof window.electronAPI?.invokeGame === 'function' &&
      state &&
      state !== 'checking' &&
      button &&
      !button.disabled &&
      button.getBoundingClientRect().width > 0
    ) {
      return { state, game: dashboard.dataset.game, browser: navigator.userAgent.match(/(?:Chrome|Edg)\/[\d.]+/g) }
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw Error('Launch controls did not become interactive: ' + document.querySelector('.hero-status')?.dataset.state)
}
async function scanAndCompare() {
  const api = window.electronAPI
  const begin = performance.now()
  const scan = await api.invokeGame('nightreign', 'mods:scan', [])
  const scanEnd = performance.now()
  if (!scan?.success) throw Error(scan?.error || 'Scan failed')
  const active = scan.mods.filter((row) => row.enabled && !row.missing).length
  const start = performance.now()
  const result = await api.invokeGame('nightreign', 'mods:scan-conflicts', [])
  const end = performance.now()
  if (!result?.success) throw Error(result?.error || 'Conflict detection failed')
  return {
    scanMs: scanEnd - begin,
    conflictMs: end - start,
    count: scan.mods.length,
    active,
    collisions: result.result.totalConflicts,
    contributors: Object.keys(result.result.conflictsByMod).length,
  }
}
const memoryScript = String.raw`
$ErrorActionPreference = 'Stop'
$ids = [System.Collections.Generic.HashSet[int]]::new()
$queue = [System.Collections.Generic.Queue[int]]::new()
$queue.Enqueue([int]$env:NMODM_BENCH_PID)
$processes = @()
while ($queue.Count -gt 0) {
  $n = $queue.Dequeue()
  if (-not $ids.Add($n)) { continue }
  $p = Get-Process -Id $n -ErrorAction SilentlyContinue
  if ($null -eq $p) { continue }
  $processes += @{name=$p.ProcessName;working=[long]$p.WorkingSet64;private=[long]$p.PrivateMemorySize64}
  $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $n" -Property ProcessId
  foreach ($c in $children) { $queue.Enqueue([int]$c.ProcessId) }
}
$listeners = @(Get-NetTCPConnection -LocalPort ([int]$env:NMODM_BENCH_PORT) -State Listen -ErrorAction SilentlyContinue)
if ($listeners.Count -eq 0) { throw 'CDP listener is absent' }
foreach ($listener in $listeners) {
  if (($listener.LocalAddress -ne '127.0.0.1' -and $listener.LocalAddress -ne '::1') -or -not $ids.Contains([int]$listener.OwningProcess)) {
    throw 'Unexpected CDP listener or owner'
  }
}
ConvertTo-Json -InputObject $processes -Compress
`
function memory(child, debugPort) {
  assert.ok(child.exitCode == null && !child.signalCode)
  const text = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', memoryScript], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, NMODM_BENCH_PID: String(child.pid), NMODM_BENCH_PORT: String(debugPort) },
  })
  const list = JSON.parse(text.trim())
  assert.ok(Array.isArray(list) && list.length >= 2, 'Expected a browser process tree')
  const mib = (key) => round(list.reduce((sum, item) => sum + item[key], 0) / (1024 * 1024))
  return { processes: list.length, workingMiB: mib('working'), privateMiB: mib('private') }
}
async function shutdown(app, cdp) {
  if (!app || app.exitCode != null || app.signalCode) {
    cdp?.close()
    return
  }
  const exited = new Promise((resolve) => app.once('exit', resolve))
  if (cdp) {
    await Promise.race([
      cdp
        .evaluate(() => {
          window.electronAPI.close()
          return true
        })
        .catch(() => {}),
      delay(400),
    ])
    cdp.close()
  }
  await Promise.race([exited, delay(2200)])
  if (app.exitCode == null && !app.signalCode) {
    app.kill()
    await Promise.race([exited, delay(3000)])
  }
  assert.ok(app.exitCode != null || app.signalCode, 'Could not stop isolated app')
}
function clean(base, temp) {
  const safe = fs.realpathSync(base)
  assert.equal(safe, base)
  assert.equal(path.dirname(safe), temp)
  assert.match(path.basename(safe), /^nmodm-benchmark-[a-z0-9]+$/i)
  fs.rmSync(safe, { recursive: true, maxRetries: 14, retryDelay: 240 })
}
function environment(home, profile, switches) {
  // No developer credentials, account state or shared browser profile in the child environment.
  const env = {}
  const inherited = [
    'SystemRoot',
    'windir',
    'SystemDrive',
    'ComSpec',
    'PATH',
    'PATHEXT',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramW6432',
    'CommonProgramFiles',
    'CommonProgramFiles(x86)',
    'ProgramData',
    'ALLUSERSPROFILE',
    'PROCESSOR_ARCHITECTURE',
    'NUMBER_OF_PROCESSORS',
  ]
  for (const key of inherited) if (process.env[key]) env[key] = process.env[key]
  return {
    ...env,
    NODE_ENV: 'production',
    PORTABLE_EXECUTABLE_DIR: home,
    NMODM_QA_HIDDEN: '1',
    USERPROFILE: profile,
    HOME: profile,
    APPDATA: path.join(profile, 'AppData/Roaming'),
    LOCALAPPDATA: path.join(profile, 'AppData/Local'),
    TEMP: path.join(profile, 'Temp'),
    TMP: path.join(profile, 'Temp'),
    WEBVIEW2_USER_DATA_FOLDER: path.join(home, '.nmodm/webview2'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: switches.join(' '),
  }
}
function browserSwitches(debugPort) {
  return [
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + debugPort,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-first-run',
    '--disable-default-apps',
    '--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE tauri.localhost, EXCLUDE ipc.localhost"',
  ]
}
async function run(kind, release, roundNumber) {
  const temp = fs.realpathSync(os.tmpdir())
  const base = fs.mkdtempSync(path.join(temp, 'nmodm-benchmark-'))
  const home = path.join(base, 'portable')
  let child, cdp
  let errors = ''
  try {
    fs.mkdirSync(home)
    const exe = stageApp(home, kind, release)
    const profile = fixtures(base, home)
    const staged = path.join(base, 'synthetic')
    const state = stageMods(staged)
    const debugPort = await port()
    const switches = browserSwitches(debugPort)
    const args =
      kind === 'electron'
        ? switches.map((s) => s.replaceAll('"', '')).concat('--user-data-dir=' + path.join(home, '.nmodm/chromium'))
        : []
    const opts = {
      cwd: home,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: environment(home, profile, switches),
    }
    const begin = performance.now()
    child = spawn(exe, args, opts)
    child.stderr.on('data', (chunk) => {
      errors = (errors + chunk.toString()).slice(-4096)
    })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    let ready
    // WebView2 may advertise the target while swapping the first navigation's context.
    for (let attempt = 0; !ready; attempt++) {
      cdp = await attach(child, debugPort, kind, home)
      try {
        ready = await cdp.evaluate(dashboardReady)
      } catch (err) {
        if (attempt >= 4 || !/context was destroyed|cannot find context|page closed/i.test(err.message)) throw err
        cdp.close()
        cdp = null
      }
    }
    const readyMs = round(performance.now() - begin)
    assert.equal(ready.game, 'nightreign')
    await delay(idleMs)
    const usage = memory(child, debugPort)
    const target = path.join(home, 'Mods')
    if (fs.existsSync(target)) {
      assert.equal(fs.realpathSync(target), target)
      assert.equal(fs.readdirSync(target).length, 0)
      fs.rmdirSync(target)
    }
    assert.equal(path.dirname(fs.realpathSync(staged)), base)
    assert.equal(path.dirname(target), home)
    fs.renameSync(staged, target)
    save(path.join(home, 'me3p/mods-state.json'), state)
    await delay(1200)
    const mods = await cdp.evaluate(scanAndCompare)
    assert.equal(mods.count, 1000)
    assert.equal(mods.active, 1000)
    assert.equal(mods.collisions, 100)
    assert.equal(mods.contributors, 1000)
    return {
      kind,
      roundNumber,
      readyMs,
      ...usage,
      ...mods,
      scanMs: round(mods.scanMs),
      conflictMs: round(mods.conflictMs),
      ...ready,
    }
  } catch (err) {
    if (!release && errors) console.error(errors.replace(/ws:\/\/\S+/g, '[local debugger]').slice(-1500))
    throw err
  } finally {
    await shutdown(child, cdp)
    clean(base, temp)
  }
}
function medians(results, kind) {
  const subset = results.filter((item) => item.kind === kind)
  const metrics = ['readyMs', 'workingMiB', 'privateMiB', 'scanMs', 'conflictMs']
  return Object.fromEntries(
    metrics.map((key) => {
      const values = subset.map((row) => row[key]).sort((a, b) => a - b)
      return [key, values[Math.floor(values.length / 2)]]
    }),
  )
}
async function main() {
  assert.equal(process.platform, 'win32')
  const options = process.argv.slice(2)
  assert.ok(options.every((s) => ['--release', '--electron-only', '--native-only'].includes(s)))
  const release = options.includes('--release')
  const rounds = release ? 3 : 1
  if (release) assert.equal(options.length, 1, 'Release benchmark always uses the complete matrix')
  const kinds = options.includes('--electron-only')
    ? ['electron']
    : options.includes('--native-only')
      ? ['native']
      : ['electron', 'native']
  if (kinds.includes('electron')) {
    assertProjectFile(legacyAsar)
    assert.equal(sha256(fs.readFileSync(legacyAsar)), baselineDigest, 'Expected the verified project ASAR')
  }
  if (kinds.includes('native')) {
    const input = path.join(project, 'src-tauri/target', release ? 'release' : 'debug', 'nmodm.exe')
    assertProjectFile(input)
    nativeBytes = fs.readFileSync(input)
  }
  const instrument = {
    release,
    rounds,
    nativeVersion: config().version,
    electronVersion,
    legacyVersion,
    nativeDigest: nativeBytes && sha256(nativeBytes),
    legacyDigest: kinds.includes('electron') ? baselineDigest : undefined,
    idleMs,
    os: os.release(),
    cpu: os.cpus()[0].model,
    ramGiB: round(os.totalmem() / 2 ** 30),
  }
  console.log(JSON.stringify(instrument))
  const results = []
  for (let n = 1; n <= rounds; n++) {
    for (const kind of n % 2 ? kinds : [...kinds].reverse()) {
      const row = await run(kind, release, n)
      results.push(row)
      console.log(JSON.stringify(row))
    }
  }
  const summary = Object.fromEntries(kinds.map((kind) => [kind, medians(results, kind)]))
  console.log(JSON.stringify({ summary }))
}
module.exports = {
  stageApp,
  fixtures,
  browserSwitches,
  environment,
  attach,
  dashboardReady,
  port,
  shutdown,
  clean,
  copy,
  baselineDigest,
  legacyVersion,
  electronVersion,
}
if (require.main === module)
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
