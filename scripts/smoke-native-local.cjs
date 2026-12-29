// Opt-in native smoke for an operator-picked, single-root Elden Ring Mod.
// The only game directory used for deployment belongs to smoke-native's TempDir.
// No launch, loader, community account or game executable is needed.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { createReadStream, constants } = require('node:fs')
const { createHash } = require('node:crypto')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

async function manifest(root, installed = false) {
  const rows = new Map()
  let scripts = 0
  async function walk(dir, prefix) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      assert(!entry.isSymbolicLink(), 'Test fixtures must be regular files and directories')
      if (entry.isDirectory()) {
        const wrap = !prefix && !installed && /^mods?$/i.test(entry.name)
        await walk(file, wrap ? '' : prefix + entry.name + '/')
        continue
      }
      assert(entry.isFile())
      if (!prefix && !installed && /\.(bat|cmd|ps1)$/i.test(entry.name)) {
        scripts++
        continue
      }
      if (!prefix && installed && /^\.nmodm-(version|nexus)\.json$/i.test(entry.name)) continue
      const key = prefix + entry.name
      assert(!rows.has(key), 'Ambiguous Mod root')
      const hash = createHash('sha256')
      let size = 0
      for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
        hash.update(chunk)
        size += chunk.length
      }
      rows.set(key, { size, hash: hash.digest('hex') })
    }
  }
  await walk(root, '')
  return { rows, scripts }
}

const normalized = (file) =>
  path
    .normalize(file)
    .replace(/^\\\\\?\\/, '')
    .toLowerCase()
module.exports = async function realInstall({ page, api, invoke, home, capture, settled }) {
  const source = process.env.NMODM_TEST_MOD_FOLDER
  assert(
    source && path.isAbsolute(source) && (await fs.lstat(source)).isDirectory(),
    'NMODM_TEST_MOD_FOLDER must be the absolute path to the reference Mod folder',
  )
  const archive = process.env.NMODM_TEST_MOD_ARCHIVE
  const cancel = process.argv.includes('--cancel-install')
  const watched = process.argv.includes('--watch-install')
  assert(!watched || archive, 'A watched install needs NMODM_TEST_MOD_ARCHIVE')
  const game = 'elden-ring'
  const name = path.basename(source)
  const base = path.join(home, 'Games', game)
  const mods = path.join(base, 'Mods')
  const dest = path.join(mods, name)
  const profile = path.join(base, 'default.me3')
  const checkIsolation = async (client) => {
    const registry = (await client('getGames')).data
    assert.equal(registry.activeGameId, game)
    assert.equal(registry.installations[game].executablePath, null)
  }
  await checkIsolation(api)
  assert.equal(
    (
      await fs.readdir(mods).catch((e) => {
        if (e.code === 'ENOENT') return []
        throw e
      })
    ).length,
    0,
  )
  console.log('Isolated home', home)
  const { rows, scripts } = await manifest(source)
  const bytes = [...rows.values()].reduce((n, row) => n + row.size, 0)
  assert(!cancel || bytes > 1024 ** 3, 'Cancellation needs a payload over 1 GiB')
  const dlls = [...rows.keys()].filter((key) => /\.dll$/i.test(key))
  const overlays = [...rows.keys()].some((key) => /(?:^regulation\.bin$|\.dcx$|\.bnd$|\.pak$)/i.test(key))
  const expected = [...(overlays ? [name] : []), ...dlls.map((file) => path.join(name, file))].map(normalized).sort()
  assert(expected.length, 'Expected a Mod with a game overlay or at least one native library')
  const inventory = (client) => client(game, 'game:manager', 'inventory')
  const active = async (client) => {
    const state = await inventory(client)
    assert.equal(normalized(state.modsPath), normalized(mods))
    return [...state.packages, ...state.natives]
      .filter((item) => item.enabled)
      .map((item) => {
        const p = item.source || item.path
        return normalized(path.isAbsolute(p) ? path.relative(mods, p) : p)
      })
      .sort()
  }
  assert.deepEqual(await active(invoke), [])
  console.log('Reference', rows.size, 'files', bytes, 'bytes,', dlls.length, 'DLL,', scripts, 'outer scripts')
  const modal = page.locator('.ui-modal[data-layer=task]')
  const button = (root, label) => root.getByRole('button', { name: label, exact: true })
  const confirm = button(modal, '安装')
  if (archive) {
    assert(path.isAbsolute(archive) && (await fs.lstat(archive)).isFile())
    assert.equal(path.parse(archive).name, name)
  }
  const pending = () => invoke(game, 'game:library', 'pending')
  if (watched) {
    // Simulate an already authorized browser download, using a private copy
    // and an offline journal. Never register the operator's download directory.
    const folder = path.join(home, 'fixture-downloads')
    const filename = path.basename(archive)
    const copy = path.join(folder, filename)
    const key = createHash('sha256').update(mods.toLowerCase()).digest('hex').slice(0, 16)
    const ledger = path.join(base, 'pending-downloads-' + key + '.json')
    await fs.mkdir(folder)
    await fs.copyFile(archive, copy, constants.COPYFILE_EXCL)
    const expectedBytes = (await fs.stat(archive)).size
    assert.equal((await fs.stat(copy)).size, expectedBytes)
    const finished = new Date(Date.now() - 6000)
    await fs.utimes(copy, finished, finished)
    const record = {
      root: mods,
      domain: 'eldenring',
      started: Date.now() - 90000,
      id: '742',
      fileId: 51,
      filename,
      expectedBytes,
      version: 'test-1',
    }
    await fs.writeFile(ledger, JSON.stringify([record]), { flag: 'wx' })
    await fs.writeFile(path.join(base, 'downloads.json'), JSON.stringify({ folder }), { flag: 'wx' })
    await page.reload()
    await page
      .locator('.workspace-sources')
      .getByRole('button', { name: /^下载监控/ })
      .click()
    const row = page.locator('.library-pane .library-row').filter({ hasText: filename })
    await row.getByText(/Nexus #742/).waitFor()
    assert.equal(await row.count(), 1)
    assert.equal((await pending()).length, 1)
    console.log('Watched archive linked to offline record', filename, expectedBytes)
    await capture(page, 'local-watched')
    await button(row, '安装').click()
  } else {
    console.log('Select', archive ? 'archive' : 'folder', name)
    await page.locator(archive ? '.install-now' : '.empty-install').click()
  }
  await modal.locator('.vault-stats').waitFor({ timeout: 240000 })
  const summary = await modal.innerText()
  const targetName = await modal.locator('.vault-fields input').first().inputValue()
  console.log('Install preview', targetName, rows.size, dlls.length)
  assert(targetName === name && summary.includes(rows.size + ' 个文件'), 'Unexpected install root or file count')
  if (scripts) assert(summary.includes(scripts + ' 个 Windows 脚本'))
  const enable = modal.locator('.install-activation:not(.dll-consent) input')
  const consent = modal.locator('.dll-consent input')
  const verifyDlls = async (submit) => {
    if (!dlls.length) return
    const paths = (await modal.locator('.review-dlls pre').textContent()).split('\n')
    assert.equal(paths.length, dlls.length)
    for (const dll of dlls) assert(paths.some((file) => path.basename(file) === path.basename(dll)))
    assert.equal(await consent.isChecked(), false)
    assert.equal(await submit.isEnabled(), false)
    await consent.check()
    await capture(page, 'local-dll')
  }
  assert.equal(await enable.isChecked(), false)
  await enable.check()
  await capture(page, 'local-preview')
  await verifyDlls(confirm)
  await confirm.click()
  const start = Date.now()
  const progress = modal.locator('progress')
  const done = async () => {
    await modal.waitFor({ state: 'hidden', timeout: 35 * 60_000 })
    await settled()
  }
  if (bytes > 1024 ** 3) {
    await page.waitForFunction(() => document.querySelector('.ui-modal progress')?.value >= 2, null, {
      timeout: 120000,
    })
    const size = await modal.locator('.transfer-size').innerText()
    assert(size.endsWith(' / ' + (bytes / 1024 ** 3).toFixed(2) + ' GiB'), size)
    await capture(page, cancel ? 'local-cancel' : 'local-progress')
    if (cancel) {
      console.log('Cancel requested at', await progress.evaluate((el) => el.value), '%')
      await button(modal, '取消').click()
      await done()
      assert.deepEqual(await active(invoke), [])
      await assert.rejects(fs.stat(dest), { code: 'ENOENT' })
      const files = await invoke(game, 'game:library', 'list')
      assert.equal(files.installed.length, 0)
      assert.equal(files.backups.length, 0)
      for (let n = 0; n < 500; n++) {
        if (!(await fs.readdir(path.join(base, 'mod-vault'))).some((f) => f.startsWith('.install-'))) break
        await delay(100)
      }
      assert(!(await fs.readdir(path.join(base, 'mod-vault'))).some((f) => f.startsWith('.install-')))
      if (watched) assert.equal((await pending()).length, 1)
      console.log('No staged residue, deployment, history or active entries after cancellation')
      return
    }
  }
  await done()
  console.log('Install job finished after', Date.now() - start, 'ms')
  const receipt = page
    .locator(watched ? '.library-page .ui-notice' : '.workspace-feedback .ui-notice')
    .filter({ hasText: '查看已安装项' })
  await receipt.waitFor()
  assert((await receipt.innerText()).includes(name))
  if (watched) {
    const info = JSON.parse(await fs.readFile(path.join(dest, '.nmodm-nexus.json'), 'utf8'))
    assert.equal(info.domain, 'eldenring')
    assert.equal(info.id, '742')
    assert.equal(info.fileId, 51)
    assert.equal(info.version, 'test-1')
    assert.deepEqual(await pending(), [])
    console.log('Confirmed installation persisted the simulated source and cleared the pending record')
  }
  await capture(page, 'local-installed')
  await button(receipt, '查看已安装项').click()
  await page
    .locator('.app-page[data-view=mods] .mods-page[data-syncing=false] .mod-entry .entry-main')
    .first()
    .waitFor()
  await settled()
  await capture(page, 'local-active')
  const checkProfile = async (client) => {
    assert.deepEqual(await active(client), expected)
    const config = await fs.readFile(profile, 'utf8')
    assert(config.includes(name))
    for (const dll of dlls) assert(config.includes(path.basename(dll)))
    assert(!config.includes(source) && !/\.(bat|cmd|ps1)["']/i.test(config))
    console.log('Verified persisted profile', Number(overlays), 'package(s),', dlls.length, 'DLL paths')
  }
  await checkProfile(invoke)
  const marker = 'nmodm-qa-rollback-marker.txt'
  const rollbackMarker = path.join(dest, marker)
  const verifyBytes = async (restored = false) => {
    const actual = (await manifest(dest, true)).rows
    if (restored) {
      assert.equal(await fs.readFile(rollbackMarker, 'utf8'), 'only in the original deployment')
      assert(actual.delete(marker))
    }
    assert.equal(actual.size, rows.size)
    for (const [file, meta] of rows) assert.deepEqual(actual.get(file), meta, file)
    console.log('Verified relative names, sizes and SHA-256 of all', actual.size, 'deployed files')
  }
  await verifyBytes()
  const replacement = process.env.NMODM_TEST_MOD_REPLACEMENT
  if (replacement) {
    // Use a second encoding of the same payload. The marker is written to the
    // disposable deployment only. Its removal and return prove a real rollback.
    assert(path.isAbsolute(replacement) && (await fs.lstat(replacement)).isFile())
    assert.equal(path.parse(replacement).name, name)
    await fs.writeFile(rollbackMarker, 'only in the original deployment', { flag: 'wx' })
    const controls = page.locator('.installation-actions')
    await page.locator('.mod-entry .entry-main').first().click()
    console.log('Select replacement', path.basename(replacement))
    await button(controls, '更新替换').click()
    await page.getByRole('menuitem', { name: '选择更新文件' }).click()
    const replace = button(modal, '备份并安装')
    await replace.waitFor({ timeout: 240000 })
    assert.equal(await enable.count(), 0)
    assert.equal(await modal.locator('.vault-fields input').first().inputValue(), name)
    await capture(page, 'local-replace')
    const merge = modal.getByRole('switch', { name: '合并配置' })
    if (await merge.getAttribute('aria-checked') === 'true') await merge.click()
    await verifyDlls(replace)
    const replaceStart = Date.now()
    await replace.click()
    await done()
    console.log('Replacement completed after', Date.now() - replaceStart, 'ms')
    await assert.rejects(fs.stat(rollbackMarker), { code: 'ENOENT' })
    await checkProfile(invoke)
    await verifyBytes()
    const catalog = await invoke(game, 'game:library', 'list')
    assert.equal(catalog.backups.length, 1)
    assert.equal(catalog.backups[0].name, name)
    await button(controls, '切换版本').click()
    const versions = page.locator('.mod-version-dialog .vault-panel')
    await versions.locator('.vault-previous').waitFor({ timeout: 60000 })
    await capture(page, 'local-versions')
    await versions.getByRole('button', { name: /^切换 ·/ }).click()
    await button(page.locator('.ui-modal[data-layer=confirm]'), '切换').click({ timeout: 60000 })
    await versions.waitFor({ state: 'hidden', timeout: 120000 })
    await settled()
    await checkProfile(invoke)
    await verifyBytes(true)
    console.log('Real replacement, independent backup and version rollback verified')
  }
  return async ({ api, invoke, settled }) => {
    await settled()
    await checkIsolation(api)
    await checkProfile(invoke)
    console.log('Cold restart retained deployment without launching any game')
  }
}
