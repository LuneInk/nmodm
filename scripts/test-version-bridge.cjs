'use strict'
// Offline, real renderer IPC, three fresh process trees. Only named synthetic
// configuration files cross versions. No save data, launchers or account state.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn } = require('node:child_process')
const { parse } = require('smol-toml')
const { config, regular, sha256 } = require('./verify-native.cjs')
const {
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
} = require('./benchmark-native.cjs')

const project = path.resolve(__dirname, '..')
const game = 'nightreign'
const name = '中文 兼容方案'
const mods = ['A 通用', 'B 补丁', 'C 覆盖']
const [a, b, c] = mods
const asset = (id) => 'Mods/' + id + '/parts/fixture.dcx'
const bytes = (id) => Buffer.from('Synthetic local fixture ' + id)
const before = {
  default: [
    [b, true],
    [c, false],
    [a, true],
  ],
  named: [
    [c, true],
    [a, true],
    [b, false],
  ],
}
const after = {
  default: [
    [c, true],
    [a, false],
    [b, true],
  ],
  named: [
    [b, true],
    [c, false],
    [a, true],
  ],
}
const index = 'Games/nightreign/profiles/index.json'
const defaults = ['me3p/mods-state.json', 'me3p/config.toml', 'Mods/current.me3', 'Mods/external_mods.json']
const managed = (id) => 'Games/nightreign/profiles/' + id + '.me3'
const files = (id) => [...mods.map(asset), ...defaults, index, managed(id), managed(id) + '.bak']

function nativeSource() {
  const source = process.env.NMODM_TEST_PACKAGE
  const resourceRoot = source ? path.resolve(source) : project
  const input = path.join(resourceRoot, source ? 'Nmodm.exe' : 'src-tauri/target/release/nmodm.exe')
  assert.ok(regular(input).size <= 160 * 2 ** 20)
  const image = fs.readFileSync(input)
  return { image, resourceRoot, version: config().version, digest: sha256(image), package: !!source }
}

function read(home, file) {
  const input = path.join(home, file)
  assert.ok(regular(input).size <= 2 ** 21)
  return fs.readFileSync(input)
}
function snapshot(home, list) {
  return Object.fromEntries(list.map((file) => [file, sha256(read(home, file))]))
}
function transfer(source, target, id, expected) {
  assert.deepEqual(snapshot(source, files(id)), expected)
  for (const file of files(id)) copy(path.join(source, file), path.join(target, file))
  assert.deepEqual(snapshot(target, files(id)), expected)
}

async function coldStart(base, label, native, action) {
  const kind = native ? 'native' : 'electron'
  const home = path.join(base, label)
  fs.mkdirSync(home, { recursive: true })
  const exe = stageApp(home, kind, true, native?.image, native?.resourceRoot)
  const profile = fixtures(home, home)
  const debugPort = await port()
  const switches = browserSwitches(debugPort)
  const args = native
    ? []
    : switches.map((s) => s.replaceAll('"', '')).concat('--user-data-dir=' + path.join(home, '.nmodm/chromium'))
  let child, cdp, ready
  try {
    child = spawn(exe, args, {
      cwd: home,
      windowsHide: true,
      stdio: 'ignore',
      env: environment(home, profile, switches),
    })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    for (let attempt = 0; !ready; attempt++) {
      cdp = await attach(child, debugPort, kind, home)
      try {
        ready = await cdp.evaluate(dashboardReady)
      } catch (error) {
        if (attempt >= 4 || !/context was destroyed|cannot find context|page closed/i.test(error.message)) throw error
        cdp.close()
        cdp = null
      }
    }
    assert.equal(ready.game, game)
    const version = await cdp.evaluate(() => window.electronAPI.getAppVersion())
    assert.equal(version, native?.version || legacyVersion)
    const invoke = async (channel, ...args) => {
      const request = JSON.stringify([game, channel, args])
      const reply = await cdp.evaluate('() => window.electronAPI.invokeGame(...' + request + ')')
      assert.ok(reply?.success, label + ' ' + channel + ' ' + (args[0] || '') + ' ' + (reply?.error || 'failed'))
      return reply.data
    }
    const manager = (...args) => invoke('game:manager', ...args)
    const profiles = (op, ...args) => invoke('game:profiles-' + op, ...args)
    await action({ manager, profiles, home })
    if (native) {
      // A direct profile change also wakes the resident Mod list. Wait for
      // its debounced watcher and preflight reads before requesting close.
      // The host deliberately refuses close while a command holds its lock.
      await cdp.evaluate(async () => {
        const started = performance.now()
        let last = started
        const observer = new PerformanceObserver(entries => {
          if (entries.getEntries().some(entry => new URL(entry.name).hostname === 'ipc.localhost'))
            last = performance.now()
        })
        observer.observe({ type: 'resource' })
        try {
          while (performance.now() - started < 10000) {
            await new Promise(resolve => setTimeout(resolve, 80))
            const idle = document.querySelector('.mods-page[data-syncing="false"] .hero-launch:enabled')
            if (idle && performance.now() - last >= 500) return true
          }
          throw Error('The Mod workspace did not settle after the cross-version edits')
        } finally {
          observer.disconnect()
        }
      })
    }
  } finally {
    await shutdown(child, cdp)
  }
  assert.equal(child.exitCode, 0, label + ' did not exit cleanly')
  console.log(
    JSON.stringify({
      phase: label,
      version: native?.version || legacyVersion,
      browser: ready.browser,
      cleanExit: true,
    }),
  )
}

function expectRows(rows, expected) {
  assert.deepEqual(
    rows.map((row) => [row.id, row.enabled]),
    expected,
  )
  for (const row of rows) {
    assert.equal(row.source, row.id)
    assert.equal(row.isExternal, false)
    assert.ok(!row.missing)
  }
  const enabled = rows.filter((row) => row.enabled)
  assert.equal(enabled[1].loadAfter?.[0]?.id, enabled[0].id)
}
async function inventory(session, profileId) {
  const state = await session.manager('inventory')
  assert.equal(state.catalog.activeId, profileId)
  assert.equal(path.resolve(state.modsPath), path.join(session.home, 'Mods'))
  const file = profileId === 'default' ? defaults[1] : managed(profileId)
  assert.equal(path.resolve(state.profilePath), path.join(session.home, file))
  assert.deepEqual(state.natives, [])
  assert.deepEqual(state.packages.map(({ id }) => id).sort(), mods)
  assert.ok(typeof state.revision === 'string' && state.revision.length > 0)
  return state
}
async function edit(session, profileId, expected, next) {
  const state = await inventory(session, profileId)
  if (expected) expectRows(state.packages, expected)
  const enabled = next.filter(([, on]) => on)
  const packages = next.map(([id, on]) => {
    const row = { ...state.packages.find((r) => r.id === id), enabled: on }
    delete row.loadAfter
    if (id === enabled[1][0]) row.loadAfter = [{ id: enabled[0][0], optional: false }]
    return row
  })
  const saved = await session.manager('inventory-save', state.revision, { packages, natives: [] })
  assert.notEqual(saved.revision, state.revision)
  expectRows((await inventory(session, profileId)).packages, next)
}

function verifyDisk(home, id, expected) {
  for (const mod of mods) assert.deepEqual(read(home, asset(mod)), bytes(mod))
  const registry = JSON.parse(read(home, index))
  assert.equal(registry.activeId, id)
  assert.equal(registry.gameId, game)
  assert.deepEqual(
    registry.profiles.map((v) => [v.id, v.name]),
    [[id, name]],
  )
  expectRows(JSON.parse(read(home, defaults[0])).packages, expected.default)
  const external = JSON.parse(read(home, defaults[3]))
  assert.deepEqual(external.packages, {})
  assert.deepEqual(external.natives, {})
  for (const file of [defaults[1], defaults[2], managed(id)]) {
    const doc = parse(read(home, file).toString('utf8'))
    const enabled = doc.packages.filter((entry) => entry.enabled !== false)
    const want = file === managed(id) ? expected.named : expected.default
    assert.deepEqual(
      enabled.map((v) => v.id),
      want.filter(([, on]) => on).map(([mod]) => mod),
    )
    if (file === managed(id)) {
      assert.equal(doc.mem_patch, true)
      assert.equal(doc.start_online, false)
      assert.deepEqual(
        doc.packages.map((v) => [v.id, v.enabled !== false]),
        want,
      )
    }
    for (const entry of doc.packages) {
      const location = entry.path || entry.source
      assert.ok(location && !path.isAbsolute(location), 'Mod paths must relocate with the portable application')
      assert.equal(path.resolve(home, path.dirname(file), location), path.join(home, 'Mods', entry.id))
    }
  }
  parse(read(home, managed(id) + '.bak').toString('utf8'))
}

async function main() {
  assert.equal(process.platform, 'win32')
  const native = nativeSource()
  const temp = fs.realpathSync(os.tmpdir())
  const base = fs.mkdtempSync(path.join(temp, 'nmodm-benchmark-'))
  const old = '旧版 建档'
  const current = '原生版 编辑'
  const check = '旧版 复核'
  const original = path.join(base, old)
  const edited = path.join(base, current)
  const reopened = path.join(base, check)
  let id
  try {
    for (const mod of mods) {
      const file = path.join(original, asset(mod))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, bytes(mod), { flag: 'wx' })
    }
    await coldStart(base, old, null, async (session) => {
      await edit(session, 'default', null, before.default)
      const item = await session.profiles('create', name)
      id = item.id
      assert.match(id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
      await session.profiles('activate', id)
      await edit(session, id, null, before.named)
      const profile = await session.manager('profile', id)
      await session.manager('profile-save', id, profile.version, { mem_patch: true, start_online: false })
    })
    verifyDisk(original, id, before)
    const previous = snapshot(original, files(id))
    transfer(original, edited, id, previous)
    await coldStart(base, current, native, async (session) => {
      assert.deepEqual(snapshot(edited, files(id)), previous, 'Startup must preserve legacy files')
      const detail = await session.manager('profile', id)
      assert.equal(detail.name, name)
      assert.equal(detail.options.mem_patch, true)
      await edit(session, id, before.named, after.named)
      assert.deepEqual(snapshot(edited, defaults), snapshot(original, defaults))
      const named = snapshot(edited, [managed(id)])
      await session.profiles('activate', 'default')
      await edit(session, 'default', before.default, after.default)
      assert.deepEqual(snapshot(edited, [managed(id)]), named)
      await session.profiles('activate', id)
    })
    verifyDisk(edited, id, after)
    const next = snapshot(edited, files(id))
    assert.equal(next[managed(id) + '.bak'], previous[managed(id) + '.bak'])
    for (const key of [...defaults.slice(0, 3), managed(id)]) assert.notEqual(previous[key], next[key])
    transfer(edited, reopened, id, next)
    await coldStart(base, check, null, async (session) => {
      assert.deepEqual(snapshot(reopened, files(id)), next, 'Rollback startup must preserve native files')
      const detail = await session.manager('profile', id)
      assert.equal(detail.name, name)
      assert.equal(detail.options.mem_patch, true)
      expectRows((await inventory(session, id)).packages, after.named)
      await session.profiles('activate', 'default')
      expectRows((await inventory(session, 'default')).packages, after.default)
      await session.profiles('activate', id)
    })
    verifyDisk(reopened, id, after)
    assert.deepEqual(snapshot(original, files(id)), previous)
    assert.deepEqual(snapshot(edited, files(id)), next)
    const stable = files(id).filter((key) => key !== index)
    assert.deepEqual(snapshot(reopened, stable), snapshot(edited, stable))
    const digest = (snapshot) => sha256(Buffer.from(JSON.stringify(Object.values(snapshot))))
    console.log(
      JSON.stringify({
        ok: true,
        legacyVersion,
        electronVersion,
        legacyDigest: baselineDigest,
        nativeVersion: native.version,
        nativeDigest: native.digest,
        packaged: native.package,
        profiles: 2,
        mods: mods.length,
        files: files(id).length,
        before: digest(previous),
        after: digest(next),
      }),
    )
  } finally {
    clean(base, temp)
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
