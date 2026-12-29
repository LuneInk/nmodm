/** Windows WebView2 integration tests. All files live inside the process fixture.
 * Never click the launch button or allow an OS dialog during unattended tests. */
const assert = require('node:assert/strict')
const { allDestinations, chooseView } = require('./smoke-workspace.cjs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const run = promisify(require('node:child_process').execFile)
const { setTimeout: delay } = require('node:timers/promises')

module.exports = async function flows({ page, exe, invoke, api, home, capture, isolatedEnv, output, settled }) {
  const wait = (fn, arg) => page.waitForFunction(fn, arg, { polling: 80, timeout: 16000 })
  const shot = (name) => capture(page, name)
  const ready = async () => {
    await wait(
      () =>
        window.electronAPI &&
        document.querySelector('.mods-page') &&
        document.querySelector('.hero-status') &&
        document.querySelector('.hero-status').dataset.state !== 'checking',
    )
  }
  const reload = async () => {
    await settled()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await ready()
  }
  const nav = async (id) => {
    const verifyActive = await chooseView(page, id)
    await wait((id) => {
      const view = document.querySelector('.app-page[data-view="' + id + '"]')
      return (
        view &&
        !view.querySelector('.ui-loading,:scope > [aria-busy="true"]') &&
        view.innerText.length > 5 &&
        !view.querySelector('.ui-busy')
      )
    }, ['vault', 'downloads'].includes(id) ? 'library' : id === 'me3' ? 'settings' : id)
    if (id === 'mods') await ready()
    if (id === 'me3')
      await wait(() => {
        const el = document.querySelector('.kit-location .can-copy')
        return el && !/Loading|加载中|正在加载/.test(el.innerText)
      })
    await delay(110)
    await verifyActive()
  }
  const sidebar = process.argv.includes('--side')
  if (sidebar) {
    await nav('settings')
    await page.locator('.settings-page').getByRole('group', { name: '导航位置', exact: true }).getByRole('button', { name: '左侧' }).click()
    await page.locator('.desk-frame[data-navigation=left]').waitFor()
    await nav('mods')
  }
  const pages = await allDestinations(page)
  assert(!pages.includes('lan'))
  for (const required of [
    'mods',
    'profiles',
    'vlan',
    'misc',
    'games',
    'settings',
  ])
    assert(pages.includes(required), 'Missing navigation item ' + required)
  assert.equal(pages.length, 6)
  assert(!pages.includes('diagnostics') && !pages.includes('library'))
  pages.push('diagnostics', 'downloads')
  assert(!pages.includes('welcome'))
  const metrics = []
  const inspect = async (id, size) => {
    const view = await page.evaluate(() => {
      const root = document.querySelector('.app-page[data-view]')
      const truncation = []
      for (const el of [document.documentElement, document.body, root, ...root.querySelectorAll('*')]) {
        if (el.clientWidth < 30 || el.scrollWidth - el.clientWidth <= 3) continue
        const css = getComputedStyle(el)
        if (css.overflowX === 'auto' || css.overflowX === 'scroll' || css.textOverflow === 'ellipsis') continue
        if (['INPUT', 'SELECT', 'TEXTAREA', 'CODE', 'PRE'].includes(el.tagName)) continue
        truncation.push([
          el.tagName + '.' + el.className,
          el.scrollWidth - el.clientWidth,
          (el.innerText || '').slice(0, 40),
        ])
      }
      return {
        width: innerWidth,
        height: innerHeight,
        scale: devicePixelRatio,
        docWidth: document.documentElement.scrollWidth,
        viewWidth: root.clientWidth,
        overflow: root.scrollWidth - root.clientWidth,
        truncation: truncation.slice(0, 12),
        text: root.innerText.slice(0, 160),
        alerts: [...root.querySelectorAll('[role="alert"]')].map((el) => el.innerText.slice(0, 180)).filter(Boolean),
      }
    })
    metrics.push({ id, size, ...view })
    if (output) await fs.writeFile(path.join(output, 'layout.json'), JSON.stringify(metrics, null, 2))
    assert.equal(view.docWidth, view.width, 'Unexpected root overflow on ' + id)
    assert(view.overflow <= 4, 'Unexpected view overflow on ' + id)
    assert.deepEqual(
      view.truncation,
      [],
      'Clipped content in ' + id + ' / ' + size + ' ' + JSON.stringify(view.truncation),
    )
    assert(view.viewWidth > 260, 'View collapsed on ' + id)
    assert(
      !/TypeError|ReferenceError|Unexpected token|unhandled|undefined|未知管理操作|未知命令|not supported|Unknown (?:operation|command)/i.test(
        view.text + ' ' + view.alerts.join(' '),
      ),
      id + ' ' + JSON.stringify(view),
    )
    if (view.overflow > 4 || view.alerts.length) console.log(id, size, 'overflow', view.overflow, 'alerts', view.alerts)
    if (id !== 'diagnostics')
      assert.deepEqual(view.alerts, [], 'Unexpected error on ' + id + ': ' + view.alerts.join(', '))
    await shot(size + '-' + id)
  }
  await ready()
  assert.equal(await page.locator('.hero-status').getAttribute('data-state'), 'path')
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN')
  await inspect('mods', 'zh')
  for (const id of pages.filter((id) => id !== 'mods')) {
    await nav(id)
    await inspect(id, 'zh')
    if (id === 'diagnostics') {
      const group = page.locator('.diag > .ui-segments')
      for (const label of ['依赖关系', '联机核对', '二分排障', '启动预检']) {
        const button = group.getByRole('button', { name: label, exact: true })
        await button.click()
        await wait(
          (label) =>
            [...document.querySelectorAll('.diag > .ui-segments button')].some(
              (b) => b.innerText.trim() === label && b.getAttribute('aria-pressed') === 'true',
            ),
          label,
        )
        await shot('diag-' + label)
      }
    }
  }
  for (const id of ['quicklaunch', 'vault', 'me3']) {
    await nav(id)
    await inspect(id, 'zh')
  }
  console.log('Validated', pages.length + 3, 'Chinese views and four diagnostics panels')
  const game = 'nightreign'
  const prefs = (delta) => invoke(game, 'game:manager', 'preferences', 'manager', delta)
  const wrong = await api('saveGameInstallation', game, exe)
  assert.equal(wrong.success, false)
  const fixture = path.join(home, 'fixture-steam', '游戏目录', 'nightreign.exe')
  await fs.mkdir(path.dirname(fixture))
  await fs.writeFile(fixture, 'Inert fixture, not an executable')
  assert.equal((await api('saveGameInstallation', game, fixture)).success, true)
  assert.equal((await invoke(game, 'game:workspace')).executableReady, true)
  assert.equal((await api('setLanguage', 'en_US')).success, true)
  await reload()
  await wait(() => document.documentElement.lang === 'en')
  const report = await invoke(game, 'game:diagnostics', 'default', 'preflight')
  assert.equal(report.ok, true, JSON.stringify(report.issues))
  assert.equal(await page.locator('.hero-status').getAttribute('data-state'), 'ready')
  await shot('ready-en')
  // Check inter-process focus and explicit approval. Never accept this dialog.
  await run(exe, ['--game', game, '--profile', 'default', '--launch'], {
    cwd: home,
    windowsHide: true,
    env: { ...isolatedEnv, NMODM_QA_HIDDEN: '1' },
    timeout: 7000,
  })
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ state: 'visible' })
  await shot('shortcut')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await fs.readFile(fixture, 'utf8'), 'Inert fixture, not an executable')
  console.log('Checked single instance and cancelled shortcut confirmation')
  await nav('quicklaunch')
  const draft = page.locator('#preset-name')
  const initial = await draft.inputValue()
  const changed = '保留输入 draft'
  await draft.fill(changed)
  await page.getByText('Unsaved changes', { exact: true }).waitFor()
  await settled()
  await page.evaluate(() => {
    window.reloadBlocks = 0
    window.addEventListener('nmodm-reload-blocked', () => window.reloadBlocks++)
  })
  for (const [i, key] of ['F5', 'Control+r', 'context'].entries()) {
    if (key === 'context') await page.evaluate(() => window.location.reload())
    else await page.keyboard.press(key)
    await wait((n) => window.reloadBlocks === n, i + 1)
    assert.equal(await draft.inputValue(), changed)
  }
  await shot('reload-guard')
  await draft.fill(initial)
  await page.getByText('Unsaved changes', { exact: true }).waitFor({ state: 'hidden' })
  await settled()
  const refreshed = page.waitForEvent('domcontentloaded')
  await page.keyboard.press('F5')
  await refreshed
  await ready()
  assert.equal(await page.evaluate(() => typeof window.reloadBlocks), 'undefined')
  console.log('Draft survived F5, Ctrl+R and native reload. Clean F5 loaded a new document')
  // Start real log IPC and request refresh synchronously, before it can resolve.
  // A user edit must cancel the request even if the IPC completes a moment later.
  await settled()
  const duringRead = (edit) =>
    page.evaluate(
      ([id, edit]) => {
        window.pollCheck = true
        void window.electronAPI.getLaunchLog(id)
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, cancelable: true }))
        if (edit) window.dispatchEvent(new Event('beforeinput'))
      },
      [game, edit],
    )
  await duringRead(true)
  await delay(540)
  assert.equal(await page.evaluate(() => window.pollCheck), true)
  await settled()
  await Promise.all([page.waitForEvent('domcontentloaded'), duringRead(false)])
  await ready()
  assert.equal(await page.evaluate(() => typeof window.pollCheck), 'undefined')
  console.log('Verified a refresh overlapping log IPC, including cancellation on new input')
  const cdp = await page.context().newCDPSession(page)
  const emulate = async (width, height, scale) =>
    cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: scale,
      mobile: false,
      screenWidth: width,
      screenHeight: height,
    })
  if (sidebar) {
    await emulate(1080, 640, 1.5)
    await page.locator('.desk-frame[data-navigation=left]').waitFor()
    for (const id of pages) {
      await nav(id)
      await inspect(id, 'en-side')
    }
    await nav('mods')
  }
  await emulate(1040, 640, 1.5)
  await delay(220)
  await inspect('mods', 'en-small')
  assert.equal((await prefs({ zoom: 125 })).manager.zoom, 125)
  // WebView2 applies app zoom on top of emulation. Check the *actual* viewport.
  await wait(() => Math.abs(innerWidth - 832) <= 1 && Math.abs(innerHeight - 512) <= 1)
  if (sidebar) await page.locator('.desk-frame[data-navigation=drawer]').waitFor()
  await delay(220)
  for (const id of pages) {
    await nav(id)
    await inspect(id, 'en-zoom')
    assert(Math.abs(metrics.at(-1).width - 832) <= 1, 'WebView2 scale changed on ' + id)
  }
  await prefs({ zoom: 100 })
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  await cdp.detach()
  console.log('Checked English, 1040 x 640 and zoomed layouts')
  await nav('mods')
  // Exercise renderer routing without granting filesystem access. Real
  // permit_drop and job acknowledgements are covered in library_tests.rs.
  const dropPaths = [path.join(home, 'one.zip'), path.join(home, 'two.zip')]
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('nmodm-drag', { detail: true })))
  await page.locator('.native-drop-overlay').waitFor({ state: 'visible' })
  await shot('drop-preview')
  await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('nmodm-drop', { detail })), dropPaths)
  await dialog.waitFor({ state: 'visible' })
  assert.match(await dialog.innerText(), /one\.zip/)
  assert.match(await dialog.innerText(), /two\.zip/)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('.app-page[data-view]').getAttribute('data-view'), 'mods')
  await nav('mods')
  const chooseEngine = async (name) => {
    await page.locator('.dock-engine').click()
    await page.getByRole('option', { name, exact: true }).click()
  }
  await chooseEngine('Bundled YAFSML')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  assert.equal((await invoke(game, 'game:engine', 'default', { op: 'status' })).engine, 'me3')
  await chooseEngine('Bundled YAFSML')
  await dialog.getByRole('button', { name: 'Use engine', exact: true }).click()
  await wait(() => document.querySelector('.dock-engine')?.innerText.includes('YAFSML'))
  await ready()
  assert.equal((await invoke(game, 'game:engine', 'default', { op: 'status' })).engine, 'yafsml')
  await shot('engine-yafsml')
  await chooseEngine('Use global ME3')
  await wait(() => document.querySelector('.dock-engine')?.title.includes('Use global ME3'))
  await ready()
  assert.equal((await invoke(game, 'game:engine', 'default', { op: 'status' })).engine, 'me3')
  const mods = path.join(home, 'Mods')
  const names = ['Ash 01', 'Ash 02', '月光实验']
  for (const name of names) {
    const dir = path.join(mods, name, 'parts')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'test.dcx'), name)
  }
  await nav('mods')
  const entry = (name) => page.locator('.mod-entry').filter({ has: page.getByText(name, { exact: true }) })
  for (const name of names) await entry(name).getByRole('switch').click()
  const enabled = async (expected) => {
    let state
    for (let i = 0; i < 60; i++) {
      state = await invoke(game, 'game:manager', 'inventory')
      const actual = state.packages.filter((m) => m.enabled).map((m) => m.id)
      if (JSON.stringify(actual) === JSON.stringify(expected)) return
      await delay(120)
    }
    assert.deepEqual(
      state.packages.filter((m) => m.enabled).map((m) => m.id),
      expected,
    )
  }
  await enabled(names)
  const winner = async () => {
    const result = await api('invokeGame', game, 'mods:scan-conflicts', [])
    assert.equal(result.success, true)
    assert.equal(result.result.totalConflicts, 1)
    return result.result.conflicts[0].winningModName
  }
  assert.equal(await winner(), '月光实验')
  await page.locator('.mode-order').click()
  await entry('月光实验').locator('.entry-grip').press('ArrowUp')
  await enabled(['Ash 01', '月光实验', 'Ash 02'])
  assert.equal(await winner(), 'Ash 02')
  await entry('Ash 02').locator('.entry-main').click()
  await delay(220)
  await shot('mods-conflict')
  await nav('diagnostics')
  await page.locator('.diag > .ui-segments').getByRole('button', { name: 'Dependencies', exact: true }).click()
  await delay(150)
  await shot('graph-mods')
  const step = await invoke(game, 'game:diagnostics', 'default', 'bisect', { answers: [] })
  assert.ok(step.selection.packages.length > 0 && step.selection.packages.length < 3)
  const rev = await invoke(game, 'game:launch-review', 'default', null)
  assert.equal(rev.report.ok, true)
  await invoke(game, 'game:launch-cancel', rev.token)
  assert.equal((await invoke(game, 'game:manager', 'inventory')).packages.filter((m) => m.enabled).length, 3)
  console.log('Checked engine selection, autosave, keyboard reorder, real conflicts, bisection and review cancellation')
  // Compare the same manifest twice, changing the contents of just one deep
  // file in between. No clipboard, download folder or network is involved.
  const diag = page.locator('.diag')
  const action = (area, name) => area.getByRole('button', { name, exact: typeof name === 'string' })
  const click = async (area, name) => action(area, name).click()
  await click(diag, 'Multiplayer')
  await click(diag, 'Generate')
  await click(diag, 'View text')
  const manifest = await diag.getByLabel('Your manifest text').inputValue()
  assert.equal(JSON.parse(manifest).entries.length, 3)
  assert.equal(JSON.parse(manifest).schema, 'nmodm-session-v2')
  for (const secret of [home, path.basename(home), 'test.dcx', ...names]) assert(!manifest.includes(secret))
  await diag.getByLabel('Peer manifest', { exact: true }).fill(manifest)
  await click(diag, 'Compare')
  // Our inert placeholder is not a versioned game. Never show fully verified.
  await diag.getByText('Compared items match. Some details still need confirmation.', { exact: true }).waitFor()
  await diag.getByText(/^Some version information is unavailable/).waitFor()
  assert.equal(await diag.getByText(/^The older manifest lacks/).count(), 0)
  const firstFile = path.join(mods, names[0], 'parts', 'test.dcx')
  await fs.writeFile(firstFile, 'Ash 09')
  await click(diag, 'Compare')
  await diag.getByText('Different contents', { exact: true }).waitFor()
  await shot('peer-difference')
  await fs.writeFile(firstFile, names[0])
  await click(diag, 'Bisection')
  await click(diag, 'Create test groups')
  await diag.getByText('Round 1', { exact: true }).waitFor()
  await click(diag, 'No fault')
  await diag.getByText('Round 2', { exact: true }).waitFor()
  await shot('trial-second')
  await nav('mods')
  await nav('diagnostics')
  await click(diag, 'Bisection')
  await click(diag, /Resume.*1/)
  await diag.getByText('Round 2', { exact: true }).waitFor()
  await click(diag, 'Undo')
  await diag.getByText('Round 1', { exact: true }).waitFor()
  await click(diag, 'End session')
  await action(diag, 'Create test groups').waitFor()
  console.log('Verified private manifest comparison, content drift, resume, undo and ending a trial')

  await nav('mods')
  await entry(names[0]).getByRole('switch').click()
  await enabled(['月光实验', 'Ash 02'])
  await nav('vault')
  const vault = page.locator('.vault-panel')
  await vault.locator('.vault-index-row').filter({ hasText: names[0] }).click()
  await click(vault, 'Uninstall & back up')
  await click(dialog, 'Cancel')
  assert.equal(await fs.readFile(firstFile, 'utf8'), names[0])
  await click(vault, 'Uninstall & back up')
  await click(dialog, 'Move to history')
  await action(vault, /^Restore ·/).waitFor()
  await assert.rejects(fs.access(firstFile), { code: 'ENOENT' })
  await shot('vault-archived')
  await click(vault, /^Restore ·/)
  await click(dialog, 'Restore')
  await action(vault, 'Uninstall & back up').waitFor()
  assert.equal(await fs.readFile(firstFile, 'utf8'), names[0])
  await enabled(['月光实验', 'Ash 02'])
  console.log('Checked vault cancellation, archive and restore with exact file content and active list')

  // Exercise file watcher delivery after reload without replacing a live editor's subscription.
  const watchToken = require('node:crypto').randomUUID()
  await page.evaluate(() => {
    window.watchResults = []
    window.endWatch = window.electronAPI.onInventoryChange((token, deep) => window.watchResults.push([token, deep]))
  })
  assert.equal(await invoke(game, 'game:manager', 'watch-inventory', watchToken), true)
  await fs.writeFile(firstFile, names[0])
  await wait((token) => window.watchResults.some(([id, deep]) => token === id && deep), watchToken)
  await invoke(game, 'game:manager', 'unwatch-inventory', watchToken)
  await page.evaluate(() => window.endWatch())

  // Deliberately synthetic save payload. All paths remain under this fixture.
  const saved = path.join(path.dirname(home), '隔离 存档', 'Player A')
  const slot = path.join(saved, 'ER0000.sl2')
  await fs.mkdir(saved, { recursive: true })
  await fs.writeFile(slot, 'earlier bytes')
  await fs.writeFile(
    path.join(home, 'backup-config.json'),
    JSON.stringify({
      backupPath: saved,
      autoBackupEnabled: false,
      keepCount: 5,
    }),
  )
  await nav('misc')
  const saves = page.locator('.app-page[data-view="misc"]')
  await page.evaluate(() => {
    window.saveProgress = []
    window.stopProgress = window.electronAPI.onBackupProgress(({ percent }) => window.saveProgress.push(percent))
  })
  await click(saves, 'Create backup')
  await saves.locator('.archive-item').first().waitFor()
  await wait(() => window.saveProgress.at(-1) === 100)
  const progress = await page.evaluate(() => {
    window.stopProgress()
    return window.saveProgress
  })
  assert.deepEqual(progress, [10, 30, 70, 100])
  const firstBackup = (await api('listBackups')).entries[0]
  assert.equal(firstBackup.source, 'Backup')
  const originalBackup = await fs.readFile(path.join(home, 'Backup', firstBackup.name))
  await fs.writeFile(slot, 'newer bytes')
  await click(saves.locator('.archive-item').first(), 'Restore')
  await click(dialog, 'Cancel')
  assert.equal(await fs.readFile(slot, 'utf8'), 'newer bytes')
  await click(saves.locator('.archive-item').first(), 'Restore')
  await click(dialog, 'Restore')
  await saves.getByText(/Your previous save folder is at/).waitFor()
  assert.equal(await fs.readFile(slot, 'utf8'), 'earlier bytes')
  assert.equal(await fs.readFile(path.join(saved + '_backup_before_restore', 'ER0000.sl2'), 'utf8'), 'newer bytes')
  await shot('saves-restored')
  await fs.rename(slot, path.join(saved, 'notes.txt'))
  await click(saves, 'Create backup')
  await saves.locator('.archive-item').nth(1).waitFor()
  await saves.getByRole('progressbar').waitFor({ state: 'hidden' })
  await saves.getByText(/ZIP verified\. Save layout not confirmed/).waitFor()
  assert.equal(await saves.locator('.archive-item').count(), 2)
  const [latest, previous] = (await api('listBackups')).entries
  assert.equal(previous.name, firstBackup.name)
  assert.ok(latest.modifiedMs >= previous.modifiedMs && latest.bytes > 0)
  const top = saves.locator('.archive-item').first()
  assert.match(await top.locator('.archive-meta').innerText(), / B · Backup/)
  await top.getByText(latest.name, { exact: true }).waitFor()
  const newest = path.join(home, 'Backup', latest.name)
  const savedZip = await fs.readFile(newest)
  const testArchive = new (require('adm-zip'))(savedZip)
  assert.equal(testArchive.readAsText('Player A/notes.txt'), 'earlier bytes')
  await shot('saves-warning')
  const deleteButton = 'Delete · ' + latest.name
  await click(top, deleteButton)
  await click(dialog, 'Cancel')
  assert.deepEqual(await fs.readFile(newest), savedZip)
  await click(top, deleteButton)
  await dialog.waitFor()
  // Replace the ZIP during confirmation. Keep both copies in the sandbox.
  const held = path.join(home, 'held.zip')
  await fs.rename(newest, held)
  await fs.writeFile(newest, 'different backup', { flag: 'wx' })
  await click(dialog, 'Delete')
  await page.getByText(/Backup changed\. Refresh the list/).waitFor()
  assert.equal(await fs.readFile(newest, 'utf8'), 'different backup')
  assert.deepEqual(await fs.readFile(held), savedZip)
  await shot('saves-replaced')
  await fs.rename(newest, path.join(home, 'replaced.zip'))
  await fs.rename(held, newest)
  await click(saves.locator('.archive-heading'), 'Refresh')
  await click(top, deleteButton)
  await click(dialog, 'Delete')
  await saves.locator('.archive-item').nth(1).waitFor({ state: 'hidden' })
  await assert.rejects(fs.access(newest))
  assert.deepEqual(await fs.readFile(path.join(home, 'Backup', firstBackup.name)), originalBackup)
  console.log('Checked watcher, backup progress, restore, newest-first order, replaced ZIP guard and reviewed deletion')
  for (const id of ['elden-ring', 'sekiro', 'ds3', 'armoredcore6']) {
    assert.equal((await api('selectGame', id)).success, true)
    await reload()
    assert.equal(await page.locator('.mods-page').getAttribute('data-game'), id)
    assert.equal(await page.locator('.hero-status').getAttribute('data-state'), 'unverified')
    const ws = await invoke(id, 'game:workspace')
    assert.equal(ws.profileId, 'default')
    assert.equal((await allDestinations(page)).includes('config'), false)
    assert.equal((await invoke(id, 'game:engine', 'default', { op: 'status' })).engine, 'me3')
    await shot('launcher-' + id)
    if (id === 'sekiro') {
      // Store a manual path separately, as on Games. The launch dock must
      // display Steam's actual selection until the player switches modes.
      const manual = path.join(home, '手动定位', 'sekiro.exe')
      await fs.mkdir(path.dirname(manual))
      await fs.writeFile(manual, 'inert local choice')
      assert.equal((await api('saveGameInstallation', id, manual)).success, true)
      await reload()
      const saved = await invoke(id, 'game:workspace')
      assert.equal(saved.executableReady, true)
      assert.equal(saved.launchMode, 'steam')
      assert.equal(await page.locator('.hero-status').getAttribute('data-state'), 'unverified')
      await page.locator('.workspace-setup').click()
      const activePath = page.locator('.launch-paths .path-line .can-copy').first()
      assert.notEqual(await activePath.getAttribute('title'), manual)
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      const guide = page.locator('.launch-guide')
      await click(guide, 'Locate game')
      await click(dialog, 'Cancel')
      assert.equal((await invoke(id, 'game:workspace')).launchMode, 'steam')
      await click(guide, 'Locate game')
      await click(dialog, 'Use this path')
      await wait(() => document.querySelector('.hero-status')?.dataset.state === 'ready')
      assert.equal((await invoke(id, 'game:workspace')).launchMode, 'custom')
      await page.locator('.workspace-setup').click()
      assert.equal(await activePath.getAttribute('title'), manual)
      await reload()
      await page.locator('.workspace-setup').click()
      assert.equal(await activePath.getAttribute('title'), manual)
      assert.equal(await fs.readFile(manual, 'utf8'), 'inert local choice')
      await shot('manual-launch-mode')
      console.log('Checked manual executable review, cancellation, effective mode and persistence after reload')
    }
    if (id === 'elden-ring') {
      const gameDir = path.join(home, 'fixture-steam', 'steamapps', 'common', 'ELDEN RING', 'Game')
      await fs.mkdir(gameDir, { recursive: true })
      await fs.writeFile(path.join(gameDir, 'eldenring.exe'), 'inert test data')
      await reload()
      assert.equal(await page.locator('.hero-status').getAttribute('data-state'), 'ready')
      assert.equal((await invoke(id, 'game:library', 'discover'))[id], path.join(gameDir, 'eldenring.exe'))
      await page.locator('.workspace-setup').click()
      assert.equal(
        await page.locator('.launch-paths .path-line .can-copy').first().getAttribute('title'),
        path.join(gameDir, 'eldenring.exe'),
      )
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      await nav('quicklaunch')
      await inspect('quicklaunch', 'elden')
      const created = await invoke(id, 'game:profiles-create', 'A test 配置')
      await invoke(id, 'game:profiles-activate', created.id)
      assert.equal((await invoke(id, 'game:workspace')).profileId, created.id)
      assert.equal((await api('invokeGame', id, 'game:engine', ['default', { op: 'status' }])).success, false)
      await invoke(id, 'game:profiles-activate', 'default')
      await invoke(id, 'game:profiles-delete', created.id)
    }
  }
  console.log('Verified all five workspaces, profile creation, activation, stale selection and deletion')

  // Use a disposable, already-exited log. Intercept the write inside this
  // test document so the user's Windows clipboard is never read or changed.
  const logGame = 'armoredcore6'
  const folder = path.join(home, 'Logs', 'launch', logGame)
  const runId = require('node:crypto').randomUUID()
  const startedAt = '2026-12-01T00:00:00Z'
  const logName = startedAt.replaceAll(':', '-') + '-' + runId + '.log'
  const sample = '[WARN] missing D:\\Example Private\\test.dll\n[Nmodm] args=["secret value"]\nexit=0\n'
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, logName), sample)
  await fs.writeFile(
    path.join(folder, 'latest.json'),
    JSON.stringify({ runId, logName, gameId: logGame, state: 'exited', engine: 'yafsml', exitCode: 0, startedAt }),
  )
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.clipboardTest = text
        },
      },
    })
    window.dispatchEvent(new Event('refresh-launch-log'))
  })
  const bar = page.locator('[aria-controls="runtime-console"]')
  await bar.getByText('YAFSML · Loader exited normally', { exact: true }).waitFor()
  await bar.click()
  const panel = page.locator('#runtime-console')
  await panel.getByText(/Example Private/).waitFor()
  await click(panel, 'Redact and copy')
  await wait(() => typeof window.clipboardTest === 'string')
  assert.equal(await page.evaluate(() => window.clipboardTest), '[WARN] missing [hidden]\n[Nmodm] [hidden]\nexit=0\n')
  await shot('console-copy')
  await click(panel, 'Clear view')
  await panel.getByText(/Example Private/).waitFor({ state: 'hidden' })
  assert.equal(await fs.readFile(path.join(folder, logName), 'utf8'), sample)
  await fs.appendFile(path.join(folder, logName), 'new line after clear\n')
  await page.evaluate(() => window.dispatchEvent(new Event('refresh-launch-log')))
  await panel.getByText('new line after clear', { exact: true }).waitFor()
  assert.equal(await panel.getByText(/Example Private/).count(), 0)
  await bar.click()
  console.log('Verified loader label, redacted copy, local log retention and continued output after clearing')
  const language = await api('getLanguage')
  return async ({ page: fresh, api: ask, invoke: query }) => {
    assert.equal(await fresh.locator('.desk-frame').getAttribute('data-navigation'), sidebar ? 'left' : 'top')
    assert.equal((await ask('getGames')).data.activeGameId, logGame)
    assert.equal(await fresh.locator('.mods-page').getAttribute('data-game'), logGame)
    assert.deepEqual(await ask('getLanguage'), language)
    const record = await ask('getLaunchLog', logGame)
    assert.equal(record.success, true)
    assert.equal(record.data.runId, runId)
    assert.equal(record.data.state, 'exited')
    assert.equal(record.data.engine, 'yafsml')
    assert.equal(await fs.readFile(path.join(folder, logName), 'utf8'), sample + 'new line after clear\n')
    assert.deepEqual(await fs.readFile(path.join(home, 'Backup', firstBackup.name)), originalBackup)
    assert.equal((await ask('selectGame', 'sekiro')).success, true)
    const manual = await query('sekiro', 'game:workspace')
    assert.equal(manual.launchMode, 'custom')
    assert.equal(manual.executableReady, true)
    assert.equal(await fs.readFile(path.join(home, '手动定位', 'sekiro.exe'), 'utf8'), 'inert local choice')
    console.log('New process retained active game, language, log, backup and custom launch selection.')
  }
}
