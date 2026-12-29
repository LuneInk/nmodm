/** Opt-in interactive smoke check. Drag in each of the three fixture windows.
 * No app hooks, dispatcher events or native drop permissions are faked. */
const path = require('node:path')
const fs = require('node:fs/promises')
const assert = require('node:assert/strict')
const { promisify } = require('node:util')
const run = promisify(require('node:child_process').execFile)
const { samples } = require('./beta-samples.cjs')

module.exports = async function drop({ page, app, home, invoke, api, capture, settled }) {
  const inputs = samples().map((item) => ({
    ...item,
    archive: path.join(path.dirname(home), item.name + '.zip'),
    live: path.join(home, 'Mods', item.name, item.entry),
  }))
  for (const { archive, zip } of inputs) await fs.writeFile(archive, zip, { flag: 'wx' })
  const inventory = () => invoke('nightreign', 'game:manager', 'inventory')
  const dialog = page.locator('.vault-preview[data-layer=task]')
  await page.evaluate(() => {
    window.dropsSeen = []
    for (const kind of ['nmodm-drag', 'nmodm-drop', 'nmodm-drop-error']) {
      window.addEventListener(kind, (event) => window.dropsSeen.push([kind, event.detail]))
    }
  })
  // Compile the standalone interactive test window beside the source archive.
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  const helper = path.join(path.dirname(home), 'DropSource.exe')
  await run(
    compiler,
    ['/nologo', '/target:winexe', '/out:' + helper, path.join(__dirname, 'fixtures', 'DropSource.cs')],
    {
      windowsHide: true,
      timeout: 30000,
    },
  )
  const drag = async (num, { name, archive, live }) => {
    console.log('Drag the sample ZIP from left to right in the fixture. Step', num, 'of 3.')
    const { stdout } = await run(helper, [String(app.pid), archive, String(num)], { timeout: 180000 })
    console.log(stdout.trim())
    assert.match(stdout, /Windows drop result: Copy/, 'Keep the isolated manager directly behind the test window')
    await page.waitForFunction((num) => window.dropsSeen.filter(([kind]) => kind === 'nmodm-drop').length >= num, num)
    const observed = await page.evaluate(() => window.dropsSeen)
    assert.ok(observed.some(([kind, entering]) => kind === 'nmodm-drag' && entering))
    assert.ok(!observed.some(([kind]) => kind === 'nmodm-drop-error'))
    const events = observed.filter(([kind]) => kind === 'nmodm-drop')
    assert.equal(events.length, num)
    assert.deepEqual(
      events.at(-1)[1].map((p) => path.normalize(p)),
      [archive],
    )
    await dialog.waitFor()
    assert.equal(await dialog.locator('.vault-fields input').first().inputValue(), name)
    await page.locator('.native-drop-overlay').waitFor({ state: 'hidden' })
    await assert.rejects(fs.stat(live), { code: 'ENOENT' })
  }
  await drag(1, inputs[0])
  await capture(page, 'windows-drop-confirm')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await settled()
  assert.deepEqual((await inventory()).packages, [])
  await assert.rejects(fs.stat(inputs[0].live), { code: 'ENOENT' })
  console.log('Drop in the Mod workspace reached the install preview. Cancellation left the library empty.')
  for (const [i, item] of inputs.entries()) {
    await drag(i + 2, item)
    await dialog.getByRole('button', { name: '安装', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.locator('.app-page[data-view="mods"]').getByText(item.name, { exact: true }).first().waitFor()
    await settled()
    const { packages } = await inventory()
    assert.equal(packages.length, i + 1)
    assert.ok(packages.some((p) => p.id === item.name))
    assert.ok(packages.every((p) => !p.enabled))
    assert.deepEqual(await fs.readFile(item.live), item.text)
    assert.deepEqual(await fs.readFile(item.archive), item.zip)
    console.log('Windows drag installed disabled sample', item.name, 'with original ZIP intact.')
  }
  await capture(page, 'windows-drop-installed')
  await page.locator('.desk-link[data-page="mods"]').click()
  const row = (id) => page.locator('.mod-entry').filter({ has: page.getByText(id, { exact: true }) })
  for (const item of inputs) await row(item.name).getByRole('switch').click()
  async function order() {
    for (let attempt = 0; attempt < 60; attempt++) {
      const names = (await inventory()).packages.filter((p) => p.enabled).map((p) => p.id)
      if (names.length === 2) return names
      await new Promise((ok) => setTimeout(ok, 120))
    }
    assert.fail('Samples were not enabled')
  }
  const [a, b] = await order()
  const winner = async (ask = api) => {
    const result = await ask('invokeGame', 'nightreign', 'mods:scan-conflicts', [])
    assert.equal(result.success, true)
    assert.equal(result.result.totalConflicts, 1)
    return result.result.conflicts[0].winningModName
  }
  assert.equal(await winner(), b)
  await page.locator('.mode-order').click()
  await row(b).locator('.entry-grip').press('ArrowUp')
  for (let attempt = 0; attempt < 60 && (await order())[0] !== b; attempt++)
    await new Promise((ok) => setTimeout(ok, 120))
  assert.deepEqual(await order(), [b, a])
  assert.equal(await winner(), a)
  await capture(page, 'windows-drop-conflict')
  console.log('Practice files produced one conflict. Keyboard reordering switched the winning file.')
  return async ({ api: ask, invoke: query }) => {
    const { packages } = await query('nightreign', 'game:manager', 'inventory')
    assert.deepEqual(
      packages.map((p) => [p.id, p.enabled]),
      [
        [b, true],
        [a, true],
      ],
    )
    assert.equal(await winner(ask), a)
    for (const item of inputs) {
      assert.deepEqual(await fs.readFile(item.live), item.text)
      assert.deepEqual(await fs.readFile(item.archive), item.zip)
    }
    console.log('New process retained both enabled samples, exact order, conflict winner and original ZIPs.')
  }
}
