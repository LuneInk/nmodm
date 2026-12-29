/** Integration check for local Steam library artwork reuse and custom cover overrides.
 * Uses only synthetic images inside the isolated fixture directory. */
const { chooseView } = require('./smoke-workspace.cjs')
const path = require('node:path')
const fs = require('node:fs/promises')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
module.exports = async function covers({ page, api, invoke, home, capture, settled }) {
  const games = {
    nightreign: '2622380',
    'elden-ring': '1245620',
    sekiro: '814380',
    ds3: '374320',
    armoredcore6: '1888160',
  }
  const sample = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 930
      c.height = 300
      const ctx = c.getContext('2d')
      ctx.fillStyle = '#275177'
      ctx.fillRect(0, 0, c.width, c.height)
      ctx.fillStyle = '#66ced3'
      ctx.fillRect(450, 0, 40, c.height)
      return c.toDataURL('image/jpeg', 0.9).split(',')[1]
    }),
    'base64',
  )
  const open = async (id) => {
    assert.equal((await api('selectGame', id)).success, true)
    await settled()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.mods-page[data-game="' + id + '"]').waitFor()
    await chooseView(page, 'settings')
    await page.waitForFunction(
      (id) => {
        const cover = document.querySelector('.settings-page .cover-visual')
        return cover?.dataset.game === id && cover.dataset.source !== 'loading'
      },
      id,
      { polling: 140, timeout: 25000 },
    )
    await delay(200)
    const info = await page.locator('.cover-visual').evaluate((el) => ({
      source: el.dataset.source,
      width: el.querySelector('img')?.naturalWidth,
      height: el.querySelector('img')?.naturalHeight,
    }))
    console.log(id, info)
    return info
  }
  assert.equal((await open('nightreign')).source, 'offline')
  for (const [id, steamId] of Object.entries(games)) {
    const library = path.join(home, 'fixture-steam', 'appcache', 'librarycache', steamId)
    await fs.mkdir(library, { recursive: true })
    await fs.writeFile(path.join(library, 'library_hero.jpg'), sample)
    const info = await open(id)
    assert.equal(info.source, 'library')
    assert(info.width >= 800 && info.height >= 250)
    await capture(page, 'library-' + id)
    const thumb = await invoke(id, 'game:cover', 'thumbnail', id)
    assert.match(thumb.image, /^data:image\/jpeg;base64,/)
  }
  await fs.mkdir(path.join(home, 'Covers', 'custom'), { recursive: true })
  await fs.writeFile(path.join(home, 'Covers', 'custom', 'nightreign.jpg'), sample)
  assert.equal((await open('nightreign')).source, 'custom')
  await invoke('nightreign', 'game:cover', 'reset')
  assert.equal((await open('nightreign')).source, 'library')
  console.log('All five local Steam library covers, fallback and custom priority passed')
}
