// Exercise the built renderer, preload and main process together. All files and
// Chromium data belong to a temporary app. Never point this test at a live profile.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { _electron } = require('playwright-core')
const { version, main, name } = require('../package.json')
const project = path.resolve(__dirname, '..')

async function exercise(app, root) {
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (event) => {
    if (event.type() === 'error') errors.push(event.text())
  })
  page.setDefaultTimeout(12000)
  const mainView = page.locator('main')
  const modal = page.getByRole('dialog').last()
  const navigate = async (view) => {
    const verifyActive = await require('./smoke-workspace.cjs').chooseView(page, view)
    await mainView.locator('[data-view="' + view + '"]').waitFor()
    await verifyActive()
  }
  const closeDialog = () => page.getByRole('dialog').first().waitFor({ state: 'hidden' })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const input = (name, value) => {
    const file = path.join(root, 'inputs', name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, value)
    return file
  }
  const size = (w, h) =>
    app.evaluate(
      ({ BrowserWindow }, [w, h]) => {
        BrowserWindow.getAllWindows()[0].setSize(w, h)
      },
      [w, h]
    )
  const checkLayout = async () => {
    await page.evaluate(() => document.fonts.ready)
    await page.waitForFunction(() => !document.querySelector('main .ui-loading'))
    await page.waitForFunction(
      () =>
        !document
          .getAnimations()
          .some((a) => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity)
    )
    assert.ok((await mainView.innerText()).trim())
    assert.match(await page.title(), /Nmodm/)
    assert.equal(await page.locator('vite-error-overlay').count(), 0)
    const overflow = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll('body, main, .ui-panel, .ui-heading, .ui-modal, .ui-footer, .ui-fill, .app-page')
      )
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 2)
        .map((el) => el.className || el.tagName)
    )
    assert.deepEqual(overflow, [])
  }
  const cdp = await page.context().newCDPSession(page)
  const drop = async (file) => {
    const mods = mainView.locator('.app-page[data-view=mods]')
    const local=await mods.isVisible()
    if (local) await mods.locator('.mods-page[data-droppable=true]').waitFor()
    const target = await (local? mods.locator('.inventory-list'):mainView).boundingBox()
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', {
        type,
        x: Math.floor(target.x + Math.min(target.width/2,260)),
        y: Math.floor(target.y + Math.min(target.height/2,176)),
        data: { items: [], files: [file], dragOperationsMask: 1 },
      })
    }
  }
  const confirm = async (text) => {
    await modal.getByText(text).first().waitFor()
    await button(modal, '确认').click()
  }

  await page.locator('.mods-page .hero-launch:not(:disabled)').waitFor()
  await page.locator('.mods-page[data-game="elden-ring"]').waitFor()
  await require('./smoke-workspace.cjs').switchGame(page, 'nightreign')
  await page.locator('.mods-page[data-game="nightreign"] .hero-launch:not(:disabled)').waitFor()
  await size(1280, 760)
  await checkLayout()
  assert.equal(await mainView.locator('.launch-art').count(), 0)
  // Static text is unselectable. Exercise the real copy button without
  // replacing the operator's clipboard.
  await page.locator('.workspace-setup').click()
  await page.locator('.game-setup').waitFor()
  const displayedPaths = page.locator('.game-setup .path-line').filter({ has: page.locator('.path-tail') })
  assert.ok((await displayedPaths.count()) >= 2)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => (window.testPath = text) },
    })
  })
  for (const row of await displayedPaths.all()) {
    const path = row.locator('p')
    const full = await path.getAttribute('title')
    assert.equal(await path.innerText(), full)
    assert.equal(await path.evaluate((el) => getComputedStyle(el).userSelect), 'none')
    await row.getByRole('button', { name: /^复制 ·/ }).click()
    assert.equal(await page.evaluate(() => window.testPath), full)
  }
  await page.evaluate(() => {
    delete navigator.clipboard
    delete window.testPath
  })
  await page.keyboard.press('Escape')
  await closeDialog()
  // Produce a synthetic cover with Electron's real codec and use a temporary
  // dialog response. No game media, online service or installed game required.
  await navigate('settings')
  await mainView.locator('.cover-preview[data-source="offline"] .game-landscape').waitFor()
  const sample = await app.evaluate(({ nativeImage }) =>
    nativeImage
      .createFromBitmap(Buffer.alloc(930 * 300 * 4, 255), { width: 930, height: 300 })
      .toPNG()
      .toString('base64')
  )
  const original = Buffer.from(sample, 'base64')
  const photo = input('测试封面.png', original)
  await app.evaluate(({ dialog }, file) => {
    const previous = dialog.showOpenDialog
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = previous
      return { canceled: false, filePaths: [file] }
    }
  }, photo)
  await button(mainView, '管理封面').click()
  await button(modal, '选择本地图片').click()
  await closeDialog()
  const customImage = mainView.locator('.cover-preview[data-source="custom"] img[data-loaded]')
  await customImage.waitFor()
  assert.equal(await customImage.evaluate((image) => image.naturalWidth), 930)
  await page.locator('.game-picker .cover-thumbnail img[data-loaded]').waitFor()
  await navigate('games')
  await mainView.locator('[data-entry="nightreign"] .cover-thumbnail img[data-loaded]').waitFor()
  assert.equal(await mainView.locator('[data-view=games] .cover-thumbnail img').count(), 1)
  await navigate('mods')
  await mainView.locator('.work-title .cover-thumbnail img[data-loaded]').waitFor()
  await checkLayout()
  await navigate('settings')
  await customImage.waitFor()
  await button(mainView, '管理封面').click()
  await button(modal, '恢复默认封面').click()
  await closeDialog()
  await mainView.locator('.cover-preview[data-source="offline"] .game-landscape').waitFor()
  assert.deepEqual(fs.readFileSync(photo), original)
  assert.equal(fs.existsSync(path.join(root, 'Covers', 'custom', 'nightreign.jpg')), false)
  console.log('✓ Offline cover fallback, custom PNG, thumbnail, navigation and reset')
  await navigate('mods')
  const fixture = input('Example.dll', 'not executable')
  const installed = path.join(root, 'Mods', 'Example', 'Example.dll')
  await drop(fixture)
  await confirm(/读取所选 Mod/)
  await modal.getByText(/安装到当前游戏/).waitFor()
  await button(modal, '取消').click()
  await closeDialog()
  assert.equal(fs.existsSync(installed), false)
  await drop(fixture)
  await confirm(/读取所选 Mod/)
  await confirm(/安装到当前游戏/)
  await closeDialog()
  await mainView.locator('.mod-entry .entry-main').getByText('Example.dll', { exact: true }).first().waitFor()
  assert.ok(await mainView.locator('.app-page[data-view=mods]').isVisible())
  assert.equal(fs.readFileSync(installed, 'utf8'), 'not executable')
  await checkLayout()
  console.log('✓ Cancel and install a dropped DLL with two confirmations')

  await navigate('mods')
  const entry = mainView.locator('.mod-entry').filter({ hasText: 'Example.dll' }).first()
  const toggle = entry.getByRole('switch')
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await toggle.click()
  await mainView.locator('.inspector-body textarea').fill('保存备注')
  await navigate('profiles')
  const state = JSON.parse(fs.readFileSync(path.join(root, 'me3p', 'mods-state.json'), 'utf8'))
  assert.equal(state.natives[0].enabled, true)
  assert.equal(state.natives[0].comment, '保存备注')
  console.log('✓ Preserve pending changes when leaving Mods')

  await navigate('mods')
  const stats = (action) => mainView.locator('.dock-stats button[data-action="' + action + '"]')
  await stats('native').locator('b').filter({ hasText: '1' }).waitFor()
  await stats('native').click()
  await mainView.locator('.mod-filter[title="启用的 DLL"]').waitFor()
  await entry.waitFor()
  assert.equal(await mainView.locator('.mod-entry').count(), 1)
  await navigate('mods')
  await stats('package').click()
  await mainView.locator('.mod-filter[title="启用的包"]').waitFor()
  assert.equal(await mainView.locator('.mod-entry').count(), 0)
  await navigate('profiles')
  await mainView.locator('.profiles-page .ui-heading .ui-tabs button[aria-pressed=true]').waitFor()
  console.log('✓ Active package and DLL counts lead to separate filtered lists')

  const file = input('Layout.me3', 'profileVersion="v1"\n[[supports]]\ngame="nightreign"\n')
  await button(mainView, '复制方案').waitFor()
  await drop(file)
  await confirm(/读取所选配置/)
  await button(modal, '单独导入').click()
  await closeDialog()
  await mainView.getByText('Layout', { exact: true }).first().waitFor()
  await checkLayout()
  await mainView.locator('[data-profile="default"]').click()
  await button(mainView, '复制方案').click()
  await modal.locator('input').fill('检查离页')
  await modal.locator('.ui-modal-actions button').last().click()
  await closeDialog()
  await mainView.locator('.profile-title').getByText('检查离页').waitFor()
  const filename = mainView.getByLabel('存档文件名')
  await filename.fill('test.sl2')
  await page.locator('[data-page="settings"]').click()
  await button(modal, '取消').click()
  await closeDialog()
  assert.equal(await filename.inputValue(), 'test.sl2')
  await button(mainView, '预览更改').click()
  assert.match(await modal.innerText(), /test\.sl2/)
  await modal.locator('.ui-modal-actions button').last().click()
  await closeDialog()
  console.log('✓ Import a profile, cancel navigation, preview and commit edits')

  // Exercise the full hand-off without opening a browser, downloading a file,
  // connecting an account or executing any of the imported resources.
  const link = input(
    'Test assets.me3',
    [
      'profileVersion="v1"',
      '[[supports]]',
      'game="nightreign"',
      '[[natives]]',
      'nexus_link="https://www.nexusmods.com/eldenringnightreign/mods/314"',
      'nexus_file_name="Example test resource"',
    ].join('\n')
  )
  await navigate('mods')
  await drop(link)
  await confirm(/读取所选配置/)
  await button(modal, '单独导入').click()
  await closeDialog()
  await button(mainView, '资源匹配').click()
  const selectedProfile = mainView.locator('.profile-title')
  await selectedProfile.getByText('Test assets', { exact: true }).waitFor()
  await mainView.getByText('待匹配', { exact: true }).waitFor()
  await button(selectedProfile, '设为当前').click()
  await button(mainView, '获取资源 · Nexus #314').click()
  await mainView.getByText('Nexus #314', { exact: true }).waitFor()
  await button(mainView, '连接 Nexus Mods').waitFor()
  await checkLayout()
  await mainView.locator('.nexus-panel').evaluate(el => el.dataset.checkpoint = 'matches')
  await button(mainView.locator('.resource-return'), '关闭').click()
  await mainView.locator('.resource-return').waitFor({ state: 'hidden' })
  assert.equal(await mainView.locator('.nexus-panel').getAttribute('data-checkpoint'), 'matches')
  await navigate('profiles')
  await selectedProfile.getByText('Test assets', { exact: true }).waitFor()
  await button(mainView, '资源匹配').click()
  await button(mainView, '获取资源 · Nexus #314').click()
  await button(mainView, '返回资源匹配').click()
  await selectedProfile.getByText('Test assets', { exact: true }).waitFor()
  await button(mainView, '匹配本地文件').click()
  await modal.getByRole('combobox').click()
  await page.getByRole('option', { name: /Example[\\/]Example\.dll/i }).click()
  assert.equal(await modal.getByText('Example test resource', { exact: true }).count(), 1)
  await button(modal, '匹配并启用').click()
  await closeDialog()
  await mainView.getByText('待匹配', { exact: true }).waitFor({ state: 'hidden' })
  await button(selectedProfile, 'Mod 管理').click()
  await mainView.locator('.mods-page[data-source="local"][data-syncing=false]').waitFor()
  await entry.waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'true')
  await navigate('profiles')
  await mainView.locator('[data-profile="default"]').click()
  await button(selectedProfile, '设为当前').click()
  await button(selectedProfile, 'Mod 管理').waitFor()
  console.log('✓ Find a missing dependency and return to bind the correct local file')

  // A native close first checks both editors, then asks about the synthetic
  // network session. Cancelling the second prompt must leave both guards armed.
  const status = path.join(root, 'ESL', 'lan_status.json')
  fs.mkdirSync(path.dirname(status), { recursive: true })
  fs.writeFileSync(status, JSON.stringify({ lan_mode_active: true, last_update: new Date().toISOString() }))
  await app.evaluate(({ dialog }) => {
    globalThis.closePrompts = 0
    dialog.showMessageBox = async () => {
      globalThis.closePrompts++
      return { response: 0 }
    }
  })
  const requestClose = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  const prompts = () => app.evaluate(() => globalThis.closePrompts)
  const depth = (n) => page.waitForFunction((n) => document.querySelectorAll('[role="dialog"]').length === n, n)
  await navigate('quicklaunch')
  const preset = mainView.locator('#preset-name')
  await preset.fill('未保存预设')
  await button(mainView, '启动参数').click()
  await modal.locator('textarea').fill('--no-boot-boost')
  await requestClose()
  await depth(2)
  await button(modal, '取消').click()
  await depth(1)
  assert.equal(await modal.locator('textarea').inputValue(), '--no-boot-boost')
  await page.keyboard.press('Escape')
  await depth(2)
  await modal.locator('.ui-modal-actions button').last().click()
  await depth(0)
  assert.equal(await prompts(), 0)
  await requestClose()
  await depth(1)
  await modal.locator('.ui-modal-actions button').last().click()
  await depth(0)
  for (let i = 0; i < 50 && !(await prompts()); i++) await page.waitForTimeout(100)
  assert.equal(await prompts(), 1)
  await requestClose()
  await depth(1)
  await button(modal, '取消').click()
  await depth(0)
  assert.equal(await prompts(), 1)
  assert.equal(await preset.inputValue(), '未保存预设')
  fs.unlinkSync(status)
  await page.locator('[data-page="settings"]').click()
  await modal.locator('.ui-modal-actions button').last().click()
  await closeDialog()
  await mainView.locator('[data-view="settings"]').waitFor()
  console.log('✓ Preserve nested drafts and recheck unsaved changes after a cancelled shutdown')

  await size(1040, 640)
  await page.locator('.desk-language').click()
  await page.getByRole('option', { name: 'English' }).click()
  await mainView.getByLabel('Interface scale').click()
  await page.getByRole('option', { name: '125%' }).click()
  await page.waitForFunction(() => window.innerWidth < 900)
  for (const name of ['settings', 'mods', 'library', 'profiles', 'quicklaunch', 'games', 'mods']) {
    await navigate(name)
    const landmark=mainView.locator(name==='library'?'.app-page[data-view=library] .library-tabs':'.app-page[data-view] h1').first()
    await landmark.waitFor({state:'attached'})
    if (['profiles', 'quicklaunch'].includes(name))
      await mainView.locator('.ui-heading .ui-tabs button[aria-pressed=true]').waitFor()
    else await landmark.waitFor()
    await checkLayout()
    await page.locator('.console-status').click()
    await page.locator('.console-backdrop').waitFor()
    await page.waitForFunction(() => document.querySelector('main').inert)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('main').inert)
  }
  console.log('✓ English at 1040×640 and 125% zoom, including console overlay and Escape')

  // Do not start ME3. Override only the log reader in this disposable process.
  const setState = async (state) => {
    await app.evaluate(({ ipcMain }, state) => {
      ipcMain.removeHandler('launch:log')
      ipcMain.handle('launch:log', async (_, gameId) => ({
        success: true,
        data: {
          gameId,
          runId: 'smoke-run',
          state,
          startedAt: new Date().toISOString(),
          text: 'Synthetic ME3 log',
          truncated: false,
        },
      }))
    }, state)
    await page.evaluate(() => window.dispatchEvent(new Event('refresh-launch-log')))
  }
  await setState('preparing')
  await mainView.locator('.hero-status[data-state=preparing]').waitFor()
  await setState('running')
  await mainView.locator('.hero-status[data-state=running]').waitFor()
  await page.locator('.console-backdrop').waitFor()
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('main').inert)
  await mainView.locator('.hero-launch[data-state=running]').click()
  await page.locator('.console-backdrop').waitFor()
  await setState('exited')
  await mainView.locator('.hero-status:not([data-state=running]):not([data-state=preparing])').waitFor()
  console.log('✓ Workspace reflects ME3 state and offers the log while running')
  assert.deepEqual(errors, [])
}

async function run() {
  const temp = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temp, 'nmodm-smoke-'))
  let app
  try {
    for (const folder of ['dist', 'dist-electron'])
      fs.cpSync(path.join(project, folder), path.join(root, folder), { recursive: true })
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version, main }))
    fs.writeFileSync(
      path.join(root, 'manager-preferences.json'),
      JSON.stringify({ steamPath: path.join(root, 'Steam') })
    )
    // Keep shell, Chromium data, log, profile and mod paths out of the developer workspace.
    app = await _electron.launch({
      executablePath: require('electron'),
      cwd: root,
      args: ['--user-data-dir=' + path.join(root, 'browser'), root],
      env: { ...process.env, NODE_ENV: 'production', PORTABLE_EXECUTABLE_DIR: root, NMODM_NEXUS_APPLICATION: '' },
    })
    const actual = await app.evaluate(({ app }) => app.getAppPath())
    assert.equal(fs.realpathSync(actual), root)
    await exercise(app, root)
  } finally {
    if (app) {
      await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
      await app.close().catch(() => {})
    }
    if (
      fs.existsSync(root) &&
      path.dirname(root) === temp &&
      fs.realpathSync(root) === root &&
      path.basename(root).startsWith('nmodm-smoke-')
    ) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
    }
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
