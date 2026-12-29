'use strict'
// Source dependency checks and inert, synthetic PE resources. No live downloads.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { root, config, sourceFiles, verifyZip, verifyNative, verifyExe, sha256 } = require('./verify-native.cjs')
const { checkOutput, makeZip, packageNative } = require('./package-native.cjs')
const { stageBeta } = require('./stage-beta.cjs')
const { samples } = require('./beta-samples.cjs')
const { retryDownload, unpack } = require('./prepare-engines.cjs')

test('the native TypeScript build has no path into Electron or legacy patch resources', () => {
  const ts = require('typescript')
  const file = path.join(root, 'tsconfig.native.json')
  const config = ts.getParsedCommandLineOfConfigFile(
    file,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (error) => assert.fail(String(error.messageText)),
    },
  )
  assert.deepEqual(config.errors, [])
  const program = ts.createProgram(config.fileNames, config.options)
  const files = program.getSourceFiles().map((source) => path.relative(root, source.fileName).replaceAll('\\', '/'))
  assert.ok(files.includes('src/renderer/src/native.ts'))
  assert.ok(files.includes('src/shared/gamePresets.ts'))
  assert.deepEqual(
    files.filter((file) => /^(src\/(main|preload)|resources\/bundled-onlinefix|node_modules\/electron)\//.test(file)),
    [],
  )
})

test('engine retrieval restarts transient failures within the three-attempt limit', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {})
  const waits = []
  const wait = async (ms) => waits.push(ms)
  const complete = Buffer.from('complete fixture')
  let attempts = 0
  const run = async () => {
    attempts++
    if (attempts === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    if (attempts === 2) throw Object.assign(new Error('busy'), { statusCode: 503 })
    return complete
  }
  assert.equal(await retryDownload(run, wait), complete)
  assert.deepEqual(waits, [1000, 3000])
  attempts = 0
  await assert.rejects(
    retryDownload(async () => {
      attempts++
      throw Object.assign(new Error('broken response'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
    }, wait),
    /broken response/,
  )
  assert.equal(attempts, 3)
  assert.deepEqual(waits, [1000, 3000, 1000, 3000])
  assert.equal(warnings.mock.callCount(), 4)
})

test('bad engine source, size, certificate and integrity errors do not trigger retries', async () => {
  const noWait = async () => assert.fail('permanent failure was retried')
  for (const reason of [
    new Error('Unexpected engine archive host or redirect'),
    new Error('Oversize engine ZIP'),
    Object.assign(new Error('certificate rejected'), { code: 'CERT_HAS_EXPIRED' }),
    Object.assign(new Error('not found'), { statusCode: 404 }),
  ]) {
    await assert.rejects(
      retryDownload(async () => {
        throw reason
      }, noWait),
      (err) => err === reason,
    )
  }
  assert.throws(() => unpack(Buffer.from('changed'), { sha256: '0'.repeat(64) }), /SHA-256 mismatch/)
})

function versionBlock(name, value = '', children = []) {
  const text = typeof value === 'string'
  const data = text && value ? Buffer.from(value + '\0', 'utf16le') : Buffer.from(value)
  const key = Buffer.from(name + '\0', 'utf16le')
  const pad = (len) => Buffer.alloc((4 - (len % 4)) % 4)
  const bytes = Buffer.concat([
    Buffer.alloc(6),
    key,
    pad(6 + key.length),
    data,
    pad(data.length),
    ...children.flatMap((child) => [child, pad(child.length)]),
  ])
  bytes.writeUInt16LE(bytes.length, 0)
  bytes.writeUInt16LE(text ? data.length / 2 : data.length, 2)
  bytes.writeUInt16LE(text ? 1 : 0, 4)
  return bytes
}
function fakePE(manifest, version) {
  const fixed = Buffer.alloc(52)
  fixed.writeUInt32LE(0xfeef04bd)
  const [major, minor, patch] = version.split('-')[0].split('.').map(Number)
  for (const pos of [8, 16]) {
    fixed.writeUInt32LE(major * 65536 + minor, pos)
    fixed.writeUInt32LE(patch * 65536, pos + 4)
  }
  const strings = versionBlock('000004b0', '', [
    versionBlock('ProductName', 'Nmodm'),
    versionBlock('FileVersion', version),
    versionBlock('ProductVersion', version),
  ])
  const info = versionBlock('VS_VERSION_INFO', fixed, [versionBlock('StringFileInfo', '', [strings])])
  const b = Buffer.alloc(8192)
  b.write('MZ')
  const pe = 64
  const opt = pe + 24
  b.writeUInt32LE(pe, 60)
  b.write('PE', pe)
  b.writeUInt16LE(0x8664, pe + 4)
  b.writeUInt16LE(1, pe + 6)
  b.writeUInt16LE(240, pe + 20)
  b.writeUInt16LE(0x22, pe + 22)
  b.writeUInt16LE(0x20b, opt)
  b.writeUInt16LE(2, opt + 68)
  b.writeUInt32LE(16, opt + 108)
  const rva = 4096
  const resource = 512
  const length = b.length - resource
  b.writeUInt32LE(rva, opt + 128)
  b.writeUInt32LE(length, opt + 132)
  const section = opt + 240
  b.write('.rsrc', section)
  b.writeUInt32LE(rva, section + 12)
  b.writeUInt32LE(length, section + 16)
  b.writeUInt32LE(resource, section + 20)
  const writeTable = (off, items) => {
    b.writeUInt16LE(items.length, resource + off + 14)
    items.forEach(([id, pos, isDir], i) => {
      b.writeUInt32LE(id, resource + off + 16 + 8 * i)
      b.writeUInt32LE(pos + (isDir ? 0x80000000 : 0), resource + off + 20 + 8 * i)
    })
  }
  writeTable(0, [
    [16, 32, true],
    [24, 80, true],
  ])
  for (const [off, position, bytes, pointer] of [
    [32, 256, info, 128],
    [80, 1200, manifest, 144],
  ]) {
    writeTable(off, [[1, off + 24, true]])
    writeTable(off + 24, [[1033, pointer, false]])
    b.writeUInt32LE(rva + position, resource + pointer)
    b.writeUInt32LE(bytes.length, resource + pointer + 4)
    bytes.copy(b, resource + position)
  }
  return b
}

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir())
  const project = fs.mkdtempSync(path.join(temp, 'nmodm-pack-'))
  t.after(() => {
    const resolved = fs.realpathSync(project)
    assert.equal(path.dirname(resolved), temp)
    assert.match(path.basename(resolved), /^nmodm-pack-[\w-]+$/)
    fs.rmSync(resolved, { recursive: true })
  })
  function write(relative, content) {
    const target = path.join(project, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
    return target
  }
  const version = require('../package.json').version
  write('src-tauri/tauri.conf.json', JSON.stringify({ version, productName: 'Nmodm' }))
  write('src-tauri/Cargo.toml', '[package]\nname = "nmodm"\nversion = "' + version + '"\n')
  const manifest = fs.readFileSync(path.join(root, 'src-tauri/windows-app-manifest.xml'))
  write('src-tauri/windows-app-manifest.xml', manifest)
  const exe = fakePE(manifest, version)
  write('src-tauri/target/release/nmodm.exe', exe)
  const pins = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/crates/engines/bundles.json')))
  for (const [engine, bundle] of Object.entries(pins)) {
    for (const name of Object.keys(bundle.files)) {
      const value = Buffer.from('Synthetic data only ' + name)
      bundle.files[name] = sha256(value)
      write('resources/engines/' + engine + '/' + name, value)
    }
  }
  write('src-tauri/crates/engines/bundles.json', JSON.stringify(pins))
  for (const item of [
    'src-tauri/crates/vault/NOTICES/rar-reader-LICENSE.txt',
    'src-tauri/crates/vault/NOTICES/rar-reader-NOTICE.txt',
    'docs/NATIVE-NOTICE.txt',
    'docs/NATIVE-LICENSES.txt',
  ])
    write(item, item)
  const settings = config(project)
  const trusted = sourceFiles(settings)
  return { project, settings, trusted, write, manifest, version, exe }
}

function trialFixture(t) {
  const fixtureData = fixture(t)
  const { project, version, write } = fixtureData
  const guide = fs.readFileSync(path.join(root, 'docs/BETA-TESTING.md'))
  write('docs/BETA-TESTING.md', guide)
  const { target, checksums } = packageNative(project)
  return { ...fixtureData, guide, target, checksums, practice: 'Nmodm-' + version + '-test-data' }
}

test('trial contains only the verified ZIP, checksum, guide, blank feedback and regenerated samples', (t) => {
  const { project, write, settings, guide, target, checksums, practice } = trialFixture(t)
  write('release/' + settings.base + '/nexus.account', 'private')
  write('release/' + practice + '/Nmodm 示例 A.zip', 'unrelated data')
  write('release/old-build.zip', 'old')
  const dir = stageBeta(project)
  assert.equal(stageBeta(project, true), dir)
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    [settings.zip, settings.sums, '试用指南.md', '反馈模板.txt', practice].sort(),
  )
  for (const file of [target, checksums]) {
    assert.ok(fs.readFileSync(path.join(dir, path.basename(file))).equals(fs.readFileSync(file)))
  }
  assert.ok(fs.readFileSync(path.join(dir, '试用指南.md')).equals(guide))
  assert.match(fs.readFileSync(path.join(dir, '反馈模板.txt'), 'utf8'), /请勿发送整个目录/)
  for (const { name, zip } of samples()) assert.ok(fs.readFileSync(path.join(dir, practice, name + '.zip')).equals(zip))
  assert.throws(() => stageBeta(project), /overwrite/)
})

test('checking a trial refuses unexpected files at either level and leaves them intact', (t) => {
  const { project, practice } = trialFixture(t)
  const dir = stageBeta(project)
  for (const folder of [path.join(dir, practice), dir]) {
    const file = path.join(folder, 'feedback.txt')
    fs.writeFileSync(file, 'private')
    assert.throws(() => stageBeta(project, true), /Unexpected .* contents/)
    assert.equal(fs.readFileSync(file, 'utf8'), 'private')
    fs.unlinkSync(file)
  }
  const sample = path.join(dir, practice, samples()[0].name + '.zip')
  fs.writeFileSync(sample, 'altered')
  assert.throws(() => stageBeta(project, true), /mismatch/)
  assert.equal(fs.readFileSync(sample, 'utf8'), 'altered')
})

test('refuses outdated guides and corrupt source ZIPs before writing a trial', (t) => {
  const { project, guide, target, write } = trialFixture(t)
  const unchanged = fs.readdirSync(path.dirname(target))
  write('docs/BETA-TESTING.md', 'old release')
  assert.throws(() => stageBeta(project), /Outdated trial guide/)
  write('docs/BETA-TESTING.md', guide.toString().replace(sha256(samples()[0].zip), 'old'))
  assert.throws(() => stageBeta(project), /Outdated practice sample/)
  write('docs/BETA-TESTING.md', guide)
  fs.writeFileSync(target, 'damaged')
  assert.throws(() => stageBeta(project), /SHA256SUMS mismatch/)
  assert.deepEqual(fs.readdirSync(path.dirname(target)), unchanged)
})

test('preflight runs before the build and never creates or alters release files', (t) => {
  const { project, settings, write } = fixture(t)
  // Use an invalid build input. The preflight must only inspect destinations.
  write('src-tauri/target/release/nmodm.exe', Buffer.alloc(0))
  const { release, target } = checkOutput(project)
  assert.equal(target, path.join(project, 'release', settings.zip))
  assert.equal(fs.existsSync(release), false)
  write('release/' + settings.zip, 'existing build')
  assert.throws(() => checkOutput(project), /overwrite/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'existing build')
  assert.deepEqual(fs.readdirSync(release), [settings.zip])
})

test('exact allowlist, reproducible output, checksum and immutable previous releases', (t) => {
  const { project, settings, trusted, write } = fixture(t)
  for (const entry of [
    'nexus.account',
    'nexus-account-v2.dpapi',
    'WebView2/Cookies',
    'Mods/private.me3',
    'Games/private/save.sl2',
    'src-tauri/target/release/nmodm.pdb',
    'src-tauri/target/release/resources/engines/rogue.dll',
    'resources/engines/me3/bin/user.dll',
    'resources/bundled-onlinefix/legacy.zip',
    'manager-preferences.json',
  ])
    write(entry, 'local-only')
  const legacy = write('release/Nmodm-1.3.0-beta.2-x64-portable.exe', 'previous build')
  const first = packageNative(project)
  assert.equal(first.files, 14)
  const base = 'Nmodm-' + require('../package.json').version + '-windows-x64'
  assert.equal(path.basename(first.target), base + '.zip')
  assert.equal(path.basename(first.checksums), base + '.SHA256SUMS')
  assert.equal(verifyNative(project).digest, first.digest)
  assert.deepEqual(fs.readFileSync(first.target), makeZip(trusted.files))
  assert.throws(() => packageNative(project), /overwrite/)
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'previous build')
  assert.equal(fs.readFileSync(first.checksums, 'utf8'), first.digest + '  ' + settings.zip + '\n')
  assert.equal(fs.readdirSync(path.join(project, 'release')).length, 3)
})

test('only a fully verified ZIP can supply the bytes for desktop testing', (t) => {
  const { project, trusted } = fixture(t)
  const release = packageNative(project)
  const { entries, digest } = verifyNative(project, undefined, { contents: true })
  assert.equal(digest, release.digest)
  assert.deepEqual(entries, trusted.files)
  assert.equal(verifyNative(project).entries, undefined)
  // Even a recomputed sidecar cannot authorize an extra file.
  const changed = makeZip(new Map([...trusted.files, ['user-data.json', Buffer.from('private')]]))
  fs.writeFileSync(release.target, changed)
  fs.writeFileSync(release.checksums, sha256(changed) + '  ' + path.basename(release.target) + '\n')
  assert.throws(() => verifyNative(project, undefined, { contents: true }), /file count/)
})

test('reject preexisting checksum sidecar and preserve it byte for byte', (t) => {
  const { project, settings, write } = fixture(t)
  const existing = write('release/' + settings.sums, 'untouched')
  assert.throws(() => packageNative(project), /overwrite/)
  assert.equal(fs.readFileSync(existing, 'utf8'), 'untouched')
  assert.equal(fs.existsSync(path.join(project, 'release', settings.zip)), false)
})

test('reject tampered engine files, checksum sidecar and PE payload substitutions', (t) => {
  const { project, write, settings, trusted } = fixture(t)
  const output = packageNative(project)
  const injected = new Map(trusted.files)
  const changed = Buffer.from(injected.get('Nmodm.exe'))
  changed[500] ^= 0x1
  injected.set('Nmodm.exe', changed)
  assert.throws(() => verifyZip(makeZip(injected), settings, trusted), /hash mismatch/)
  fs.appendFileSync(output.checksums, 'bad')
  assert.throws(() => verifyNative(project), /SHA256SUMS/)
  write('resources/engines/yafsml/YAFSML.dll', 'tampered')
  assert.throws(() => sourceFiles(settings), /checksum mismatch/)
})

test('reject extra files, missing notices, case changes, traversal and substituted bytes', (t) => {
  const { settings, trusted } = fixture(t)
  const run = (files) => verifyZip(makeZip(files), settings, trusted)
  const extra = new Map(trusted.files)
  extra.set('credentials.json', Buffer.from('fixture'))
  assert.throws(() => run(extra), /file count/)
  const short = new Map(trusted.files)
  short.delete('notices/rar-reader-NOTICE.txt')
  assert.throws(() => run(short), /file count/)
  const renamed = new Map(trusted.files)
  renamed.delete('Nmodm.exe')
  renamed.set('nmodm.exe', trusted.files.get('Nmodm.exe'))
  assert.throws(() => run(renamed), /mis-cased/)
  const bytes = makeZip(trusted.files)
  for (const name of ['../xs.exe', 'C:\\xx.exe', 'Nmodm.EXE', 'Nmodm:ads']) {
    const modified = Buffer.from(bytes)
    modified.write(name, modified.indexOf('Nmodm.exe'))
    modified.write(name, modified.lastIndexOf('Nmodm.exe'))
    assert.throws(() => verifyZip(modified, settings, trusted), /mis-cased/)
  }
})

test('central/local disagreement, duplicate names, symlinks and trailing data are rejected', (t) => {
  const { settings, trusted } = fixture(t)
  const original = makeZip(trusted.files)
  const reject = (alter, pattern) => {
    const b = Buffer.from(original)
    alter(b)
    assert.throws(() => verifyZip(b, settings, trusted), pattern)
  }
  reject((b) => b.write('nmodm.exe', b.indexOf('Nmodm.exe')), /headers differ/)
  const central = original.readUInt32LE(original.length - 6)
  reject((b) => b.writeUInt32LE(0xa1ff0000, central + 38), /file type/)
  reject((b) => b.writeUInt16LE(1, central + 8), /flags/)
  reject((b) => {
    b.writeUInt32LE(0xfffffff0, central + 24)
    b.writeUInt32LE(0xfffffff0, b.readUInt32LE(central + 42) + 22)
  }, /file size/)
  reject((b) => b.writeUInt32LE(0xfffffff0, central + 42), /bounds/)
  reject((b) => {
    const a = 'resources/engines/yafsml/YAFSML.dll'
    const z = 'resources/engines/yafsml/YAFSML.exe'
    const first = b.lastIndexOf(a)
    const second = b.lastIndexOf(z)
    assert.ok(Math.min(first, second) > central)
    b.write(first < second ? a : z, Math.max(first, second))
  }, /Duplicate archive member/)
  assert.throws(() => verifyZip(Buffer.concat([original, Buffer.from('hidden')]), settings, trusted), /trailer/)
})

test('Windows version and execution level are verified inside the PE resources', (t) => {
  const { exe, manifest, version } = fixture(t)
  verifyExe(exe, version, manifest)
  // The same three Windows version numbers can describe several different prereleases.
  const stale = fakePE(manifest, version.split('-')[0] + '-stale.1')
  assert.throws(() => verifyExe(stale, version, manifest), /PE FileVersion/)
  const [major, minor, patch] = version.split('-')[0].split('.').map(Number)
  assert.throws(() => verifyExe(exe, [major, minor, patch + 1].join('.'), manifest), /binary version/)
  for (const value of [
    manifest.toString().replace('asInvoker', 'requireAdministrator'),
    manifest.toString().replace('asInvoker', 'highestAvailable'),
    manifest.toString().replace('uiAccess="false"', 'uiAccess="true"'),
  ]) {
    const content = Buffer.from(value)
    const altered = fakePE(content, version)
    assert.throws(() => verifyExe(altered, version, manifest), /manifest/)
    assert.throws(() => verifyExe(altered, version, content), /asInvoker/)
    assert.throws(() => verifyExe(Buffer.concat([altered, manifest]), version, manifest), /manifest/)
  }
  const debug = Buffer.from(exe)
  debug.writeUInt16LE(3, 64 + 24 + 68)
  assert.throws(() => verifyExe(debug, version, manifest), /GUI release/)
  const wrong = Buffer.from(exe)
  wrong.writeUInt16LE(0xaa64, 68)
  assert.throws(() => verifyExe(wrong, version, manifest), /AMD64/)
  assert.throws(() => verifyExe(exe.subarray(0, 100), version, manifest), /PE/)
})

test('source directory junctions and symlinks are not followed', (t) => {
  const { project, settings } = fixture(t)
  const docs = path.join(project, 'docs')
  const saved = path.join(project, 'saved')
  fs.renameSync(docs, saved)
  fs.symlinkSync(saved, docs, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => sourceFiles(settings), /Links/)
})
