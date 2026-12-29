const assert = require('node:assert/strict')

const menus = {
  tools: ['.desk-tools', '.tools-popup'],
  games: ['.game-picker', '.game-popup'],
  drawer: ['.desk-menu-trigger', '.side-drawer'],
}
async function openMenu(page, kind) {
  const [trigger, content] = menus[kind]
  await page.locator(trigger).click()
  // Radix mounts the portal before it receives focus and starts handling Escape.
  const popup = page.locator(content + '[data-state="open"]:focus-within')
  await popup.waitFor()
  return popup
}
async function closeMenu(page, kind) {
  await page.keyboard.press('Escape')
  await page.locator(menus[kind][1]).waitFor({ state: 'hidden' })
}
async function switchGame(page, id) {
  const menu = await openMenu(page, 'games')
  await menu.locator('.game-choice[data-game-id="' + id + '"]').click()
  await menu.waitFor({ state: 'hidden' })
}

async function secondary(page) {
  if (await page.locator('.desk-menu-trigger').isVisible()) return 'drawer'
  if (await page.locator('.desk-tools').isVisible()) return 'tools'
  return null
}

// Collect each portal separately, without relying on the order in which it is mounted.
async function allDestinations(page) {
  const links = (root) => root.locator('.desk-link:visible').evaluateAll((els) => els.map((el) => el.dataset.page))
  const names = await links(page.locator('.desk-frame'))
  for (const menu of [await secondary(page), 'games']) {
    if (!menu) continue
    names.push(...(await links(await openMenu(page, menu))))
    await closeMenu(page, menu)
  }
  assert.equal(new Set(names).size, names.length, 'Each view needs exactly one navigation item')
  return names
}
// Exercise the actual parent and the same secondary tab used in the app.
async function chooseView(page, id) {
  if (['library', 'vault', 'downloads', 'diagnostics'].includes(id) &&
    await page.evaluate(() => '__TAURI_INTERNALS__' in window)) {
    const key = id === 'library' ? 'vault' : id
    const root = page.locator('.tool-layer')
    const target = key === 'diagnostics' ? '.diag' :
      key === 'vault' ? '.library-page[data-resource=backups] .vault-panel' : '.library-page[data-resource=downloads]'
    await page.keyboard.press('Control+k')
    const result = page.locator('.jump-dialog [data-result="' + key + '"]')
    await result.click()
    await page.locator('.jump-dialog').waitFor({ state: 'hidden' })
    await root.locator(target).waitFor()
    return async () => {
      assert.equal(await root.getAttribute('data-drawer'), String(key === 'downloads'))
      assert.equal(await root.locator('.tool-back').isVisible(), true)
      assert.equal(await root.locator(target).isVisible(), true)
    }
  }
  if (id === 'quicklaunch') {
    const verify = await chooseView(page, 'profiles')
    await page.locator('.profiles-page .ui-heading .ui-tabs button').nth(1).click()
    await page.locator('.presets-page .ui-heading .ui-tabs button[aria-pressed=true]').waitFor()
    return verify
  }
  if (id === 'me3' || id === 'vault') {
    const tools = id === 'me3'
    const verify = await chooseView(page, tools ? 'settings' : 'library')
    const section = tools ? '.settings-page > .ui-tabs' : '.library-tabs'
    const name = tools ? /^(引擎与组件|Engines & components)$/ : /^(版本与备份|Versions & backups)/
    await page.locator(section).getByRole('button', { name }).click()
    await page.locator(tools ? '.kit-location' : '.vault-panel').waitFor()
    return verify
  }
  const target = page.locator('.desk-link[data-page="' + id + '"]')
  const menu = (await target.isVisible()) ? null : id === 'games' ? 'games' : await secondary(page)
  if (menu) await openMenu(page, menu)
  await target.click()
  if (menu) await page.locator(menus[menu][1]).waitFor({ state: 'hidden' })
  return async () => {
    if (menu === 'tools') assert.equal(await page.locator('.desk-tools').getAttribute('data-parent'), 'true')
    if (menu === 'games') assert.equal(await page.locator('.game-picker').getAttribute('data-managing'), 'true')
    if (menu) await openMenu(page, menu)
    assert.equal(await target.getAttribute('aria-current'), 'page')
    if (menu) await closeMenu(page, menu)
  }
}
module.exports = { allDestinations, chooseView, openMenu, closeMenu, switchGame }
