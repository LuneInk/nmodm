/**
 * Exercise the actual Windows desktop binary in a fresh portable directory.
 * No mock bridge, game, live account, online check or real save is needed.
 * The debugger binds only during this test, on an ephemeral loopback port.
 */
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const net = require('node:net')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const project = path.resolve(__dirname, '..')
const build = process.argv.includes('--release') ? 'release' : 'debug'
const dev = process.argv.includes('--dev')
const output = process.env.NMODM_TEST_OUTPUT
const close = async (child) => {
  if (!child || child.exitCode != null || child.signalCode) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill()
  await Promise.race([exited, delay(2500)])
}
async function endpoint() {
  const server = net.createServer()
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}
async function connect(port, child) {
  let failure
  for (let i = 0; i < 120; i++) {
    if (child.exitCode != null) throw Error('App exited with code ' + child.exitCode)
    try {
      const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 1800 })
      for (let j = 0; j < 80; j++) {
        const page = browser
          .contexts()
          .flatMap((context) => context.pages())
          .find((p) =>
            dev
              ? /^http:\/\/localhost:1420(?:\/|$)/.test(p.url())
              : /^https?:\/\/tauri\.localhost(?:\/|$)/.test(p.url()),
          )
        if (page) return { browser, page }
        await delay(150)
      }
      const urls = browser.contexts().flatMap((ctx) => ctx.pages().map((p) => p.url()))
      await browser.close().catch(() => {})
      failure = Error('No Tauri page. Found ' + urls)
      break
    } catch (e) {
      failure = e
    }
    await delay(130)
  }
  throw failure
}
async function capture(page, name) {
  if (!output) return
  await fs.mkdir(output, { recursive: true })
  // Under WebView2 app zoom, Playwright's viewport clip uses unzoomed DIPs.
  // Capture the full emulated surface so the right and bottom stay visible.
  if (name.startsWith('en-zoom') || name.endsWith('-en-small')) {
    const cdp = await page.context().newCDPSession(page)
    try {
      const { data } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: false,
      })
      const image = Buffer.from(data, 'base64')
      await fs.writeFile(path.join(output, name + '.png'), image)
      return
    } finally {
      await cdp.detach()
    }
  }
  await page.screenshot({
    path: path.join(output, name + '.png'),
    animations: 'disabled',
    scale: 'css',
    timeout: 5000,
  })
}
async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nmodm-native-'))
  let app, browser, page, server
  try {
    const home = path.join(root, '公测 单机版')
    const exe = path.join(home, 'nmodm.exe')
    const original = process.env.NMODM_TEST_PACKAGE
    if (dev) {
      assert.equal(build, 'debug')
      assert(!original, 'Dev smoke requires the local debug executable')
      // A developer may already be running this checkout on Tauri's fixed port.
      // Only reuse the renderer when explicitly requested. The test always
      // starts its own isolated desktop process, settings and WebView profile.
      if (!process.argv.includes('--reuse-dev-server')) {
        const { createServer } = await import('vite')
        server = await createServer({
          configFile: path.join(project, 'vite.config.mts'),
          mode: 'tauri',
          logLevel: 'warn',
        })
        await server.listen()
      }
    }
    await fs.mkdir(home)
    if (process.argv.includes('--zip')) {
      assert.equal(build, 'release', 'ZIP tests require --release')
      assert(!original, 'Use --zip or NMODM_TEST_PACKAGE, but not both')
      const { verifyNative } = require('./verify-native.cjs')
      const { entries, digest } = verifyNative(project, undefined, { contents: true })
      for (const [name, data] of entries) {
        const destination = path.join(home, name)
        await fs.mkdir(path.dirname(destination), { recursive: true })
        await fs.writeFile(destination, data, { flag: 'wx' })
      }
      console.log('Verified and staged', entries.size, 'files from ZIP with SHA-256', digest)
    } else if (original) {
      assert.equal(build, 'release', 'Package tests require --release')
      const { regular, sourceFiles, config } = require('./verify-native.cjs')
      const { files } = sourceFiles(config())
      // An extracted folder may already have been run. Never copy local
      // preferences, credentials, browser data, games or mods into the test.
      for (const [name, expected] of files) {
        const from = path.join(original, name)
        const into = path.join(home, name)
        assert.equal(regular(from).size, expected.length, 'Unexpected size for ' + name)
        const contents = await fs.readFile(from)
        assert(contents.equals(expected), 'Extracted bytes differ for ' + name)
        await fs.mkdir(path.dirname(into), { recursive: true })
        await fs.writeFile(into, contents, { flag: 'wx' })
      }
      console.log('Validated and staged', files.size, 'files from the extracted release')
    } else {
      await fs.copyFile(path.join(project, 'src-tauri', 'target', build, 'nmodm.exe'), exe)
      await fs.cp(path.join(project, 'resources', 'engines'), path.join(home, 'resources', 'engines'), {
        recursive: true,
      })
    }
    const save = (file, value) => fs.writeFile(path.join(home, file), JSON.stringify(value))
    // Ensure a deterministic empty Steam library. Never consult the real one.
    const steam = path.join(home, 'fixture-steam')
    await fs.mkdir(steam)
    await save('manager-preferences.json', {
      steamPath: steam,
      checkApp: false,
      checkMe3: false,
      checkMods: false,
    })
    await fs.writeFile(path.join(steam, 'steam.exe'), 'test fixture, never executed')
    const sandbox = path.join(root, 'temp-user')
    const isolatedEnv = {
      ...process.env,
      APPDATA: path.join(sandbox, 'Roaming'),
      LOCALAPPDATA: path.join(sandbox, 'Local'),
    }
    // Do not pass the operator's optional updater or provider configuration
    // to an isolated test, including an IPC-triggered second instance.
    for (const key of Object.keys(isolatedEnv)) {
      if (['NMODM_SEAMLESS_TOKEN', 'NMODM_NEXUS_APPLICATION'].includes(key.toUpperCase())) delete isolatedEnv[key]
    }
    for (const folder of [isolatedEnv.APPDATA, isolatedEnv.LOCALAPPDATA]) await fs.mkdir(folder, { recursive: true })
    // Start a new native process, WebView, and IPC observer each time. The
    // fixture directory and the settings it contains survive a normal exit.
    const boot = async (afterRestart) => {
      let repeat
      const port = await endpoint()
      const started = Date.now()
      app = spawn(exe, [], {
        cwd: home,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...isolatedEnv,
          // The opt-in OLE file drop needs a visible, hit-testable target.
          // All unattended development fixtures stay hidden.
          NMODM_QA_HIDDEN: process.argv.includes('--drop') ? undefined : '1',
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
            '--remote-debugging-address=127.0.0.1 --remote-debugging-port=' +
            port +
            ' --disable-background-timer-throttling --disable-renderer-backgrounding',
        },
      })
      app.on('error', (err) => console.error(err))
      const logs = []
      for (const stream of [app.stdout, app.stderr]) stream.on('data', (v) => logs.push(v.toString()))
      try {
        ;({ browser, page } = await connect(port, app))
      } catch (e) {
        console.error(logs.join('').slice(-2000))
        throw e
      }
      const faults = []
      const requests = new Set()
      let pageNumber = 1
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) pageNumber++
      })
      // Only record operation names, never IPC arguments, tokens or request headers.
      const operation = (request) => {
        try {
          const data = request.postDataJSON()
          return data?.channel === 'games:invoke' ? data.args?.[1] : data?.channel
        } catch {
          return new URL(request.url()).pathname
        }
      }
      let lastIpc = Date.now()
      let logReads = 0
      const finish = (request) => {
        if (requests.delete(request)) lastIpc = Date.now()
      }
      page.on('requestfinished', finish)
      page.on('requestfailed', (request) => {
        if (requests.has(request)) {
          const error = ['IPC failed on document', pageNumber, operation(request), request.failure()?.errorText].join(
            ' ',
          )
          console.error(error)
          faults.push(error)
        }
        finish(request)
      })
      const settled = async () => {
        const start = Date.now()
        while (requests.size || Date.now() - lastIpc < 200) {
          if (Date.now() - start > 8000)
            throw Error('Desktop did not become idle: ' + [...requests].map((r) => new URL(r.url()).pathname))
          await delay(40)
        }
      }
      page.on('pageerror', (e) => faults.push(e.message))
      page.on('request', (request) => {
        const url = new URL(request.url())
        if (url.host === 'ipc.localhost') {
          requests.add(request)
          if (operation(request) === 'launch:log') logReads++
        }
        if (
          ['http:', 'https:'].includes(url.protocol) &&
          !['ipc.localhost', 'tauri.localhost', ...(dev ? ['localhost:1420'] : [])].includes(url.host)
        )
          faults.push('Unexpected external renderer request to ' + url.origin)
      })
      page.on('console', (msg) => {
        if (msg.type() === 'warning') {
          if (msg.text().startsWith('Blocked aria-hidden')) faults.push(msg.text().slice(0, 700))
          else console.warn('WebView2 warning', msg.text().slice(0, 240))
        }
        if (msg.type() === 'error' || /Couldn't find callback id|IPC custom protocol failed/.test(msg.text())) {
          console.error(
            'Document',
            pageNumber,
            'active requests',
            [...requests].map(operation),
            msg.text().slice(0, 100),
          )
          faults.push([msg.text().slice(0, 400), msg.location().url?.slice(0, 200)])
        }
      })
      page.setDefaultTimeout(9000)
      await page.waitForFunction(() => !!window.electronAPI && document.querySelector('.mod-workspace .launch-dock'), null, {
        timeout: 14000,
        polling: 100,
      })
      await page.waitForFunction(() => document.querySelector('.launch-dock .hero-launch')?.dataset.state !== 'checking', null, {
        polling: 100,
      })
      console.log('Desktop and workspace ready after', Date.now() - started, 'ms')
      const win = await page.evaluate(() => ({
        width: innerWidth,
        height: innerHeight,
        monitor: [screen.availWidth, screen.availHeight],
        dpi: devicePixelRatio,
      }))
      const title = await page.title()
      console.log('WebView2 window', win, page.url(), title)
      assert.match(title, /Nmodm/i)
      assert.equal(await page.locator('vite-error-overlay').count(), 0)
      assert(
        win.width <= win.monitor[0] + 1 && win.height <= win.monitor[1] + 1,
        'Startup window exceeds monitor work area',
      )
      const api = (method, ...args) => page.evaluate(([name, a]) => window.electronAPI[name](...a), [method, args])
      const invoke = async (game, channel, ...args) => {
        const r = await api('invokeGame', game, channel, args)
        assert.equal(r.success, true, channel + ': ' + JSON.stringify(r).slice(0, 280))
        return r.data
      }
      assert.equal(await api('getAppVersion'), require('../src-tauri/tauri.conf.json').version)
      if (afterRestart) {
        await afterRestart({ page, api, invoke, settled })
      } else if (process.argv.includes('--local-install')) {
        repeat = await require('./smoke-native-local.cjs')({ page, api, invoke, home, capture, settled })
      } else {
        assert.equal((await api('getGames')).data.activeGameId, 'elden-ring')
        await page.locator('.mods-page[data-game="elden-ring"]').waitFor()
        await capture(page, 'elden-ring-first')
        // Run the legacy and game-specific cases through the normal selector.
        await require('./smoke-workspace.cjs').switchGame(page, 'nightreign')
        await page.locator('.mods-page[data-game="nightreign"]').waitFor()
        await settled()
        assert.equal((await api('getGames')).data.activeGameId, 'nightreign')
        assert.equal((await invoke('nightreign', 'game:workspace')).profileId, 'default')
        assert.equal((await invoke('nightreign', 'game:engine', 'default', { op: 'status' })).engine, 'me3')
        const checks = await invoke('nightreign', 'game:diagnostics', 'default', 'preflight')
        assert.equal(checks.ok, false)
        assert.ok(
          checks.issues.some((i) => i.code === 'game-missing'),
          JSON.stringify(checks),
        )
        assert.equal((await api('invokeGame', 'elden-ring', 'game:workspace', [])).success, false)
        assert.equal((await api('invokeGame', 'nightreign', 'game:diagnostics', ['default', 'record'])).success, false)
        assert.equal(
          (await api('invokeGame', 'nightreign', 'game:vault', ['default', { action: 'inspect', source: exe }]))
            .success,
          false,
        )
        await capture(page, 'launch-zh')
        console.log(
          'Validated native bridge, workspace, engine, missing executable, stale IDs and file-picker restrictions',
        )
        if (process.argv.includes('--reload-race')) {
          // Count actual WebView requests across a complete polling interval.
          const idleConsole = async () => {
            await settled()
            const start = logReads
            await delay(1450)
            assert.equal(logReads, start, 'A folded idle console started an unexpected IPC read')
          }
          await idleConsole()
          const consoleButton = page.locator('[aria-controls="runtime-console"]')
          const previous = logReads
          await consoleButton.click()
          await page.waitForEvent('request', {
            predicate: (req) => operation(req) === 'launch:log' && logReads >= previous + 2,
            timeout: 4500,
          })
          await consoleButton.click()
          await idleConsole()
          console.log('Checked idle, expanded and folded log reads on a real WebView')
          const modes = ['before-direct', 'after-key', 'before-key', 'after-direct']
          for (let n = 0; n < 4 * modes.length; n++) {
            const mode = modes[n % modes.length]
            await settled()
            const before = pageNumber
            console.log('Overlapping log read and navigation', n + 1, mode)
            const [, result] = await Promise.all([
              page.waitForEvent('domcontentloaded'),
              page.evaluate((mode) => {
                const read = () => window.electronAPI.getLaunchLog('nightreign')
                const pending = mode.startsWith('before') ? read() : null
                if (mode.endsWith('direct')) window.location.reload()
                else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', cancelable: true }))
                return pending ?? read()
              }, mode),
            ])
            assert.equal(result.success, mode.startsWith('before'), 'Unexpected log read result for ' + mode)
            if (!result.success) assert.match(result.error, /reloading/)
            await page.waitForFunction(() => !!window.electronAPI && document.querySelector('.mod-workspace .launch-dock'))
            assert.equal(pageNumber, before + 1, 'Expected exactly one new document for ' + mode)
          }
        } else if (process.argv.includes('--workspace')) {
          repeat = await require('./smoke-native-workspace.cjs')({ page, api, invoke, home, capture, settled })
        } else if (process.argv.includes('--management')) {
          repeat = await require('./smoke-native-management.cjs')({ page, api, invoke, home, capture, settled })
        } else if (process.argv.includes('--parity')) {
          repeat = await require('./smoke-native-parity.cjs')({ page, api, invoke, home, capture, settled })
        } else if (process.argv.includes('--design')) {
          await require('./smoke-native-design.cjs')({
            page,
            app,
            api,
            invoke,
            home,
            output,
            settled,
          })
        } else if (process.argv.includes('--drop')) {
          repeat = await require('./smoke-native-drop.cjs')({ page, app, home, invoke, api, capture, settled })
        } else if (process.argv.includes('--picker')) {
          repeat = await require('./smoke-native-picker.cjs')({ page, home, capture, settled })
        } else if (process.argv.includes('--covers')) {
          await require('./smoke-native-covers.cjs')({ page, api, invoke, home, capture, settled })
        } else if (!process.argv.includes('--quick')) {
          const suite = require('./smoke-native-flows.cjs')
          repeat = await suite({
            page,
            browser,
            exe,
            app,
            invoke,
            api,
            home,
            capture,
            save,
            isolatedEnv,
            output,
            settled,
          })
        }
      }
      await settled()
      assert.deepEqual(faults, [])
      // Only use forced termination as cleanup after a failure.
      assert.equal(app.exitCode, null, 'App exited before receiving close')
      const exited = new Promise((resolve) => app.once('exit', resolve))
      await page
        .evaluate(() => window.electronAPI.close())
        .catch((e) => {
          if (!/closed|destroyed/i.test(e.message)) throw e
        })
      const code = await Promise.race([exited, delay(10000, 'timeout', { ref: false })])
      assert.equal(code, 0, 'Window must close normally')
      console.log('Windows desktop smoke passed, clean exit code 0')
      await browser.close().catch(() => {})
      page = browser = app = undefined
      return repeat
    }
    const repeat = await boot()
    if (repeat) await boot(repeat)
  } catch (e) {
    if (page) {
      console.error(
        (
          await page
            .locator('body')
            .innerText({ timeout: 1800 })
            .catch(() => '?')
        ).slice(0, 850),
      )
      await capture(page, 'failed').catch(() => {})
    }
    throw e
  } finally {
    if (page) await page.evaluate(() => window.electronAPI?.close()).catch(() => {})
    if (browser) await browser.close().catch(() => {})
    if (app && app.exitCode == null)
      await Promise.race([new Promise((resolve) => app.once('exit', resolve)), delay(850)])
    await close(app)
    if (server) await server.close()
    const safe = path.resolve(root)
    assert.equal(path.dirname(safe), path.resolve(os.tmpdir()))
    assert.match(path.basename(safe), /^nmodm-native-[a-z0-9]+$/i)
    await fs.rm(safe, { recursive: true, force: true, maxRetries: 8, retryDelay: 350 })
  }
}
run().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
