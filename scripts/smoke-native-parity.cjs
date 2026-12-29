/** Full WebView2 and native IPC in a new portable folder. The only DLL is an
 * inert text file. No installer, real game, Steam account or system writes. */
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { chooseView } = require('./smoke-workspace.cjs')

function words(locale) {
  const read = (name) => require('../src/renderer/src/i18n/locales/' + locale + '/' + name + '.json')
  return { d: read('desk'), q: read('quick_launch_page'), m: read('misc_page'), system: read('virtual_lan_page').system }
}

// Opt in with --parity --process-guard. Exercise the actual Windows snapshot,
// not a mocked host. Compile only the repository's inert argument recorder.
async function verifyRunningGame({ home, api, file, before }) {
  const run = require('node:util').promisify(require('node:child_process').execFile)
  const { setTimeout: delay } = require('node:timers/promises')
  const name = 'nightreign.exe'
  const present = async () => {
    const report = await api('getRunningProcesses')
    assert.equal(report.success, true)
    return report.processes.includes(name)
  }
  assert.equal(await present(), false, 'This test requires Nightreign to be closed')
  const cwd = await fs.mkdtemp(path.join(home, 'process-guard-'))
  const program = path.join(cwd, name)
  const source = path.resolve(__dirname, '../src-tauri/fixtures/engine_probe.rs')
  await run('rustc', ['--edition=2024', source, '-o', program], { cwd, windowsHide: true })
  await fs.writeFile(path.join(cwd, 'nmodm-fixture'), '', { flag: 'wx' })
  const original = await fs.readFile(file)
  const done = run(program, [], {
    cwd, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, NO_COLOR: '1' },
  }).then(() => null, (error) => error)
  try {
    const deadline = Date.now() + 5000
    while (!(await fs.stat(path.join(cwd, 'observed')).catch(() => null))) {
      assert(Date.now() < deadline, 'Waiting for inert process fixture')
      await delay(25)
    }
    assert.equal(await present(), true)
    // Preferences for the next launch can change even as the running game
    // continues to protect its active configuration and save directories.
    const flags = await api('getLaunchParams')
    const changed = await api('saveLaunchParams', [], flags.version)
    assert.equal(changed.success, true, changed.error)
    assert.deepEqual((await api('getLaunchParams')).params, [])
    const restored = await api('saveLaunchParams', flags.params, changed.version)
    assert.equal(restored.success, true, restored.error)
    assert.deepEqual((await api('getLaunchParams')).params, flags.params)
    for (const request of [
      () => api('nighterResetConfig', before.version),
      () => api('nighterSaveConfig', before.config, before.version),
      () => api('restoreBackup', 'missing-test.zip', '', '0'.repeat(64)),
    ]) {
      const refusal = await request()
      assert.equal(refusal.success, false)
      assert.match(refusal.error, /Exit the game before continuing/)
    }
    assert.deepEqual(await fs.readFile(file), original)
    assert.equal(await present(), true)
  } finally {
    await fs.writeFile(path.join(cwd, 'release'), '', { flag: 'wx' })
    assert.ifError(await done)
  }
  assert.equal(await present(), false)
  assert.equal((await api('nighterLoadConfig')).version, before.version)
  console.log('Windows detected the inert title, saved next-launch switches, blocked Nighter and restore, then saw it exit')
}

module.exports = async function parity({ page, api, invoke, home, capture, settled }) {
  const game = 'nightreign'
  const running = process.argv.includes('--running-game')
  const processGuard = process.argv.includes('--process-guard')
  const separate = process.argv.includes('--fixture-game')
  assert([running, processGuard, separate].filter(Boolean).length <= 1, 'Choose one process scenario')
  if (separate) {
    // As in the desktop suite, use a distinct test installation for the
    // successful write path. All content, including the marker, lives in home.
    const marker = path.join(home, 'fixture-steam', 'nightreign.exe')
    await fs.writeFile(marker, 'Inert fixture, not an executable', { flag: 'wx' })
    assert.equal((await api('saveGameInstallation', game, marker)).success, true)
    assert.equal((await invoke(game, 'game:workspace')).executableReady, true)
  }
  const button = (root, name) => root.getByRole('button', { name, exact: true })
  const main = page.locator('.app-page[data-view]')
  const dialog = page.getByRole('dialog')
  const close = async () => {
    await dialog.waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }
  async function nav(id) {
    const verify = await chooseView(page, id)
    await page.waitForFunction((view) => {
      const el = document.querySelector('.app-page[data-view="' + view + '"]')
      return el && !el.querySelector('.ui-loading, .ui-busy') && el.innerText.length > 4
    }, id === 'me3' ? 'settings' : id)
    await settled()
    await verify()
  }
  async function layout(name) {
    await settled()
    // Check the final state after tab and drawer transitions, skipping spinners.
    await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      const active = document.getAnimations().filter((a) =>
        a.playState === 'running' && a.effect?.getComputedTiming().endTime <= 500)
      await Promise.allSettled(active.map((a) => a.finished))
    })
    const overflow = await page.evaluate(() => {
      const root = document.querySelector('[role="dialog"]') || document.querySelector('.app-page[data-view]')
      const errors = []
      for (const element of [root, ...root.querySelectorAll('*')]) {
        if (element.clientWidth < 30 || element.scrollWidth <= element.clientWidth + 3) continue
        if (['INPUT', 'SELECT', 'TEXTAREA', 'PRE', 'CODE'].includes(element.tagName)) continue
        const css = getComputedStyle(element)
        if (css.textOverflow === 'ellipsis' || ['auto','scroll'].includes(css.overflowX)) continue
        errors.push([element.tagName, element.className, element.scrollWidth - element.clientWidth])
      }
      if (root.getBoundingClientRect().right > innerWidth + 1 || root.getBoundingClientRect().left < -1) errors.push('outside viewport')
      return errors
    })
    await capture(page, name)
    assert.deepEqual(overflow, [], name)
  }
  assert.deepEqual(await invoke(game, 'game:library', 'nexus-check', null, true), { checked: 0, changed: [] })
  const initial = await api('getLaunchParams')
  assert.match(initial.version, /^[0-9a-f]{64}$/)
  assert.deepEqual(initial.params, [])
  const newArgs = await api('saveLaunchParams', ['--diagnostics', '-d', '--show-logos'], initial.version)
  assert.equal(newArgs.success, true)
  assert.deepEqual((await api('getLaunchParams')).params, ['--show-logos', '-d'])
  assert.equal((await api('saveLaunchParams', [], initial.version)).success, false)
  assert.equal((await api('saveLaunchParams', ['--invalid'], newArgs.version)).success, false)
  assert.equal((await api('cleanupProcesses', game, 'not-a-child')).success, false)
  assert.equal((await api('runMe3Installer', path.join(home, 'nmodm.exe'))).success, false)
  assert.equal((await api('searchRecord', ' ')).success, false)
  assert.equal(await invoke(game, 'game:library', 'nexus-sso-available'), false)
  assert.equal((await api('downloadSeamlessUpdate', 'stale')).success, false)
  const update = await api('checkSeamlessUpdate')
  assert.equal(update.success, false)
  assert.match(update.error, /NMODM_SEAMLESS_TOKEN/)
  assert.equal((await api('nighterIsInstalled')).installed, false)
  const folder = path.join(home, 'Mods', 'nighter')
  const file = path.join(folder, 'nighter.json')
  const json = async () => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  const openNighter = async () => {
    await button(main, 'Nighter').click()
    await dialog.waitFor()
    await settled()
  }
  const zh = words('zh_CN')
  await nav('quicklaunch')
  await openNighter()
  await dialog.getByText(zh.q.nighter_warning, { exact: true }).waitFor()
  assert(await button(dialog, zh.q.save).isDisabled())
  await close()
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, 'nighter.dll'), 'inert text fixture', { flag: 'wx' })
  const fixture = {
    forceUnlockDeepNight: true, forceDeepNight: { enable: false, level: 2, extra: 'keep' },
    superNightLordList: [4, 2, 1], unknown: { keep: true },
  }
  await fs.writeFile(file, '\uFEFF' + JSON.stringify(fixture), { flag: 'wx' })
  const before = await api('nighterLoadConfig')
  assert.equal(before.success, true)
  if (processGuard) await verifyRunningGame({ home, api, file, before })
  await openNighter()
  const list = dialog.getByRole('textbox', { name: zh.q.nighter_lords, exact: true })
  assert.equal(await list.inputValue(), '4, 2, 1')
  await list.fill('4, 7, 1')
  await dialog.getByText(zh.q.nighter_lords_invalid, { exact: true }).waitFor()
  assert(await button(dialog, zh.q.save).isDisabled())
  await button(dialog, zh.q.nighter_lords_all).click()
  assert.equal(await list.inputValue(), '0, 1, 2, 3, 4, 5, 6')
  await button(dialog, zh.q.cancel).click()
  await button(page, zh.d.discard).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await json(), fixture)
  await openNighter()
  assert.equal(await list.inputValue(), '4, 2, 1')
  const forced = dialog.getByRole('switch', { name: zh.q.nighter_enable_force, exact: true })
  await forced.waitFor()
  assert.equal(await dialog.getByRole('switch').count(), 2)
  assert(await button(dialog, '5').isDisabled())
  await forced.click()
  await button(dialog, '5').click()
  await layout('night-settings-zh')
  // Explicit alternate scenario. Leave the normal, successful save path mandatory
  // for --parity, even on machines on which a game happens to be running.
  const original = await fs.readFile(file, 'utf8')
  let external = original
  async function blockedSave(locale, message) {
    assert((await api('getRunningProcesses')).processes.includes('nightreign.exe'))
    await button(dialog, locale.q.save).click()
    await page.getByText(message).first().waitFor()
    assert(await dialog.isVisible())
    assert.equal(await fs.readFile(file, 'utf8'), original)
    await button(dialog, locale.q.cancel).click()
    await button(page, locale.d.discard).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  if (running) {
    await blockedSave(zh, /游戏仍在运行/)
  } else {
    await button(dialog, zh.q.save).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByText(zh.q.nighter_config_saved, { exact: true }).waitFor()
    const saved = await json()
    assert.deepEqual(saved.forceDeepNight, { enable: true, level: 5, extra: 'keep' })
    assert.deepEqual(saved.unknown, fixture.unknown)
    assert.deepEqual(saved.superNightLordList, fixture.superNightLordList)
    assert.equal((await fs.readFile(file, 'utf8')).charCodeAt(0), 0xfeff)
    assert.equal((await api('nighterSaveConfig', before.config, before.version)).success, false)
    const fresh = await api('nighterLoadConfig')
    external = JSON.stringify({ ...saved, unknown: { keep: true, editor: 2 } })
    await fs.writeFile(file, external)
    assert.equal((await api('nighterResetConfig', fresh.version)).success, false)
    assert.equal(await fs.readFile(file, 'utf8'), external)
    console.log('Verified scoped flag mirrors, isolated credentials, refused unselected actions and lossless Nighter editing')
  }

  async function guide() {
    await dialog.locator('img').waitFor()
    await page.waitForFunction(() => {
      const el = document.querySelector('[role="dialog"] img')
      return el?.complete && el.naturalWidth > 200 && el.naturalHeight > 200
    })
    assert.equal(await dialog.locator('img').evaluate((img) => new URL(img.src).origin === location.origin), true)
    await close()
  }
  async function verifyTools({ d, m, system }, tag) {
    await nav('misc')
    await button(main, d.saves.records).click()
    const search = main.getByRole('searchbox', { name: m.record_search_title })
    await search.waitFor()
    assert(await button(main, d.saves.fromFolder).isVisible())
    assert(await button(main, m.search_btn).isDisabled())
    await search.fill('no requests submitted')
    assert(await button(main, m.search_btn).isEnabled())
    await layout('records-' + tag)
    await search.fill('')
    await button(main, d.saves.seamless).click()
    assert(await button(main, m.download_update).isDisabled())
    await layout('seamless-' + tag)
    await button(main, d.saves.gamepad).click()
    await guide()
    await nav('me3')
    await main.locator('.kit-advanced summary').click()
    await button(main, d.kit.system).click()
    const markers = dialog.locator('[data-system-markers]')
    await markers.waitFor()
    const text = await markers.innerText()
    for (const item of ['VC++', '.NET Framework', 'DirectX']) assert(text.includes(item), item)
    assert(text.includes(d.kit.processes))
    const processText = await markers.locator('[data-game-processes]').innerText()
    const report = await api('getRunningProcesses')
    assert.equal(report.success, true)
    const allowed = new Set(['nightreign.exe', 'eldenring.exe', 'sekiro.exe', 'darksoulsiii.exe', 'armoredcore6.exe',
      'me3.exe', 'me3-launcher.exe', 'yafsml.exe', 'winipbroadcast.exe', 'easytier-core.exe', 'steamclient_loader.exe'])
    assert.equal(report.processes.length, new Set(report.processes).size)
    assert(report.processes.every((name) => allowed.has(name)))
    // The set can change between the dialog's snapshot and the separate IPC call.
    assert(processText === d.kit.processEmpty || processText.split(' · ').every((name) => allowed.has(name)))
    await layout('system-' + tag)
    await close()
    if (tag === 'zh') {
      // Both historical controller commands must open the same offline dialog.
      assert.equal((await api('fixController')).success, true)
      await guide()
    }
    await nav('vlan')
    const check = button(main, system.check)
    await check.scrollIntoViewIfNeeded()
    assert(await check.isEnabled())
    assert(await button(main, system.apply).isDisabled())
    assert(await button(main, system.restore).isDisabled())
    await layout('network-' + tag)
  }
  // Damage only this test app's configuration. Cancelling must leave it
  // untouched. The successful repair must retain the exact original bytes.
  const settings = path.join(home, 'backup-config.json')
  const legacy = path.join(home, 'CDBAK', 'backup_config.json')
  const damaged = '{unfinished backup draft'
  await fs.writeFile(settings, damaged, { flag: 'wx' })
  const failed = await api('loadBackupConfig')
  assert.equal(failed.success, false)
  assert.match(failed.repairVersion, /^[0-9a-f]{64}$/)
  assert.equal((await api('repairBackupConfig', 'f'.repeat(64))).success, false)
  await nav('misc')
  await button(main, zh.d.saves.repair).click()
  await dialog.getByText(zh.d.saves.resetSettings, { exact: true }).waitFor()
  await layout('backup-repair-zh')
  await close()
  assert.equal(await fs.readFile(settings, 'utf8'), damaged)
  await button(main, zh.d.saves.repair).click()
  await button(dialog, zh.d.saves.copyAndFix).click()
  await dialog.waitFor({ state: 'hidden' })
  const recoveryPath = main.getByText(zh.d.saves.copiedTo).locator('code')
  await recoveryPath.waitFor()
  const copies = path.join(home, 'CDBAK', '.nmodm-config-recovery')
  const [backup] = await fs.readdir(copies)
  assert.equal(await recoveryPath.textContent(), path.join(copies, backup))
  assert.equal(await fs.readFile(path.join(copies, backup, 'backup-config.json'), 'utf8'), damaged)
  const repaired = await api('loadBackupConfig')
  assert.deepEqual(repaired.config, { backupPath: '', autoBackupEnabled: false, keepCount: 5 })
  assert.match(repaired.version, /^[0-9a-f]{64}$/)
  await nav('me3')
  const good = await fs.readFile(settings)
  await fs.writeFile(legacy, '{broken mirror')
  await nav('misc')
  await main.getByText(zh.d.saves.mirrorWarning).waitFor()
  await button(main, zh.d.saves.repair).click()
  await dialog.getByText(zh.d.saves.fixMirror, { exact: true }).waitFor()
  await button(dialog, zh.d.saves.copyAndFix).click()
  await dialog.waitFor({ state: 'hidden' })
  await recoveryPath.waitFor()
  assert.deepEqual(await fs.readFile(settings), good)
  const copyFolders = await fs.readdir(copies)
  assert.equal(copyFolders.length, 2)
  const mirrorCopy = path.join(copies, copyFolders.find((name) => name !== backup))
  assert.equal(await recoveryPath.textContent(), mirrorCopy)
  assert.equal(await fs.readFile(path.join(mirrorCopy, 'backup_config.json'), 'utf8'), '{broken mirror')
  assert.equal((await api('loadBackupConfig')).repairVersion, undefined)
  console.log('Verified both backup configuration repair modes, cancellation and byte-for-byte preservation')
  await nav('quicklaunch')
  await verifyTools(zh, 'zh')
  assert.equal((await api('setLanguage', 'en_US')).success, true)
  await settled()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => document.documentElement.lang === 'en' && document.querySelector('.mods-page'))
  const cdp = await page.context().newCDPSession(page)
  const zoom = (value) => invoke(game, 'game:manager', 'preferences', 'manager', { zoom: value })
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1040, height: 640, screenWidth: 1040, screenHeight: 640, deviceScaleFactor: 1.5, mobile: false,
    })
    assert.equal((await zoom(125)).manager.zoom, 125)
    await page.waitForFunction(() => Math.abs(innerWidth - 832) <= 1 && Math.abs(innerHeight - 512) <= 1)
    const en = words('en_US')
    await verifyTools(en, 'en-small')
    await nav('quicklaunch')
    await openNighter()
    assert.equal(await button(dialog, '5').getAttribute('aria-pressed'), running ? 'false' : 'true')
    const lords = dialog.getByRole('textbox', { name: en.q.nighter_lords, exact: true })
    assert.equal(await lords.inputValue(), '4, 2, 1')
    await lords.fill('6，0, 1,1')
    await layout('night-settings-en-small')
    if (running) {
      await blockedSave(en, /Exit the game before continuing/)
    } else {
      await button(dialog, en.q.save).click()
      await dialog.waitFor({ state: 'hidden' })
      const previous = JSON.parse(external)
      external = await fs.readFile(file, 'utf8')
      assert.deepEqual(JSON.parse(external), { ...previous, superNightLordList: [6, 0, 1, 1] })
      console.log('Verified Nighter list validation, cancel, order and duplicate IDs')
    }
    await button(main, en.q.params_btn).click()
    const launch = page.locator('.game-setup .launch-preferences')
    await launch.waitFor()
    for (const label of [en.d.showLogos, en.d.diagnostics]) {
      const toggle = launch.getByRole('switch', { name: label, exact: true })
      await page.waitForFunction((label) => document.querySelector('.launch-preferences [role=switch][aria-label="' + label + '"]:enabled')?.ariaChecked === 'true', label)
      await toggle.click()
      await settled()
      await page.waitForFunction((label) => document.querySelector('.launch-preferences [role=switch][aria-label="' + label + '"]:enabled')?.ariaChecked === 'false', label)
    }
    assert.deepEqual((await api('getLaunchParams')).params, [])
    await close()
    await zoom(100)
    await cdp.send('Emulation.clearDeviceMetricsOverride')
  } finally {
    await cdp.detach()
  }
  console.log('Verified Chinese and 832 × 512 English views, both offline guide commands, read-only probes and disabled writes')
  return async ({ api }) => {
    const result = await api('nighterLoadConfig')
    assert.equal(result.success, true)
    assert.equal(result.config.forceDeepNight.level, running ? 2 : 5)
    assert.deepEqual((await api('getLaunchParams')).params, [])
    assert.equal(await fs.readFile(file, 'utf8'), external)
    const resetResult = await api('nighterResetConfig', result.version)
    if (running) {
      assert.equal(resetResult.success, false)
      assert.match(resetResult.error, /Exit the game before continuing/)
      assert.equal(await fs.readFile(file, 'utf8'), original)
      console.log('Verified Nighter save and reset guards in both languages; fixture unchanged after restart')
      return
    }
    assert.equal(resetResult.success, true)
    const reset = await json()
    assert.equal(reset.forceDeepNight.level, 3)
    assert.deepEqual(reset.unknown, { keep: true, editor: 2 })
    assert.deepEqual(reset.superNightLordList, [6, 0, 1, 1])
    console.log('Verified settings after normal desktop restart and explicit reset')
  }
}
