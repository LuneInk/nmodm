/** Interactive Windows check. Never part of the unattended smoke run.
 * Cancel the first OS picker. In the second, select the printed fixture only.
 * The host opens real rfd dialogs, with no changes to the IPC bridge. */
const { chooseView } = require('./smoke-workspace.cjs')
const path = require('node:path')
const fs = require('node:fs/promises')
const assert = require('node:assert/strict')

module.exports = async function picker({ page, home, capture, settled }) {
  const source = path.join(home, '选择图片 测试.png')
  const banner = path.join(home, 'Covers', 'custom', 'nightreign.jpg')
  const bytes = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 930
      c.height = 300
      const ctx = c.getContext('2d')
      ctx.fillStyle = '#275177'
      ctx.fillRect(0, 0, c.width, c.height)
      ctx.fillStyle = '#66ced3'
      ctx.fillRect(450, 0, 40, c.height)
      return c.toDataURL('image/png').split(',')[1]
    }),
    'base64',
  )
  await fs.writeFile(source, bytes, { flag: 'wx' })
  const art = page.locator('.settings-page .cover-preview[data-source="offline"] .game-landscape')
  const custom = page.locator('.settings-page .cover-preview[data-source="custom"] img[data-loaded]')
  const open = page.locator('.cover-trigger')
  const choose = page.getByRole('button', { name: '选择本地图片', exact: true })
  const wait = { timeout: 180000 }
  const thumbnails = async (window, loaded) => {
    for (const parent of ['.game-picker', '.work-title']) {
      const image = window.locator(parent + ' .cover-thumbnail img[data-loaded]')
      await image.waitFor({ state: loaded ? 'visible' : 'detached' })
      if (loaded) assert.ok(await image.evaluate(el => el.naturalWidth > 0 && el.clientWidth >= 20))
    }
  }
  await chooseView(page, 'settings')
  await art.waitFor()
  await open.click()
  console.log('Step 1/2: Cancel the Windows file dialog without selecting anything.')
  await choose.click()
  await page.waitForFunction(() => document.querySelector('.cover-dialog button:disabled') != null)
  await page.waitForFunction(
    () => {
      const button = [...document.querySelectorAll('.cover-dialog button')].find(
        (el) => el.textContent.trim() === '选择本地图片',
      )
      return button && !button.disabled
    },
    null,
    wait,
  )
  await art.waitFor()
  await assert.rejects(fs.stat(banner), { code: 'ENOENT' })
  console.log('Cancellation preserved the offline cover. Step 2/2: Select this PNG in the new dialog:')
  console.log(source)
  await choose.click()
  await custom.waitFor(wait)
  assert.deepEqual(await custom.evaluate((img) => [img.naturalWidth, img.naturalHeight]), [930, 300])
  const jpeg = await fs.readFile(banner)
  assert.equal(jpeg.readUInt16BE(0), 0xffd8)
  await settled()
  await chooseView(page, 'mods')
  await thumbnails(page, true)
  await page.locator('.dock-engine:enabled').waitFor()
  await settled()
  await capture(page, 'picker-mods')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await chooseView(page, 'settings')
  await custom.waitFor()
  await capture(page, 'picker-reloaded')
  return async ({ page: fresh }) => {
    await thumbnails(fresh, true)
    await chooseView(fresh, 'settings')
    const image = fresh.locator('.settings-page .cover-preview[data-source="custom"] img[data-loaded]')
    await image.waitFor()
    assert.deepEqual(await image.evaluate((img) => [img.naturalWidth, img.naturalHeight]), [930, 300])
    assert.deepEqual(await fs.readFile(banner), jpeg)
    await capture(fresh, 'picker-restarted')
    await fresh.locator('.cover-trigger').click()
    await fresh.getByRole('button', { name: '恢复默认封面', exact: true }).click()
    await fresh.locator('.settings-page .cover-preview[data-source="offline"] .game-landscape').waitFor()
    await assert.rejects(fs.stat(banner), { code: 'ENOENT' })
    await chooseView(fresh, 'mods')
    await thumbnails(fresh, false)
    assert.deepEqual(await fs.readFile(source), bytes)
    console.log('Verified native cancel, real file selection, JPEG copy, process restart, reset and intact PNG.')
  }
}
