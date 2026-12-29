// Exercise the actual Mod workspace against a staged native data root. All
// resources are inert text. No game processes, user profiles or credentials.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { chooseView, switchGame } = require('./smoke-workspace.cjs')

module.exports = async function workspace({ page, api, invoke, home, capture, settled }) {
  const game = 'nightreign'
  const root = path.join(home, 'Mods')
  const locate = (s) => page.locator(s)
  const workspace = locate('.mod-workspace .mods-page')
  const main = locate('.launch-dock .hero-launch')
  const click = async (selector) => locate(selector).click()
  const shot = async (name) => {
    await settled()
    await capture(page, name)
  }
  const put = async (file, content) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
  }
  const names = [
    'Ashen Skies',
    'Better Camera',
    'Clear HUD',
    'Frostveil',
    'Golden Grace',
    'Map Details',
    'Misty Forest',
    'Night Armor',
    'Quiet Footsteps',
    'Seamless Menu',
    'Shifting Tides',
    'Silver Shield',
    'Starlight',
    'Wanderer Cloak',
    'Weather Overhaul',
    'Wide Interface',
  ]
  const placeholder = path.join(home, 'workspace-placeholder', 'nightreign.exe')
  const pinFixture = async () => {
    await put(placeholder, 'Not executable. Isolated UI test.')
    assert.equal((await api('saveGameInstallation', game, placeholder)).success, true)
  }
  const populate = async () => {
    for (const [i, name] of names.entries()) {
      await put(path.join(root, name, 'parts', i < 2 ? 'dusk.dcx' : name + '.dcx'), 'Fixture ' + name)
    }
    await put(path.join(root, names[0], 'sky.ini'), '\ufeff[sky]\r\nFog=1\r\n')
    await put(path.join(root, names[0], 'SkyControls.dll'), 'Inert text fixture')
    await put(path.join(root, names[0], 'Colors.dll'), 'Inert text fixture')
    await put(path.join(root, 'GridTools.dll'), 'Inert text fixture')
    await click('.workspace-refresh')
    await locate('.mod-entry').first().waitFor()
    await settled()
  }
  assert.equal(await workspace.getAttribute('data-source'), 'local')
  assert.equal(await locate('.desk-link[data-page=welcome]').count(), 0)
  assert.equal(await main.getAttribute('data-state'), 'path')
  await shot('empty')
  await click('.workspace-setup')
  await locate('.game-setup').waitFor()
  await shot('setup')
  await page.keyboard.press('Escape')
  await locate('.game-setup').waitFor({ state: 'hidden' })
  if (process.argv.includes('--fixture-game')) await pinFixture()
  await populate()
  await shot('tree')

  const wait = (fn, arg) => page.waitForFunction(fn, arg, { polling: 45, timeout: 11000 })
  const dismiss = async (selector) => {
    await page.keyboard.press('Escape')
    await locate(selector).waitFor({ state: 'hidden' })
  }
  const refresh = async () => {
    await click('.workspace-refresh')
    await settled()
    await locate('.workspace-refresh:enabled').waitFor()
  }
  const inventory = () => invoke(game, 'game:manager', 'inventory')
  const row = (name) => locate('.mod-entry').filter({ has: page.getByText(name, { exact: true }) })
  const note = locate('.inspector-body textarea')
  const search = locate('.inventory-split .search-control input')
  const list = locate('.inventory-list')
  const toggle = (name) => row(name).getByRole('switch')
  const source = (i) => locate('.workspace-sources .ui-tabs button').nth(i).click()
  const files = locate('.ui-modal .library-row')
  const confirm = locate('.ui-modal[data-layer="confirm"]')
  const modal = locate('.ui-modal')
  const attempt = async (func, message) => {
    for (let i = 0; i < 70; i++) {
      if (await func()) return
      await new Promise((resolve) => setTimeout(resolve, 90))
    }
    assert.fail(message)
  }
  const data = async () => [...(await inventory()).packages, ...(await inventory()).natives]
  assert.equal(await locate('.mod-directory .mod-entry').count(), 3)
  assert.equal(await locate('.mod-entry').count(), 19)
  const group = locate('.mod-directory .mod-group')
  const originalRevision = (await inventory()).revision
  const menu = locate('.item-menu')
  const alias = async (from, to, keyboard) => {
    const button = row(from).locator('.entry-main')
    if (keyboard) await button.press('Shift+F10')
    else await button.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '显示别名', exact: true }).waitFor()
    if (!keyboard) await shot('row-actions')
    await menu.getByRole('menuitem', { name: '显示别名', exact: true }).click()
    await confirm.locator('input').fill(to)
    await confirm.locator('.primary').click()
    await confirm.waitFor({ state: 'hidden' })
    await menu.waitFor({ state: 'hidden' })
  }
  await alias(names[3], '冬日套装', false)
  await search.fill('冬日')
  assert.equal(await locate('.mod-entry').count(), 1)
  await search.fill('')
  await refresh()
  await row('冬日套装').waitFor()
  await alias('冬日套装', '', true)
  await row(names[3]).waitFor()
  assert.equal((await inventory()).revision, originalRevision, 'Display aliases changed the launch profile')
  const treeGrip = row(names[3]).locator('.entry-grip')
  assert.equal(await treeGrip.isEnabled(), true)
  const positionOf = async (name) => (await inventory()).packages.findIndex((p) => p.id === name)
  const previous = await positionOf(names[3])
  await treeGrip.press('ArrowUp')
  await attempt(async () => (await positionOf(names[3])) === previous - 1, 'Tree keyboard reorder did not persist')
  await treeGrip.press('ArrowDown')
  await attempt(async () => (await positionOf(names[3])) === previous, 'Tree order was not restored')
  console.log('Checked row menu, keyboard menu, UI-only alias search, reset and tree ordering')
  await group.locator('[aria-expanded]').click()
  assert.equal(await locate('.mod-directory .mod-entry').count(), 0)
  await group.locator('[aria-expanded]').click()
  await group.locator('button').last().click()
  await wait(() => document.querySelectorAll('.mod-entry[data-active=true]').length === 3)
  await toggle('Colors.dll').click()
  await toggle('Better Camera').click()
  await attempt(
    async () => (await data()).filter((row) => row.enabled).length === 3,
    'Group and individual choices must persist',
  )
  assert.deepEqual(
    (await inventory()).natives.map((n) => n.enabled),
    [false, true, false],
  )
  await row('Better Camera').locator('.entry-warning').waitFor()
  await shot('tree-enabled')
  await group.locator('button').last().click()
  await attempt(async () => (await data()).filter((item) => item.enabled).length === 1, 'Group did not turn off')
  await refresh()
  await group.locator('button').last().click()
  await attempt(async () => (await data()).filter((item) => item.enabled).length === 3, 'Selection was lost')
  assert.deepEqual((await inventory()).natives.map((item) => item.enabled), [false, true, false])
  await row(names[0]).locator('.entry-warning').click()
  const conflict = locate('.mod-conflict').filter({ hasText: 'dusk.dcx' })
  const priority = conflict.getByRole('button', { name: /^设为优先/ })
  const prefer = async () => {
    const chosen = await conflict.locator('.conflict-action span[title]').innerText()
    const prior = (await inventory()).revision
    await priority.click()
    await confirm.getByRole('button', { name: '取消' }).click()
    assert.equal((await inventory()).revision, prior)
    await priority.click()
    await confirm.getByRole('button', { name: '设为优先' }).click()
    await conflict.locator('p').filter({ hasText: chosen }).waitFor()
    assert.notEqual((await inventory()).revision, prior)
  }
  await prefer()
  await shot('priority')
  await prefer()
  console.log('Restored the exact directory selection and verified conflict winners in both directions')
  await page.keyboard.press('Control+f')
  assert.ok(await search.evaluate((el) => el === document.activeElement))
  await search.fill('.dll')
  assert.equal(await locate('.mod-entry').count(), 3)
  assert.ok(await group.locator('button').last().isDisabled())
  await page.keyboard.press('Escape')
  assert.equal(await search.inputValue(), '')
  assert.equal(await locate('.mod-entry').count(), 19)
  await row(names[0]).locator('.entry-main').click()
  const config = path.join(root, names[0], 'sky.ini')
  await row(names[0]).locator('.entry-main').click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '编辑配置', exact: true }).click()
  const editor = locate('.file-editor')
  await editor.waitFor()
  assert.equal(await files.count(), 0, 'A single config should open directly')
  const original = await fs.readFile(config, 'utf8')
  const initialText = '[sky]\nFog=1\n'
  assert.equal(await editor.inputValue(), initialText)
  await editor.fill('[sky]\nFog=0\n')
  await editor.fill(initialText)
  assert(await modal.locator('.ui-modal-actions .primary').isDisabled(), 'Undoing a CRLF edit must clear the dirty state')
  await editor.fill('[sky]\nFog=0\n')
  await page.keyboard.press('Escape')
  await confirm.getByRole('button', { name: '取消' }).click()
  await confirm.waitFor({ state: 'hidden' })
  assert.equal(await editor.inputValue(), '[sky]\nFog=0\n')
  assert.equal(await fs.readFile(config, 'utf8'), original)
  await modal.locator('.ui-modal-actions .primary').click()
  await attempt(async () => (await fs.readFile(config, 'utf8')).includes('Fog=0'), 'Config not written')
  assert.equal(await fs.readFile(config, 'utf8'), '\ufeff[sky]\r\nFog=0\r\n')
  assert.equal(await fs.readFile(config + '.nmodm.bak', 'utf8'), original)
  await locate('.ui-toast.success').filter({ hasText: '已保存' }).first().waitFor()
  assert(await modal.locator('.ui-modal-actions .primary').isDisabled(), 'Saving must clear the dirty state')
  await shot('config-editor')
  await dismiss('.file-editor')
  await files.filter({ hasText: 'sky.ini' }).getByRole('button', { name: '编辑', exact: true }).waitFor()
  await dismiss('.ui-modal')
  await settled()
  console.log('Directory enable, child exclusion, partial filtering, dirty config escape and save verified')
  const link = locate('.root-tools').getByRole('button', { name: '关联 Nexus', exact: true })
  await link.click()
  await modal.locator('input').first().fill('1234')
  await modal.locator('input').last().fill('9.2')
  await modal.locator('.ui-modal-actions .primary').click()
  await modal.waitFor({ state: 'hidden' })
  await locate('.source-detail').waitFor()
  assert.match(await locate('.source-detail').innerText(), /1234.*9\.2/)
  await link.click()
  await modal.getByRole('button', { name: '解除关联' }).click()
  await modal.waitFor({ state: 'hidden' })
  await locate('.source-detail').waitFor({ state: 'hidden' })
  await row('Weather Overhaul').locator('.entry-main').click()
  await locate('.dock-engine:enabled').waitFor()
  await note.fill('Keep my menu open')
  await click('.dock-engine')
  const picker = page.getByRole('listbox')
  await picker.waitFor()
  await locate('.save-state[data-pending=false]').waitFor()
  await locate('.dock-engine:enabled').waitFor()
  assert.equal((await inventory()).packages.find((p) => p.id === 'Weather Overhaul').comment, 'Keep my menu open')
  assert.equal(await picker.getByRole('option').count(), 4, 'Autosaving closed the engine menu')
  await dismiss('[role="listbox"]')
  await note.fill('Profile handoff')
  await chooseView(page, 'profiles')
  await locate('.profile-title').waitFor()
  assert.equal((await inventory()).packages.find((p) => p.id === 'Weather Overhaul').comment, 'Profile handoff')
  const returnHere = async () => {
    assert.equal(await locate('.tool-return').count(), 0, 'Primary top-bar pages should not show a redundant return strip')
    await chooseView(page, 'mods')
    await locate('.tool-layer').waitFor({ state: 'hidden' })
    await settled()
    await locate('.workspace-refresh:enabled').waitFor()
  }
  await returnHere()
  assert.equal(await note.inputValue(), 'Profile handoff')
  await search.fill('e')
  await row('Weather Overhaul').locator('.entry-main').click()
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  const scrollTop = () => list.evaluate((el) => el.scrollTop)
  const offset = await scrollTop()
  assert.ok(offset > 0)
  async function position() {
    assert.equal(await search.inputValue(), 'e')
    assert.equal(await note.inputValue(), 'Profile handoff')
    assert.equal(await locate('.mod-entry[data-current=true] .entry-main').innerText(), 'Weather Overhaul')
    await attempt(
      async () => Math.abs((await scrollTop()) - offset) < 3,
      'List failed to retain scroll position, expected ' + offset + ' got ' + (await scrollTop()),
    )
  }
  await click('.source-queue')
  await locate('.library-page[data-resource=downloads]').waitFor()
  await page.waitForFunction(() => document.querySelector('.mod-workspace').inert &&
    document.activeElement?.closest('.tool-layer'))
  const tray = locate('.tool-layer[data-drawer=true]')
  await tray.locator('.tool-back').waitFor()
  await page.waitForFunction(() => {
    const root = document.querySelector('.tool-layer[data-drawer=true]')
    if (!root || root.getAnimations({ subtree: true }).some((a) => a.animationName === 'slide-downloads')) return false
    const top = root.querySelector('.tool-return').getBoundingClientRect()
    const body = root.querySelector('.app-page').getBoundingClientRect()
    return Math.abs(top.x - body.x) < 1 && Math.abs(body.right - root.getBoundingClientRect().right) < 1
  })
  await shot('download-drawer')
  await dismiss('.tool-layer')
  await settled()
  await page.waitForFunction(() => document.activeElement?.matches('.source-queue') &&
    !document.querySelector('.mod-workspace').inert)
  await position()
  await click('.dock-check')
  await locate('.diag').waitFor()
  await dismiss('.tool-layer')
  await settled()
  await position()
  await source(1)
  const nexus = locate('.resource-browser[data-browser="nexus"]')
  await nexus.waitFor()
  await nexus.evaluate((el) => (el.dataset.checkpoint = 'nexus'))
  const signIn = nexus.getByRole('button', {name:'连接 Nexus Mods',exact:true})
  await signIn.waitFor()
  assert.equal(await nexus.getByRole('button',{name:'浏览 Nexus Mods',exact:true}).count(),1)
  const browse = nexus.locator('.nx-browser-form input')
  await shot('nexus')
  await browse.fill('742')
  assert.equal(await nexus.getByRole('button',{name:'打开文件页',exact:true}).count(),1)
  // A wrong-game URL must be rejected by the host before any website opens.
  await browse.fill('https://www.nexusmods.com/sekiro/mods/742')
  await browse.press('Enter')
  await locate('.ui-toast').filter({hasText:'Nexus 地址与当前游戏不匹配'}).waitFor()
  await browse.fill('')
  await signIn.click()
  const login = locate('#nexus-login')
  const apiKey = login.locator('input[type=password]')
  await apiKey.waitFor()
  assert.equal(await login.getByRole('button',{name:'浏览器授权'}).count(),0)
  const submit = locate('button[form=nexus-login]')
  assert.equal(await submit.isDisabled(), true)
  await apiKey.fill('inert-no-network')
  assert.equal(await submit.isEnabled(), true)
  await page.keyboard.press('Escape')
  await login.waitFor({state:'hidden'})
  await signIn.click()
  await apiKey.waitFor()
  assert.equal(await apiKey.inputValue(),'')
  assert.equal(await submit.isDisabled(),true)
  await page.keyboard.press('Escape')
  await login.waitFor({state:'hidden'})
  assert.equal((await invoke(game,'game:library','nexus-session')).user,null)
  console.log('Nexus disconnected actions, registration gate and unsent key cancellation passed')
  assert.equal(await workspace.getAttribute('data-droppable'), 'false')
  // No file access when a drop arrives on a remote browsing surface.
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('nmodm-drop', { detail: ['inert-one.dll', 'inert-two.dll'] })),
  )
  await page.getByText('请先关闭弹窗，回到本地 Mod 列表或方案管理后再拖入。', { exact: true }).waitFor()
  assert.equal(await modal.count(), 0)
  assert.equal(await workspace.getAttribute('data-source'), 'nexus')
  await source(2)
  const community = locate('.resource-browser[data-browser="community"]')
  await community.getByRole('button', { name: 'me3-profiles', exact: true }).waitFor()
  await community.evaluate((el) => (el.dataset.checkpoint = 'community'))
  assert.ok(await nexus.isHidden())
  await shot('community')
  await source(0)
  await position()
  await source(1)
  await nexus.waitFor()
  assert.equal(await nexus.getAttribute('data-checkpoint'), 'nexus')
  await source(2)
  await community.waitFor()
  assert.equal(await community.getAttribute('data-checkpoint'), 'community')
  await source(0)
  await page.keyboard.press('Control+f')
  assert.ok(await search.evaluate((el) => el === document.activeElement))
  await position()
  await switchGame(page, 'elden-ring')
  await locate('.mods-page[data-game="elden-ring"]').waitFor()
  assert.equal(await search.inputValue(), '')
  assert.equal(await locate('.mod-entry').count(), 0)
  await search.fill('Second game only')
  await switchGame(page, game)
  await locate('.mods-page[data-game="nightreign"]').waitFor()
  await settled()
  await position()
  // The second round-trip deliberately has no intervening scroll input.
  await switchGame(page, 'elden-ring')
  await locate('.mods-page[data-game="elden-ring"]').waitFor()
  await switchGame(page, game)
  await locate('.mods-page[data-game="nightreign"]').waitFor()
  await settled()
  await position()
  await search.fill('')
  console.log('Workspace source links, auto-flush, local search, selection and exact scroll restoration verified')
  await refresh()
  await shot('return-workspace')

  const profile = locate('.desk-profile-picker')
  const preset = locate('.preset-preview')
  const openPreset = async (id) => {
    await profile.click()
    await locate('.profile-popup [data-plan-preset="' + id + '"]').click()
    await preset.locator('.preview-mods').waitFor()
  }
  const before = await inventory()
  const nr = await api('savePreset', {
    name: 'Sky Snapshot',
    description: 'Preview fixture',
    packages: before.packages,
    natives: before.natives,
  })
  assert.equal(nr.success, true, JSON.stringify(nr))
  await openPreset(nr.id)
  assert.equal(
    await preset.getByRole('button', { name: '应用到当前方案' }).count(),
    0,
    'Legacy preset must stay temporary',
  )
  await preset.getByRole('button', { name: '单次启动' }).waitFor()
  assert.match(await preset.locator('.preview-mods').innerText(), /Ashen Skies/)
  await shot('preview')
  // A native single-use preset must ALWAYS request approval before any
  // process command. Use a non-executable placeholder only and cancel review.
  await pinFixture()
  const trial = await invoke(game, 'game:diagnostics', 'default', 'preflight')
  assert.equal(trial.ok, true, JSON.stringify(trial.issues))
  await preset.getByRole('button', { name: '单次启动' }).click()
  await confirm.getByText(/使用预设副本/).waitFor()
  await shot('review-single-use')
  await confirm.getByRole('button', { name: '取消' }).click()
  await confirm.waitFor({ state: 'hidden' })
  await preset.waitFor()
  assert.equal((await inventory()).revision, before.revision)
  // Keep the inert installation pinned when another copy of this title is running.
  if (!process.argv.includes('--fixture-game')) {
    assert.equal((await api('saveGameInstallation', game, null)).success, true)
  }
  await preset.getByRole('button', { name: '编辑预设' }).click()
  await locate('#preset-name').waitFor()
  assert.equal(await locate('#preset-name').inputValue(), 'Sky Snapshot')
  await returnHere()
  assert.equal((await inventory()).revision, before.revision)

  const plan = await invoke(game, 'game:profiles-create', 'Photo mode')
  await refresh()
  await search.fill('Weather')
  await note.fill('Remember before activation')
  const choosePlan = async (id, label) => {
    await profile.click()
    await locate('.profile-popup [data-plan="' + id + '"]').click()
    await attempt(
      async () => (await profile.innerText()).includes(label) && (await profile.isEnabled()),
      'Plan switch failed',
    )
    assert.equal(await search.inputValue(), '')
    assert.equal((await inventory()).catalog.activeId, id)
  }
  await choosePlan(plan.id, 'Photo mode')
  await choosePlan('default', '默认配置')
  assert.equal(
    (await inventory()).packages.find((p) => p.id === 'Weather Overhaul').comment,
    'Remember before activation',
  )
  await row('Weather Overhaul').locator('.entry-main').click()
  assert.equal(await note.inputValue(), 'Remember before activation')
  console.log('Nightreign single-use preview, edit handoff, profile switch and implicit save verified')

  const er = 'elden-ring'
  await switchGame(page, er)
  await locate('.mods-page[data-game="elden-ring"]').waitFor()
  assert.equal(await search.inputValue(), 'Second game only')
  await search.fill('')
  const erInventory = () => invoke(er, 'game:manager', 'inventory')
  const erRoot = (await erInventory()).modsPath
  const relative = path.relative(home, erRoot)
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), erRoot)
  const erMod = 'Lantern'
  await put(path.join(erRoot, erMod, 'parts', 'lantern.dcx'), 'Plain text')
  await refresh()
  await row(erMod).waitFor()
  // The original view opened before Mods existed. An explicit first scan
  // must arm the recursive watcher, even if the workspace never unmounts.
  const nested = path.join(erRoot, erMod, 'Weather', 'regulation.bin')
  await put(nested, 'Nested discovery')
  await row(erMod + '/Weather').waitFor()
  await fs.unlink(nested)
  await fs.rmdir(path.dirname(nested))
  await row(erMod + '/Weather').waitFor({ state: 'hidden' })
  await settled()
  console.log('First installation reconnected the watcher and detected nested additions and removals')
  const state = await erInventory()
  assert.equal(state.packages.length, 1)
  assert.equal(state.packages[0].enabled, false)
  const id = (
    await invoke(er, 'game:presets-write', {
      name: 'Lighting test',
      description: 'Temporary',
      state: {
        packages: [{ ...state.packages[0], enabled: true }],
        natives: [],
      },
    })
  ).id
  assert.ok(id)
  await openPreset(id)
  assert.match(await preset.locator('.preview-mods').innerText(), /Lantern/)
  const apply = preset.getByRole('button', { name: '应用到当前方案' })
  await apply.click()
  await confirm.waitFor()
  await dismiss('.ui-modal[data-layer="confirm"]')
  assert.equal((await erInventory()).revision, state.revision, 'Cancel mutated the active profile')
  await apply.click()
  await confirm.waitFor()
  const other = await invoke(er, 'game:profiles-create', 'Another target')
  await invoke(er, 'game:profiles-activate', other.id)
  const changedPlan = await erInventory()
  assert.equal(changedPlan.catalog.activeId, other.id)
  await confirm.locator('.primary').click()
  await locate('.ui-toast.danger').filter({ hasText: '当前方案已切换' }).waitFor()
  assert.equal((await erInventory()).revision, changedPlan.revision, 'Applied a preset to the wrong profile')
  assert.equal(
    (await erInventory()).packages.some((item) => item.enabled),
    false,
  )
  if (await preset.isVisible()) await dismiss('.preset-preview')
  await invoke(er, 'game:profiles-activate', state.catalog.activeId)
  await refresh()
  await openPreset(id)
  await apply.click()
  await confirm.locator('.primary').click()
  await preset.waitFor({ state: 'hidden' })
  await attempt(
    async () => (await toggle(erMod).getAttribute('aria-checked')) === 'true',
    'Applied preset not reflected',
  )
  assert.equal((await erInventory()).packages[0].enabled, true)
  await refresh()
  assert.equal(await toggle(erMod).getAttribute('aria-checked'), 'true')
  console.log('Elden Ring preset preview, cancel, stale target rejection and apply survived an inventory refresh')

  const fork = locate('.profile-fork')
  const originalProfileId = (await erInventory()).catalog.activeId
  const originalBytes = await fs.readFile((await erInventory()).profilePath)
  const forkAction = locate('.launch-alerts').getByRole('button', { name: '创建独立方案', exact: true })
  await forkAction.click()
  assert.equal(await fork.getByRole('switch', { name: '使用独立存档名' }).getAttribute('aria-checked'), 'true')
  await locate('.ui-toast.danger').first().waitFor({ state: 'hidden' })
  await shot('independent-profile')
  await dismiss('.profile-fork')
  assert.equal((await erInventory()).catalog.activeId, originalProfileId)
  const createAndReturn = async (kind, name) => {
    if (kind === 'save') await forkAction.click()
    else {
      await profile.click()
      await locate('.profile-popup .plan-' + kind).click()
    }
    await fork.locator('input').fill(name)
    await fork.locator('.primary').click()
    await fork.waitFor({ state: 'hidden' })
    await attempt(async () => (await profile.innerText()).includes(name) && await profile.isEnabled(), 'New profile not activated')
    const result = await erInventory()
    const newId = result.catalog.activeId
    assert.notEqual(newId, originalProfileId)
    assert.equal(result.packages[0].enabled, kind !== 'new')
    const copy = await invoke(er, 'game:manager', 'profile', newId)
    if (kind === 'save') assert.match(copy.options.savefile, /^Nmodm-[a-f0-9-]+\.sl2$/)
    else assert(!copy.options.savefile)
    assert.equal(copy.options.mem_patch, false)
    assert.deepEqual(await fs.readFile(state.profilePath), originalBytes)
    await profile.click()
    await locate('.profile-popup [data-plan="' + originalProfileId + '"]').click()
    await attempt(async () => (await erInventory()).catalog.activeId === originalProfileId && await profile.isEnabled(), 'Could not return to default')
    await invoke(er, 'game:profiles-delete', newId)
    await refresh()
  }
  await createAndReturn('save', 'Isolated')
  await createAndReturn('new', 'Blank')
  await createAndReturn('copy', 'Same mods')
  await row(erMod).locator('.entry-main').click()
  console.log('Verified independent save name, blank plan, current profile copy and exact preservation of the original')

  const action = locate('.installation-actions')
  const task = locate('.ui-modal[data-layer="task"]')
  const renamed = 'Bright Lantern'
  const rename = async () => {
    await action.getByRole('button', { name: '更新替换', exact: true }).click()
    await page.getByRole('menuitem', { name: '重命名', exact: true }).click()
    const field = confirm.locator('input')
    assert.equal(await field.inputValue(), erMod)
    await field.fill(renamed)
    await confirm.locator('.primary').click()
    await task.getByText('重命名并更新引用？', { exact: true }).waitFor()
    assert.match(await task.innerText(), /Lantern.*Bright Lantern/)
  }
  await rename()
  await task.getByRole('button', { name: '取消' }).click()
  await task.waitFor({ state: 'hidden' })
  assert.equal((await erInventory()).packages[0].source, erMod)
  await rename()
  await task.getByRole('button', { name: '确认' }).click()
  await task.waitFor({ state: 'hidden' })
  await attempt(async () => (await search.inputValue()) === renamed, 'Rename did not select the target')
  const afterRename = await erInventory()
  assert.equal(afterRename.packages.find((m) => m.enabled)?.source, renamed)
  assert.equal(await fs.readFile(path.join(erRoot, renamed, 'parts', 'lantern.dcx'), 'utf8'), 'Plain text')
  await search.fill('')
  await refresh()
  await action.waitFor()
  await shot('rename')
  console.log('Directory rename cancellation, reference updates and source file integrity verified')

  // Force a genuine revision mismatch and a failed re-read. Only the test
  // profile under the private portable root can be touched.
  const fixture = afterRename.profilePath
  const name = path.relative(home, fixture)
  assert.ok(name && !name.startsWith('..') && !path.isAbsolute(name), fixture)
  const originalProfile = await fs.readFile(fixture)
  try {
    await note.fill('Rejected draft')
    await fs.writeFile(fixture, '[invalid-profile')
    await locate('.save-state[data-pending=true]').waitFor()
    await locate('.mods-page .ui-notice.danger').first().waitFor()
    const leave = async () => {
      await locate('.desk-link[data-page=profiles]').click()
      await confirm.getByText('要放弃未保存的更改吗？', { exact: true }).waitFor()
    }
    await leave()
    await confirm.getByRole('button', { name: '取消' }).click()
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(await note.inputValue(), 'Rejected draft')
    await leave()
    await confirm.getByRole('button', { name: '放弃更改', exact: true }).click()
    await locate('.tool-layer .app-page[data-view="profiles"]').waitFor()
    assert.equal(await fs.readFile(fixture, 'utf8'), '[invalid-profile')
  } finally {
    await fs.writeFile(fixture, originalProfile)
  }
  await returnHere()
  assert.notEqual(await note.inputValue(), 'Rejected draft')
  assert.deepEqual(await fs.readFile(fixture), originalProfile)
  // Refresh must use the exact same discard semantics, including the
  // case where both the IPC save and the follow-up read fail.
  try {
    await note.fill('Discard on refresh')
    await fs.writeFile(fixture, '[invalid-profile')
    await locate('.mods-page .ui-notice.danger').first().waitFor()
    await click('.workspace-refresh')
    await confirm.getByRole('button', { name: '取消' }).click()
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(await note.inputValue(), 'Discard on refresh')
    await click('.workspace-refresh')
    await confirm.getByRole('button', { name: '放弃更改', exact: true }).click()
    await confirm.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '重试', exact: true }).waitFor()
    assert.equal(await locate('.mods-page').count(), 0)
    assert.equal(await fs.readFile(fixture, 'utf8'), '[invalid-profile')
  } finally {
    await fs.writeFile(fixture, originalProfile)
  }
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await row(renamed).locator('.entry-main').click()
  assert.notEqual(await note.inputValue(), 'Discard on refresh')
  assert.deepEqual(await fs.readFile(fixture), originalProfile)
  console.log('Cancellation and discard after failed save and read verified on both navigation and refresh')

  const openReset = async () => {
    await click('.workspace-more')
    await page.getByRole('menuitem', { name: '清空启用状态与规则' }).click()
    await confirm.waitFor()
  }
  await note.fill('Persist before reset')
  await openReset()
  assert.equal((await erInventory()).packages[0].comment, 'Persist before reset')
  await confirm.getByRole('button', { name: '取消' }).click()
  await confirm.waitFor({ state: 'hidden' })
  assert.equal((await erInventory()).packages[0].enabled, true)
  await openReset()
  await put(path.join(erRoot, 'Late discovery', 'parts', 'new.dcx'), 'Scanned while confirming')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await row('Late discovery').waitFor()
  await confirm.getByRole('button', { name: '清除', exact: true }).click()
  await confirm.waitFor({ state: 'hidden' })
  await locate('.save-state[data-pending=false]').waitFor()
  assert.equal(await locate('.mod-entry').count(), 2)
  const reset = await erInventory()
  assert.equal(reset.packages.length, 2)
  assert.ok(reset.packages.every((item) => !item.enabled))
  assert.equal(reset.packages.find((item) => item.source === renamed).comment, 'Persist before reset')
  console.log('Reset preserved a new scan received during confirmation and the last edit made before it')

  // Use a synthetic cache subfolder to exercise a catalog entry without
  // loadable rows. Verify both host lists before testing the UI, including
  // the negative case of a standalone INI. No loader is run.
  await put(path.join(erRoot, 'Loose configs', 'readme.ini'), '[ignored]')
  const accessory = 'Optional models'
  await put(path.join(erRoot, accessory, '__pycache__', 'model.dcx'), 'Dormant asset')
  const accessoryFile = path.join(erRoot, accessory, 'fallback.ini')
  const contents = '[fixture]\nVisible=1\n'
  await put(accessoryFile, contents)
  const catalog = (await invoke(er, 'game:library', 'list')).installed.map((item) => item.name)
  assert.ok(catalog.includes(accessory), JSON.stringify(catalog))
  assert.ok(!catalog.includes('Loose configs'))
  assert.equal((await erInventory()).packages.length, 2)
  await refresh()
  const otherFolder = locate('.unlisted-folders details').filter({ hasText: accessory })
  await otherFolder.locator('summary').click()
  assert.equal(await locate('.unlisted-folders').getByText('Loose configs').count(), 0)
  assert.equal(await locate('.mod-entry').count(), 2)
  await otherFolder.getByRole('button', { name: '文件与配置' }).click()
  await editor.waitFor()
  assert.equal(await editor.inputValue(), contents)
  await dismiss('.file-editor')
  await files.filter({ hasText: 'fallback.ini' }).getByRole('button', { name: '编辑', exact: true }).waitFor()
  await dismiss('.ui-modal')
  await otherFolder.getByRole('button', { name: '切换版本' }).click()
  const scoped = locate('.mod-version-dialog .vault-panel')
  await scoped.waitFor()
  await attempt(async () => (await scoped.innerText()).includes(accessory), 'History opened the wrong directory')
  assert.doesNotMatch(await scoped.innerText(), /Bright Lantern/)
  await dismiss('.mod-version-dialog')
  await search.fill(accessory)
  assert.equal(await locate('.mod-entry').count(), 0)
  await otherFolder.locator('summary').waitFor()
  await search.fill('')
  assert.equal(await fs.readFile(accessoryFile, 'utf8'), contents)
  console.log('Inactive directory tools, ignored loose INI files, search and scoped version history verified')

  // Check hidden siblings too. A deliberate override must be confirmed
  // against the rows the user actually reviewed, even with a live watcher.
  const easy = 'Trials/Easy'
  const hard = 'Trials/Hard'
  await put(path.join(erRoot, easy, 'regulation.bin'), 'Easy')
  await put(path.join(erRoot, hard, 'Regulation.bin'), 'Hard')
  await refresh()
  await toggle(easy).click()
  const enabledSources = async () => (await erInventory()).packages.filter((p) => p.enabled).map((p) => p.source)
  await attempt(async () => (await enabledSources()).includes(easy), 'First rule not saved')
  await search.fill('Hard')
  assert.equal(await row(easy).count(), 0)
  const askRule = async () => {
    await toggle(hard).click()
    await confirm.getByText('同时启用多个规则版本？', { exact: true }).waitFor()
    assert.ok((await confirm.innerText()).includes(hard))
  }
  const acceptRule = () => confirm.getByRole('button', { name: '仍要同时启用' }).click()
  await askRule()
  await shot('confirm-alternatives')
  await dismiss('.ui-modal[data-layer="confirm"]')
  assert.deepEqual(await enabledSources(), [easy])
  await askRule()
  await put(path.join(erRoot, 'Another Hard', 'parts', 'extra.dcx'), 'New discovery')
  await row('Another Hard').waitFor()
  await acceptRule()
  await locate('.ui-toast.warn').filter({ hasText: '列表已刷新' }).waitFor()
  assert.deepEqual(await enabledSources(), [easy])
  await askRule()
  await acceptRule()
  await attempt(async () => (await enabledSources()).includes(hard), 'Confirmed override not saved')
  assert.deepEqual((await enabledSources()).sort(), [easy, hard])
  await toggle(hard).click()
  await attempt(async () => !(await enabledSources()).includes(hard), 'Could not disable second rule')
  await search.fill('')
  await refresh()
  assert.deepEqual(await enabledSources(), [easy])
  console.log('Filtered rule conflict, cancellation, stale confirmation, manual override and disable verified')
}
