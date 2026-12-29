/** Real WebView2 inspection in an empty temporary portable folder.
 * Only --covers enables the application's public artwork service.
 * Test package and DLL names here contain inert text only. Never launch a game. */
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { allDestinations, chooseView, openMenu, closeMenu, switchGame } = require('./smoke-workspace.cjs')

module.exports = async function design({ page, app, api, invoke, home, output, settled }) {
  const game = 'nightreign'
  const cdp = await page.context().newCDPSession(page)
  const wait = (fn, arg, timeout = 10000) => page.waitForFunction(fn, arg, { polling: 55, timeout })
  const locate = (s) => page.locator(s)
  const choice = (id) => locate('.game-choice[data-game-id="' + id + '"]')
  const view = (id) => locate('.app-page[data-view="' + id + '"]')
  const ready = async () => {
    await wait(
      () =>
        document.querySelector('.hero-status') && document.querySelector('.hero-status').dataset.state !== 'checking',
    )
  }
  const setNavPosition = async (position) => {
    await nav('settings')
    await locate('.settings-page > .ui-tabs').getByRole('button', { name: /^(外观与交互|Appearance)$/ }).click()
    const group = locate('.settings-page').getByRole('group', { name: /^(导航位置|Navigation)$/ })
    await group.getByRole('button', { name: position === 'left' ? /^(左侧|Left)$/ : /^(顶部|Top)$/ }).click()
    await locate('.desk-frame[data-navigation="' + (position === 'left' && (await page.evaluate(() => innerWidth < 1080)) ? 'drawer' : position) + '"]').waitFor()
  }
  const nav = async (id) => {
    const verify = await chooseView(page, id)
    await view(id).waitFor()
    await wait(() => !document.querySelector('main .ui-loading'))
    await verify()
    if (id === 'mods') await ready()
  }
  const resize = async (width, height) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: width,
      screenHeight: height,
    })
    await wait(([w, h]) => innerWidth === w && innerHeight === h, [width, height])
    await delay(240)
  }
  const render = async () => {
    await page.evaluate(() => document.fonts.ready)
    await delay(280)
    const { data } = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
      fromSurface: true,
    })
    return data
  }
  const shot = async (name) => {
    if (!output) return
    await page.mouse.move(1, 1)
    const bytes = Buffer.from(await render(), 'base64')
    const dims = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
    assert.deepEqual(dims, await page.evaluate(() => [innerWidth, innerHeight]), 'Unexpected viewport for ' + name)
    await fs.writeFile(path.join(output, name + '.png'), bytes)
  }
  const metrics = []
  const inspect = async (label) => {
    const layout = await page.evaluate(() => {
      const out = []
      const bar = document.querySelector('.desk-titlebar')
      const main = document.querySelector('.tool-layer .app-page[data-view],.mod-workspace:not([inert])[data-view]') || document.querySelector('.app-page[data-view]')
      for (const el of [
        document.documentElement,
        bar,
        main,
        ...document.querySelectorAll(
          '.launch-dock,.dock-actions,.manager-toolbar,.workspace-tabs,.workspace-tabs button,.desk-system,.desk-brand,.game-picker,.game-picker-name,.desk-menu-trigger,.workspace-side,.workspace-side .desk-link span,.side-drawer,.inventory-split,.inventory-inspector,.mod-entry,.workspace-head,.workspace-sources,.launch-guide,.ui-heading,.inventory-footer,.ui-modal,.jump-dialog,.jump-results',
        ),
      ]) {
        if (el && el.clientWidth > 0 && el.scrollWidth - el.clientWidth > 3)
          out.push([el.className, el.scrollWidth - el.clientWidth])
      }
      const controls = [
        ...bar.querySelectorAll('button'),
        ...document.querySelectorAll(
          '.launch-dock button,.workspace-head button,.workspace-sources button,.manager-toolbar button,.launch-guide button,.inventory-footer button,.mod-drawer .mod-drawer-close,.jump-field',
        ),
      ]
      for (const el of controls) {
        const r = el.getBoundingClientRect()
        if (!r.width) continue
        if (r.right > innerWidth + 1 || r.left < -1 || r.top < -1 || r.bottom > innerHeight + 1)
          out.push(['boundary', el.className])
      }
      const system = bar.querySelector('.desk-system').getBoundingClientRect()
      const picker = bar.querySelector('.game-picker')?.getBoundingClientRect()
      const tabs = bar.querySelector('.workspace-tabs, .desk-menu-trigger')?.getBoundingClientRect()
      const leftAnchor = tabs || picker
      if (leftAnchor && leftAnchor.right > system.left + 1) out.push(['overlap', 'titlebar'])
      if (tabs && picker && picker.right > tabs.left + 1) out.push(['overlap', 'titlebar'])
      const text = main.querySelector('h1')?.innerText
      return { width: innerWidth, height: innerHeight, view: main.dataset.view, title: text, issues: out }
    })
    metrics.push({ label, ...layout })
    if (output) await fs.writeFile(path.join(output, 'ui-metrics.json'), JSON.stringify(metrics, null, 2))
    assert.deepEqual(layout.issues, [], label + ' ' + JSON.stringify(layout))
  }
  const palette = locate('.jump-dialog')
  const field = palette.getByRole('combobox')
  const find = async (term = '') => {
    await page.keyboard.press('Control+k')
    await field.waitFor()
    await wait(() => document.activeElement === document.querySelector('.jump-field input'))
    if (term) await field.fill(term)
  }
  const done = async () => {
    await field.press('Enter')
    await palette.waitFor({ state: 'hidden' })
  }
  const escape = () => page.keyboard.press('Escape')
  const data = async () => invoke(game, 'game:manager', 'inventory')
  const largeList = async () => {
    const root = path.join(home, 'Mods')
    const names = Array.from({ length: 1000 }, (_, n) => 'Batch ' + String(n).padStart(4, '0'))
    names[0] += ' · ' + '长文件名 LongName '.repeat(4) + '结束'
    for (let i = 0; i < names.length; i += 20) {
      await Promise.all(
        names.slice(i, i + 20).map(async (name) => {
          const dir = path.join(root, name, 'parts')
          await fs.mkdir(dir, { recursive: true })
          await fs.writeFile(path.join(dir, 'item.dcx'), 'Inert test entry')
        }),
      )
    }
    await resize(1190, 730)
    const start = Date.now()
    await nav('mods')
    await locate('.workspace-refresh').click()
    const items = locate('.mod-entry')
    await items.first().waitFor({ timeout: 30000 })
    const initial = await items.count()
    const mounted = Date.now() - start
    assert.equal(initial, 100)
    assert.equal((await data()).packages.length, 1000)
    await inspect('large-inventory')
    await shot('large-inventory')
    const pager = locate('.mod-pager')
    assert.match(await pager.innerText(), /1 \/ 10 · 1000/)
    await pager.getByRole('button', { name: '最后一页' }).click()
    await wait(() => document.activeElement?.matches('.mod-pager button:enabled'))
    assert.equal(await items.last().locator('.entry-order').innerText(), '1000')
    await page.keyboard.press('Home')
    await wait(() => document.activeElement?.matches('.mod-pager button:enabled'))
    assert.equal(await items.first().locator('.entry-order').innerText(), '01')
    const timings = []
    const search = locate('.inventory-split .search-control input')
    for (const key of ['Batch 0890', 'Batch 0999', '结束']) {
      const before = Date.now()
      await search.fill(key)
      await wait(() => document.querySelectorAll('.mod-entry').length === 1)
      const found = Date.now()
      assert((await items.locator('.entry-main').innerText()).includes(key))
      await search.fill('')
      await wait((n) => document.querySelectorAll('.mod-entry').length === n, initial)
      timings.push({ filter: found - before, clear: Date.now() - found })
    }
    console.log(
      '1000-package inventory (ms, including browser round trips)',
      JSON.stringify({ mounted, initial, timings }),
    )
    if (process.argv.includes('--time-input')) {
      // Keep the normal end-to-end assertions above. Time input through DOM
      // commit on the WebView clock so the 55 ms polling interval is excluded.
      const sample = async (value, expected) => {
        const clock = await search.evaluateHandle((input, count) => {
          let start
          let finish
          const done = new Promise((resolve) => {
            finish = resolve
          })
          const observer = new MutationObserver(() => {
            if (document.querySelectorAll('.mod-entry').length === count) stop(performance.now() - start)
          })
          function begin(event) {
            if (event.target !== input) return
            start = performance.now()
            document.removeEventListener('input', begin, true)
            observer.observe(document.body, { childList: true, subtree: true })
          }
          function stop(elapsed) {
            document.removeEventListener('input', begin, true)
            observer.disconnect()
            clearTimeout(timeout)
            finish(elapsed)
          }
          const timeout = setTimeout(() => stop(null), 10000)
          document.addEventListener('input', begin, true)
          return { done }
        }, expected)
        try {
          await search.fill(value)
          const elapsed = await clock.evaluate((timer) => timer.done)
          assert(Number.isFinite(elapsed), 'Input did not update the list')
          assert.equal(await items.count(), expected)
          return Math.round(elapsed * 10) / 10
        } finally {
          await clock.dispose()
        }
      }
      const samples = []
      for (let iteration = 0; iteration < 3; iteration++) {
        for (const key of ['Batch 0890', 'Batch 0999', '结束']) {
          const filter = await sample(key, 1)
          assert((await items.locator('.entry-main').innerText()).includes(key))
          samples.push({ filter, clear: await sample('', initial) })
        }
      }
      console.log('Input to DOM commit (ms)', JSON.stringify(samples))
    }
    const rules = locate('.inspector-options')
    assert.equal(await rules.locator('.ui-select').count(), 0)
    await rules.locator('summary').click()
    await rules.locator('.rule-search').fill('Batch 0999')
    await rules.locator('.ui-select').first().click()
    await page.getByRole('option', { name: 'Batch 0999', exact: true }).click()
    await rules.locator('.mod-dependency').waitFor()
    await locate('.save-state[data-pending=false]').waitFor()
    assert.equal((await data()).packages[0].loadBefore[0].id, 'Batch 0999')
    await rules.locator('.rule-search').fill('')
    await rules.locator('summary').scrollIntoViewIfNeeded()
    await shot('large-rule')
    await rules.locator('summary').click()
    await rules.locator('.ui-select').first().waitFor({ state: 'detached' })
    console.log('Deferred load rule editor found and persisted the 1000th package')
    await locate('.mod-view').click()
    await locate('.ui-modal .ui-select').click()
    await page.getByRole('option', { name: '全部显示', exact: true }).click()
    await wait(() => !document.querySelector('[role=listbox]'))
    await escape()
    await locate('.ui-modal').waitFor({ state: 'hidden' })
    await wait(() => document.querySelectorAll('.mod-entry').length === 1000)
    await nav('settings')
    await nav('mods')
    await wait(() => document.querySelectorAll('.mod-entry').length === 1000)
    assert.equal(await pager.count(), 0)
    console.log('First/last, Home key, focus and explicit show-all preference passed')
    await nav('mods')
    await settled()
  }
  const verifyLinkedPack = async () => {
    // Only the disposable portable fixture is seeded. The real engine reads the INI in preview mode.
    const base = path.join(home, 'UI fixture pack')
    const ini = path.join(base, 'YAFSML.ini')
    const options = path.join(home, 'Games', game, 'engine-options.json')
    await nav('profiles')
    await fs.mkdir(path.join(base, 'textures', 'parts'), { recursive: true })
    await fs.writeFile(path.join(base, 'textures', 'parts', 'map.dcx'), 'Inert data')
    await fs.writeFile(path.join(base, 'example.dll'), 'Inert text, no executable content.')
    await fs.writeFile(ini, 'game=nightreign\n[mod]\ntextures=textures\n[dll]\nexample=example.dll\n')
    await fs.mkdir(path.dirname(options), { recursive: true })
    await fs.writeFile(
      options,
      JSON.stringify({
        version: 1,
        gameId: game,
        profiles: { default: { preference: 'auto', packPath: ini } },
      }),
      { flag: 'wx' },
    )
    await nav('mods')
    await locate('.pack-view[aria-busy=false] .pack-item').first().waitFor()
    assert.equal(await locate('.pack-view .pack-item').count(), 2)
    assert.match(await locate('.pack-view').innerText(), /example\.dll/)
    assert.match(await locate('.pack-view').innerText(), /textures/)
    assert.equal(await locate('.mod-entry, .inventory-list').count(), 0, 'Bound profiles must not expose editable inventory')
    assert.equal(await locate('.install-now').isEnabled(), false)
    assert.equal(await locate('.launch-alerts[data-kind=pack]').count(), 0)
    assert.equal(await locate('.dock-pack, .dock-engine').count(), 1)
    assert.match(await locate('.dock-pack[data-linked=true]').innerText(), /YAFSML/)
    assert.equal(await locate('.dock-stats [data-action="package"] b').innerText(), '1')
    await shot('pack-contents')
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('nmodm-drop', { detail: [] })))
    await locate('.ui-toast.warn').filter({ hasText: '已绑定整合包' }).first().waitFor()
    await page.keyboard.press('Control+f')
    const search = locate('.pack-view .search-control input')
    await search.waitFor()
    assert(await search.evaluate((input) => document.activeElement === input))
    await search.fill('EXAMPLE.dll')
    assert.equal(await locate('.pack-view .pack-item').count(), 1)
    assert.match(await locate('.pack-view .pack-item').innerText(), /example\.dll/)
    await search.fill('does-not-exist')
    assert.equal(await locate('.pack-view .pack-item').count(), 0)
    await locate('.pack-view').getByText('没有匹配的资源包或 DLL').waitFor()
    await escape()
    assert.equal(await locate('.pack-view .pack-item').count(), 2)
    await page.keyboard.press('Control+k')
    await locate('.jump-field input').fill('nexus')
    await locate('.jump-dialog [data-result="nexus"]').click()
    await locate('.ui-toast.warn').filter({ hasText: '请先切换方案或解绑' }).waitFor()
    assert.equal(await locate('.mods-page').getAttribute('data-source'), 'local')
    assert.equal(await locate('.pack-view .pack-item').count(), 2)
    await nav('profiles')
    const boundPlan = locate('.profiles-page')
    await boundPlan.getByRole('button', { name: '复制原方案', exact: true }).waitFor()
    assert.equal(await boundPlan.locator('.form-pair input:enabled').count(), 0)
    await boundPlan.getByRole('button', { name: '查看整合包', exact: true }).click()
    await locate('.pack-view[aria-busy=false] .pack-item').first().waitFor()
    const fixture = path.join(home, 'fixture-steam', 'nightreign.exe')
    await fs.writeFile(fixture, 'Inert placeholder for path validation, never executed')
    assert.equal((await api('saveGameInstallation', game, fixture)).success, true)
    await settled()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await ready()
    const report = await invoke(game, 'game:diagnostics', 'default', 'preflight')
    assert.deepEqual(report.graph.nodes.map((n) => n.kind).sort(), ['native', 'package'], JSON.stringify(report.issues))
    await nav('mods')
    for (const kind of ['package', 'native']) {
      const tile = locate('.dock-stats [data-action="' + kind + '"]')
      assert.equal(await tile.locator('b').innerText(), '1')
      await tile.click()
      const nodes = locate('.diag-vertices .diag-node')
      await nodes.first().waitFor()
      assert.equal(await nodes.count(), 1)
      assert.equal(await nodes.first().getAttribute('data-kind'), kind)
      await inspect('linked-' + kind)
      if (kind === 'native') await shot('linked-dll')
      await locate('.diag').getByRole('button', { name: '全部', exact: true }).click()
      assert.equal(await nodes.count(), 2)
      await nav('mods')
    }
    await nav('diagnostics')
    const fixes = locate('.diag [data-fix]')
    await fixes.first().waitFor()
    const targets = await fixes.evaluateAll((items) => items.map((el) => el.dataset.fix))
    assert.equal(new Set(targets).size, targets.length, 'Duplicate repair shortcuts')
    await locate('.diag [data-fix=engines]').click()
    await locate('.pack-options').waitFor()
    assert.equal(await page.getByRole('listbox').count(), 0, 'Engine changes must stay locked for a bound pack')
    await escape()
    await locate('.pack-options').waitFor({ state: 'hidden' })
    await locate('.dock-pack[data-linked=true]').click()
    await locate('.pack-options').waitFor()
    assert.equal(await locate('.game-setup').count(),0)
    await locate('.engine-link').getByRole('button', { name: '解除绑定' }).click()
    await locate('.engine-link').getByRole('button', { name: '绑定整合包' }).waitFor()
    await escape()
    await locate('.pack-options').waitFor({state:'hidden'})
    await ready()
    assert.equal(await page.getByRole('listbox').count(), 0, 'A refresh must not replay the engine link')
    assert.equal((await invoke(game, 'game:engine', 'default', { op: 'status' })).packPath, null)
    // Keep the inert installation pinned when another copy of this title is running.
    if (!process.argv.includes('--fixture-game')) {
      assert.equal((await api('saveGameInstallation', game, null)).success, true)
    }
    await settled()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await ready()
    console.log('Bound pack opened separate package and DLL lists, filter reset and unlink passed')
  }

  const verifyWorkspace = async (pages) => {
    const layout = async (mode) => locate('.desk-frame[data-navigation="' + mode + '"]').waitFor()
    const sameLinks = async () => assert.deepEqual((await allDestinations(page)).sort(), [...pages].sort())
    assert.equal(await locate('.desk-titlebar .nav-position').count(), 0, 'Layout toggle must live in Settings only')
    assert.equal(await locate('.launch-art').count(), 0, 'Big launch cover should be removed')
    assert.equal(
      await locate('.dock-stats [data-action="choose-engine"]').count(),
      0,
      'Engine must not be duplicated in the top summary band',
    )
    const picker = locate('.dock-engine')
    const preference = async () => (await invoke(game, 'game:engine', 'default', { op: 'status' })).preference
    const before = await preference()
    await picker.click()
    const menu = page.getByRole('listbox')
    await menu.waitFor()
    assert.equal(await picker.getAttribute('aria-expanded'), 'true')
    assert.equal(await menu.getByRole('option').count(), 4)
    assert.match(await menu.innerText(), /ME3/)
    assert.match(await menu.innerText(), /YAFSML/)
    await shot('engine-choices')
    await escape()
    await menu.waitFor({ state: 'hidden' })
    assert.equal(await preference(), before)
    await picker.click()
    await menu.getByRole('option', { name: /YAFSML/ }).click()
    const confirm = locate('.ui-modal[data-layer=confirm]')
    await confirm.waitFor()
    await escape()
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(await preference(), before)
    assert.equal(await locate('.brand-monogram').count(), 0)
    await locate('.workspace-setup').click()
    await locate('.launch-flags').waitFor()
    const launch = locate('.game-setup .launch-preferences')
    await launch.waitFor()
    assert.equal(await launch.locator('[role=switch]').count(), 3)
    const logos = launch.getByRole('switch', { name: '显示游戏片头', exact: true })
    const tabs = locate('.settings-page > .ui-tabs')
    await wait(() => document.querySelector('.launch-preferences [role=switch]:enabled'))
    const original = await logos.getAttribute('aria-checked')
    await logos.click()
    await wait((before) => document.querySelector('.launch-preferences [role=switch]')?.getAttribute('aria-checked') !== before, original)
    await settled()
    assert.equal((await api('getLaunchParams')).params.includes('--show-logos'), original !== 'true')
    await shot('settings-game')
    await logos.click()
    await wait((before) => document.querySelector('.launch-preferences [role=switch]')?.getAttribute('aria-checked') === before, original)
    await settled()
    await escape()
    await locate('.game-setup').waitFor({ state: 'hidden' })
    await nav('settings')
    assert.equal(await tabs.getByRole('button', { name: '游戏启动', exact: true }).count(), 0)
    assert.equal(await tabs.locator('button').count(), 5)
    await tabs.getByRole('button', { name: '引擎与组件', exact: true }).click()
    await locate('.kit-location').waitFor()
    await locate('.settings-block').getByRole('combobox', { name: '默认 ME3 来源', exact: true }).waitFor()
    await shot('settings-engines')
    await tabs.getByRole('button', { name: '外观与交互', exact: true }).click()
    assert.equal(await tabs.locator('[aria-pressed=true]').innerText(), '外观与交互')
    const positions = locate('.settings-page').getByRole('group', { name: '导航位置', exact: true })
    await positions.getByRole('button', { name: '左侧' }).click()
    await layout('left')
    assert.equal(await positions.locator('[aria-pressed=true]').innerText(), '左侧')
    assert.equal(
      await locate('.workspace-side .side-game .game-picker').count(),
      1,
      'Game picker must sit above the sidebar navigation group',
    )
    assert.equal(await locate('.desk-titlebar .game-picker').count(), 0)
    await inspect('settings-left')
    await shot('settings-left')
    await settled()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await ready()
    await layout('left')
    await sameLinks()
    assert.equal((await api('getLaunchParams')).params.includes('--show-logos'), original === 'true')
    assert.deepEqual(await locate('.workspace-side .desk-link').evaluateAll((els) => els.slice(0, 2).map((el) => el.dataset.page)),
      ['mods','profiles'])
    await inspect('navigation-left')
    await shot('side-navigation')
    const sideHome = locate('.workspace-side [data-page=mods]')
    await sideHome.press('ArrowDown')
    await wait(() => document.activeElement?.dataset.page === 'profiles')
    await page.keyboard.press('ArrowUp')
    await wait(() => document.activeElement?.dataset.page === 'mods')
    await locate('.workspace-setup').click()
    await locate('.launch-flags').getByRole('button', { name: '管理引擎', exact: true }).click()
    await view('settings').locator('.kit-location').waitFor()
    assert.equal(await tabs.locator('[aria-pressed=true]').innerText(), '引擎与组件')
    await nav('mods')
    console.log('Engine chooser, Escape, YAFSML cancellation, sidebar game picker and layout persistence passed')

    // Only visit the page. Never create rooms, start a tunnel or alter real network settings.
    const started = await page.evaluate(() => performance.timeOrigin)
    let documents = 0
    const onFrame = (frame) => {
      if (frame === page.mainFrame()) documents++
    }
    page.on('framenavigated', onFrame)
    const visitLan = async () => {
      await nav('vlan')
      await locate('.network-page .ui-tabs button:enabled').first().waitFor()
      await settled()
      assert.equal(await page.evaluate(() => performance.timeOrigin), started)
      assert.equal(documents, 0, 'Entering the LAN page must not reload the document')
      assert.equal(app.exitCode, null, 'The desktop process must stay alive')
    }
    await visitLan()
    await shot('side-lan')
    await switchGame(page, 'elden-ring')
    await locate('.mods-page[data-game=elden-ring]').waitFor()
    await ready()
    assert.deepEqual(
      (await allDestinations(page)).sort(),
      pages.filter((p) => !['config', 'misc', 'vlan'].includes(p)).sort(),
    )
    await switchGame(page, game)
    await locate('.mods-page[data-game=nightreign]').waitFor()
    await ready()
    await resize(1080, 640)
    await layout('left')
    await inspect('navigation-left-small')
    await resize(832, 512)
    await layout('drawer')
    await sameLinks()
    await openMenu(page, 'drawer')
    await wait(() => document.activeElement?.dataset.page === 'mods')
    await inspect('navigation-drawer')
    await shot('navigation-drawer')
    await closeMenu(page, 'drawer')
    await wait(() => document.activeElement?.matches('.desk-menu-trigger'))
    await visitLan()
    await nav('mods')
    await resize(1487, 1058)
    await layout('left')
    await setNavPosition('top')
    await layout('top')
    await visitLan()
    await nav('mods')
    await settled()
    assert.equal(await page.evaluate(() => performance.timeOrigin), started)
    assert.equal(documents, 0)
    page.off('framenavigated', onFrame)
    console.log('Nightreign LAN entry in side, drawer and top menus kept the same WebView and process', app.pid)
  }

  const firstRun = async () => {
    // Start the WebView with English already selected, no art, no game paths or mods.
    await resize(832, 512)
    assert.equal((await api('setLanguage', 'en_US')).success, true)
    await settled()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await wait(() => document.documentElement.lang === 'en')
    await ready()
    assert.equal(await locate('.hero-launch').getAttribute('data-state'), 'path')
    const guide = locate('.launch-guide')
    await guide.getByRole('button', { name: 'Install mods', exact: true }).waitFor()
    const front = async (...selectors) => {
      await page.evaluate(() => document.fonts.ready)
      await delay(215)
      for (const selector of selectors) {
        const usable = await locate(selector)
          .first()
          .evaluate((el) => {
            const rect = el.getBoundingClientRect()
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
            return rect.width > 0 && rect.top >= 0 && rect.bottom <= innerHeight && el.contains(hit) && !el.disabled
          })
        assert(usable, 'Offscreen, disabled or obstructed on first run: ' + selector)
      }
    }
    await front('.hero-launch', '.dock-check', '.launch-guide button:nth-of-type(3)', '.console-status')
    await inspect('first-run-en')
    await shot('first-run-en')
    await locate('.workspace-tabs .desk-link[data-page=mods]').press('ArrowRight')
    await wait(() => document.activeElement?.dataset.page === 'profiles')
    await page.keyboard.press('Home')
    await wait(() => document.activeElement?.dataset.page === 'mods')
    await openMenu(page, 'games')
    await page.keyboard.press('Control+k')
    assert.equal(await palette.count(), 0)
    await closeMenu(page, 'games')
    await wait(() => document.activeElement?.matches('.game-picker'))
    await resize(1080, 640)
    await setNavPosition('left')
    await nav('mods')
    await inspect('sidebar-en')
    await shot('sidebar-en')
    await setNavPosition('top')
    await nav('misc')
    for (const width of [1281, 1161, 1010, 1009, 895, 832, 740]) {
      await resize(width, 640)
      await inspect('header-en')
    }
    await resize(832, 512)
    await nav('mods')
    await guide.getByRole('button', { name: 'Dismiss setup guide' }).click()
    await wait(() => document.activeElement?.matches('.workspace-setup'))
    await switchGame(page, 'elden-ring')
    await locate('.mods-page[data-game=elden-ring]').waitFor()
    await ready()
    assert.equal(await guide.count(), 0)
    await shot('first-run-dismissed')
    await front('.workspace-setup', '.install-now', '.desk-link[data-page=profiles]', '.console-status')
    await locate('.workspace-setup').click()
    await front('.setup-reopen', '.launch-paths .path-line button')
    assert.equal(await locate('.launch-paths .path-line button').first().innerText(), 'Browse')
    await inspect('first-run-dismissed')
    await escape()
    await locate('.game-setup').waitFor({state:'hidden'})
    await locate('.inventory-list').getByRole('button',{name:'Install mods',exact:true}).waitFor()
    await front('.empty-install', '.install-now', '.console-status')
    await inspect('first-run-install')
    await shot('first-run-install')
    await nav('library')
    await locate('.library-page[data-resource=backups] .vault-panel').waitFor()
    assert.equal(await locate('.library-tabs button').count(), 0)
    assert.equal(await locate('.tool-layer .tool-return').count(), 1)
    await inspect('first-run-backups')
    await nav('mods')
    await locate('.workspace-setup').click()
    await locate('.setup-reopen').click()
    await wait(() => document.activeElement?.matches('.launch-guide button:first-of-type'))
    // File pickers are exercised by the opt-in picker suite. Verify that the
    // guide now exposes the real install button and opens the reorder view in place.
    await front('.launch-guide button:nth-of-type(2)', '.install-now')
    await guide.locator('button').nth(2).click()
    await locate('.mode-order[aria-pressed=true]').waitFor()
    await locate('.mode-tree').click()
    await nav('mods')
    await switchGame(page, game)
    await locate('.mods-page[data-game=nightreign]').waitFor()
    await ready()
    await guide.waitFor()
    await locate('.desk-language').click()
    await page.getByRole('option', { name: '简体中文', exact: true }).click()
    await wait(() => document.documentElement.lang === 'zh-CN')
    await settled()
    console.log(
      'Clean offline first run, guide recovery, mouse-only game and install access passed at 832 × 512 in English',
    )
  }
  try {
    await ready()
    if (process.argv.includes('--large-list')) return await largeList()
    await firstRun()
    assert.equal(await locate('.game-picker img').count(), 0)
    await resize(1487, 1058)
    await shot('launcher')
    await inspect('launcher')
    const pages = await allDestinations(page)
    assert.deepEqual([...pages].sort(), ['mods','profiles','vlan','misc','games','settings'].sort())
    assert.deepEqual(await locate('.workspace-tabs .desk-link').evaluateAll((els) => els.map((el) => el.dataset.page)),
      ['mods','profiles'])
    await openMenu(page, 'games')
    assert.equal(await locate('.game-choice img').count(), 0)
    assert.equal(await choice(game).getAttribute('aria-checked'), 'true')
    const games = await locate('.game-choice').evaluateAll((rows) => rows.map((e) => e.dataset.gameId))
    assert.deepEqual(games, ['elden-ring', 'nightreign', 'sekiro', 'ds3', 'armoredcore6'])
    await shot('game-switcher')
    await closeMenu(page, 'games')
    await verifyWorkspace(pages)
    await verifyLinkedPack()
    await nav('profiles')
    await locate('.profile-title').waitFor()
    assert.equal(await locate('.records-list').count(), 0)
    await shot('profile-single')
    await nav('mods')
    for (const label of ['高清画质', '独立存档', '探索路线', '测试方案'])
      await invoke(game, 'game:profiles-create', label)
    await nav('profiles')
    await wait(() => document.querySelectorAll('.record-row').length === 5)
    await shot('profiles')
    await resize(1470, 1070)
    await locate('.record-row').first().focus()
    await find()
    const targets = await palette.getByRole('option').evaluateAll((rows) => rows.map((e) => e.dataset.result))
    const shortcuts = ['game-setup','quicklaunch', 'vault', 'downloads', 'nexus', 'community', 'me3', 'updates', 'diagnostics', 'help']
    assert.deepEqual(targets.sort(), [...games, ...pages, ...shortcuts].sort())
    await shot('search')
    await field.press('ArrowUp')
    assert.equal(await palette.locator('[aria-selected=true]').getAttribute('data-result'), 'armoredcore6')
    await field.press('ArrowDown')
    assert.equal(await palette.locator('[aria-selected=true]').getAttribute('data-result'), 'mods')
    for (const [word, id] of [
      ['ELDEN RING', 'elden-ring'],
      ['法环', 'elden-ring'],
      ['黑夜君临', 'nightreign'],
      ['黑魂3', 'ds3'],
      ['装甲核心Ⅵ', 'armoredcore6'],
      ['SK', 'sekiro'],
    ]) {
      await field.fill(word)
      assert.equal(await palette.getByRole('option').count(), 1, word)
      assert.equal(await palette.getByRole('option').getAttribute('data-result'), id)
    }
    await field.fill('无匹配的页面不存在')
    await field.press('Enter')
    await palette.getByRole('status').waitFor()
    await escape()
    await wait(() => document.activeElement?.matches('.record-row'))
    await nav('mods')
    await find('ＥＲ')
    assert.equal(await palette.getByRole('option').count(), 1)
    await done()
    await locate('.mods-page[data-game=elden-ring]').waitFor()
    await ready()
    await shot('elden-ring')
    await openMenu(page, 'games')
    await choice('elden-ring').focus()
    await page.keyboard.press('ArrowDown')
    await wait(() => document.activeElement?.dataset.gameId === 'nightreign')
    await page.keyboard.press('ArrowDown')
    await wait(() => document.activeElement?.dataset.gameId === 'sekiro')
    await page.keyboard.press('Enter')
    await locate('.mods-page[data-game=sekiro]').waitFor()
    await ready()
    assert.equal((await allDestinations(page)).includes('config'), false)
    await find('NR')
    await done()
    await locate('.mods-page[data-game=nightreign]').waitFor()
    await ready()
    await locate('.workspace-setup').click()
    assert.equal(await locate('.launch-paths .can-copy').first().evaluate(el=>getComputedStyle(el).userSelect),'none')
    await escape()
    await locate('.game-setup').waitFor({state:'hidden'})
    // Verify QuickJump mouse closing (both backdrop click over titlebar and close button) & non-selectable UI text.
    await locate('.quick-jump-trigger').click()
    await field.waitFor()
    const selectPolicy = await page.evaluate(() => ({
      body: getComputedStyle(document.body).userSelect,
      heading: getComputedStyle(document.querySelector('.workspace-head h1')).userSelect,
      portal: getComputedStyle(document.querySelector('.jump-dialog')).userSelect,
      input: getComputedStyle(document.querySelector('.jump-field input')).userSelect,
    }))
    assert.deepEqual(selectPolicy, {
      body: 'none',
      heading: 'none',
      portal: 'none',
      input: 'text',
    })
    // Moving the mouse over visible search rows must highlight without auto-scrolling the list.
    const hoverBox = await page.evaluate(() => {
      const box = document.querySelector('.jump-results')
      box.scrollTop = 0
      const rect = box.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, top: rect.top + 36, bottom: rect.bottom - 10 }
    })
    await page.mouse.move(hoverBox.x, hoverBox.top)
    await page.mouse.move(hoverBox.x, hoverBox.bottom, { steps: 8 })
    await delay(120)
    assert.equal(
      await page.evaluate(() => document.querySelector('.jump-results').scrollTop),
      0,
      'Hovering search options must not auto-scroll the results list',
    )
    await page.mouse.click(24, 24)
    await palette.waitFor({ state: 'hidden' })
    await locate('.quick-jump-trigger').click()
    await field.waitFor()
    await locate('.jump-close').click()
    await palette.waitFor({ state: 'hidden' })
    // Verify Settings -> Help & about no longer shows the redundant First-run box.
    await nav('settings')
    await locate('.settings-page .ui-tabs').getByRole('button', { name: '帮助与关于', exact: true }).click()
    assert.equal(await locate('.settings-page .help-step').count(), 0)
    await nav('mods')
    console.log(
      'Keyboard, mouse-close search, text-selection guard, 8 destinations, 10 shortcuts, 5 games, fuzzy search and focus restoration passed',
    )
    await nav('quicklaunch')
    const draft = locate('#preset-name')
    const initial = await draft.inputValue()
    const typed = '试验草稿 2.0'
    await draft.fill(typed)
    const confirm = locate('.ui-modal[data-layer=confirm]')
    for (const act of ['search', 'game', 'manage', 'header', 'tools', 'plan-tab', 'esc']) {
      if (act === 'search') {
        await find('profiles')
        await done()
      }
      if (act === 'esc') {
        await draft.focus()
        await escape()
        assert.equal(await draft.inputValue(), typed)
        assert.equal(await confirm.count(), 0)
        assert.equal(await draft.evaluate(el => el === document.activeElement), false)
        await escape()
      }
      if (act === 'game') await switchGame(page, 'ds3')
      if (act === 'manage') await chooseView(page, 'games')
      if (act === 'header') await locate('.workspace-tabs [data-page=mods]').click()
      if (act === 'tools') await chooseView(page, 'misc')
      if (act === 'plan-tab') await locate('.presets-page .ui-heading .ui-tabs button').first().click()
      await confirm.waitFor()
      await page.keyboard.press('Control+k')
      assert.equal(await palette.count(), 0)
      await escape()
      await confirm.waitFor({ state: 'hidden' })
      await wait(() => document.activeElement?.id === 'preset-name')
      assert.equal(await draft.inputValue(), typed)
      assert.equal(await locate('.game-picker').getAttribute('data-game-id'), game)
    }
    await draft.fill(initial)
    await setNavPosition('left')
    await nav('quicklaunch')
    await draft.fill(typed)
    for (const act of ['sidebar', 'drawer']) {
      if (act === 'sidebar') await chooseView(page, 'mods')
      if (act === 'drawer') {
        await resize(832, 512)
        await chooseView(page, 'settings')
      }
      await confirm.waitFor()
      await escape()
      await confirm.waitFor({ state: 'hidden' })
      await wait(() => document.activeElement?.id === 'preset-name')
      assert.equal(await draft.inputValue(), typed)
    }
    await resize(1487, 1058)
    await draft.fill(initial)
    await setNavPosition('top')
    console.log('Every navigation route respected a cancelled draft and returned focus to the editor')
    await nav('mods')
    await resize(1487, 1058)
    const root = path.join(home, 'Mods')
    const names = ['Ash Overhaul', 'Camera', 'Map Pins', 'Moonlight', 'Sky', 'UI Scale', 'Weather', '隐形披风']
    const dlls = ['CameraTools.dll', 'CoopHelper.dll', 'FrameTiming.dll']
    for (const name of names) {
      const dir = path.join(root, name, 'parts')
      await fs.mkdir(dir, { recursive: true })
      const file = ['UI Scale', 'Map Pins'].includes(name) ? 'ui' : ['Camera', 'Sky'].includes(name) ? 'lighting' : name
      await fs.writeFile(path.join(dir, file + '.dcx'), 'Inert package ' + name)
    }
    for (const name of dlls) await fs.writeFile(path.join(root, name), 'Inert file. No binary content.')
    await nav('mods')
    const item = (name) => locate('.mod-entry').filter({ has: page.getByText(name, { exact: true }) })
    const pick = (name) => item(name).locator('.entry-main')
    await wait(() => document.querySelectorAll('.mod-entry').length === 11)
    for (const name of [...names.slice(0, 6), ...dlls.slice(1)]) await item(name).getByRole('switch').click()
    await pick('Map Pins').click()
    const note = '在地图上显示标记，方便规划探索路线。'
    await locate('.inspector-body textarea').fill(note)
    await item('Map Pins').locator('.entry-warning').waitFor()
    assert.equal((await data()).packages.find((row) => row.id === 'Map Pins').comment, note)
    assert.equal(await locate('.inspector-location bdi').innerText(), path.join(root, 'Map Pins'))
    await inspect('populated-list')
    await shot('mods')
    await setNavPosition('left')
    await nav('mods')
    const states = new Set()
    for (const w of [1080, 1140, 1320]) {
      await resize(w, 680)
      await inspect('left-inventory')
      const content = await locate('.mods-page').evaluate(el => el.clientWidth)
      const compact = content <= 930
      states.add(compact)
      assert.equal(await locate('.inventory-split').getAttribute('data-panel'), String(!compact))
      assert.equal(await locate('.mod-drawer').count(), 0, 'Resize opened a modal')
      await pick('Map Pins').click()
      if (compact) {
        await locate('.mod-drawer').waitFor()
        assert.equal(await locate('.mod-drawer textarea').inputValue(), note)
        await escape()
        await locate('.mod-drawer').waitFor({ state:'hidden' })
      } else {
        assert.equal(await locate('.inventory-inspector textarea').inputValue(), note)
      }
      if (w === 1080) await shot('sidebar-inventory')
    }
    assert.equal(states.size, 2, 'Sidebar fixtures should cover both inline and compact details')
    await setNavPosition('top')
    await nav('mods')
    await resize(1487, 1058)
    await item('Map Pins').locator('.entry-warning').waitFor()
    assert.match(await item('Map Pins').locator('.entry-warning').innerText(), /UI Scale/)
    assert.match(await item('UI Scale').locator('.entry-warning').innerText(), /Map Pins/)
    await item('Map Pins').locator('.entry-warning').click()
    await locate('.mod-conflict').first().waitFor()
    assert.equal(await locate('.mod-conflict').count(), 1)
    assert.match(await locate('.mod-conflict').innerText(), /ui\.dcx/i)
    assert.match(await locate('.conflict-scope').innerText(), /Map Pins/)
    await shot('conflicts')
    await item('Camera').locator('.entry-warning').click()
    assert.match(await locate('.mod-conflict').innerText(), /lighting\.dcx/i)
    await locate('.conflict-scope').click()
    assert.equal(await locate('.mod-conflict').count(), 2)
    await pick('Map Pins').click()
    const search = locate('.inventory-split .search-control input')
    await locate('.mode-order').click()
    const position = await item('Map Pins').locator('.entry-order').innerText()
    await search.fill('探索路线')
    assert.equal(await locate('.mod-entry').count(), 1)
    assert.equal(await item('Map Pins').locator('.entry-order').innerText(), position)
    assert.equal(await item('Map Pins').locator('.entry-grip').isDisabled(), true)
    await search.fill('')
    await resize(832, 512)
    await locate('.inventory-inspector').waitFor({ state: 'hidden' })
    await inspect('compact-list')
    await shot('compact-list')
    const drawer = locate('.mod-drawer')
    await search.fill('no-such-mod-in-this-fixture')
    await locate('.mod-entry').first().waitFor({ state: 'hidden' })
    await locate('.mod-pane-trigger').click()
    await drawer.waitFor()
    assert(await drawer.getByRole('button', { name: '详情', exact: true }).isDisabled())
    await escape()
    await drawer.waitFor({ state: 'hidden' })
    await search.fill('')
    await item('Map Pins').waitFor()
    assert.equal(await drawer.count(), 0, 'Clearing a filter must not reopen the drawer')
    await pick('Map Pins').click()
    await drawer.waitFor()
    // Visibility alone includes the off-screen start of the slide-in animation.
    await wait(() => {
      const panel = document.querySelector('.mod-drawer[data-state="open"]:focus-within')
      return panel && panel.getAnimations().every((animation) => animation.playState === 'finished')
    })
    await drawer.locator('textarea').fill(note + '已复查')
    await page.keyboard.press('Control+k')
    assert.equal(await palette.count(), 0)
    await shot('compact-drawer')
    await inspect('compact-drawer')
    await escape()
    await wait(() => document.activeElement?.matches('.mod-entry[data-current=true] .entry-main'))
    assert.equal(await drawer.count(), 0)
    await locate('.console-status').click()
    await locate('.console-backdrop').waitFor()
    await escape()
    await wait(() => document.activeElement?.matches('.console-status') && !document.querySelector('main').inert)
    await nav('mods')
    assert.equal((await data()).packages.find((row) => row.id === 'Map Pins').comment, note + '已复查')
    console.log(
      'Real fixture conflict links, stable positions, filter lock, compact drawer, note save and console focus passed',
    )
    for (const [kind, label, count] of [
      ['package', '启用的包', 6],
      ['native', '启用的 DLL', 2],
    ]) {
      await locate('.dock-stats [data-action="' + kind + '"]').click()
      await wait(expected=>document.querySelector('.mod-filter')?.innerText===expected, label)
      assert.equal(await locate('.mod-filter').innerText(), label)
      await wait((n) => document.querySelectorAll('.mod-entry').length === n, count)
      await nav('mods')
    }
    await locate('.mod-filter').click()
    await page.getByRole('option',{name:'全部',exact:true}).click()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await nav('mods')
    const motions = await page.evaluate(() =>
      [...document.querySelectorAll('.workspace-cursor,.app-page,.mod-entry,.ui-toggle>span')].map((el) => {
        const s = getComputedStyle(el)
        return [s.transitionDuration, s.animationName]
      }),
    )
    assert(motions.length > 4)
    for (const [duration, animation] of motions) {
      assert.equal(duration, '0s')
      assert.equal(animation, 'none')
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await nav('mods')
    for (const [w, h] of [
      [1040, 640],
      [1010, 598],
      [945, 640],
      [895, 540],
      [832, 512],
      [740, 550],
    ]) {
      await resize(w, h)
      await inspect('sizing')
      assert.deepEqual((await allDestinations(page)).sort(), [...pages].sort())
    }
    await resize(832, 512)
    await find('诊断')
    await inspect('compact-search')
    await shot('compact-search')
    await escape()
    await resize(1320, 860)
    await shot('installed')
    console.log('Reduced motion, responsive navigation and compact search passed')
    // Keep keyboard focus on the same grip when the move unmounts the current page.
    await resize(1230, 760)
    for (let n = 1; n <= 18; n++) {
      const dir = path.join(root, 'Example ' + n, 'parts')
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, n + '.dcx'), 'Inert')
    }
    await nav('mods')
    await locate('.workspace-refresh').click()
    await wait(() => document.querySelectorAll('.mod-entry').length === 29)
    await locate('.mod-view').click()
    await locate('.ui-modal .ui-select').click()
    await page.getByRole('option', { name: '20', exact: true }).click()
    await wait(() => !document.querySelector('[role=listbox]'))
    await escape()
    await locate('.ui-modal').waitFor({ state: 'hidden' })
    const grips = locate('.mod-entry .entry-grip')
    assert.equal(await grips.count(), 20)
    const last = await grips.last().getAttribute('aria-label')
    await grips.last().press('ArrowDown')
    await wait(() => document.querySelectorAll('.mod-entry').length === 9)
    assert.equal(await locate('.entry-grip:focus').getAttribute('aria-label'), last)
    assert.equal(await locate('.mod-entry[data-current=true] .entry-order').innerText(), '21')
    await page.keyboard.press('ArrowUp')
    await wait(() => document.querySelectorAll('.mod-entry').length === 20)
    assert.equal(await locate('.entry-grip:focus').getAttribute('aria-label'), last)
    assert.equal(await locate('.mod-entry[data-current=true] .entry-order').innerText(), '20')
    await inspect('pagination')
    await nav('mods')
    await settled()
    console.log('Keyboard sorting across page boundaries retained focus in both directions')
    console.log('UI suite passed', metrics.length, 'layout measurements')
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
    await cdp.detach()
  }
}

async function checkBrightArtwork(page, render, resize) {
  // Replace only the background layer. Sample actual rendered pixels under text on
  // a white cover with CSS gradients still present; layout and text metrics stay intact.
  const hide = await page.addStyleTag({
    content:
      '.launch-art{background:#fff!important}.launch-art>*{visibility:hidden!important}' +
      '.hero-content h1,.hero-title-en,.hero-status,.launch-band>*{visibility:hidden!important}',
  })
  try {
    for (const [w, h] of [
      [1487, 1058],
      [832, 512],
    ]) {
      await resize(w, h)
      const data = await render()
      const samples = await page.evaluate(async (data) => {
        const image = await createImageBitmap(
          new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/png' }),
        )
        const canvas = document.createElement('canvas')
        canvas.width = image.width
        canvas.height = image.height
        const ctx = canvas.getContext('2d')
        ctx.drawImage(image, 0, 0)
        const rgb = ctx.getImageData(0, 0, canvas.width, canvas.height).data
        const luminance = ([r, g, b]) => {
          const [a, c, d] = [r, g, b]
            .map((v) => v / 255)
            .map((v) => (v < 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)))
          return 0.2126 * a + 0.7152 * c + 0.0722 * d
        }
        return Array.from(
          document.querySelectorAll(
            '.hero-content h1,.hero-title-en,.hero-status,.hero-profile>div>span,.dash-stats button>div',
          ),
          (el) => {
            const fg = luminance(
              getComputedStyle(el)
                .color.match(/\d+(\.\d+)?/g)
                .map(Number),
            )
            const range = document.createRange()
            range.selectNodeContents(el)
            let min = 100
            for (const r of range.getClientRects()) {
              for (let y = Math.ceil(r.top); y < Math.floor(r.bottom); y += 2)
                for (let x = Math.ceil(r.left); x < Math.floor(r.right); x += 2) {
                  const offset = (y * canvas.width + x) * 4
                  const bg = luminance(rgb.subarray(offset, offset + 3))
                  min = Math.min(min, (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05))
                }
            }
            return Number(min.toFixed(2))
          },
        )
      }, data)
      console.log('White artwork, minimum text contrast at', w, JSON.stringify(samples))
      assert(
        samples.length >= 7 && samples.every((r) => r >= 4.5 && r <= 21),
        'Unreadable launch text on white artwork',
      )
    }
  } finally {
    await hide.evaluate((el) => el.remove())
  }
}
