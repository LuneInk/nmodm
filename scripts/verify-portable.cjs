// Inspect the Windows build without executing the elevated launcher or its contents.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const asar = require('@electron/asar')
const { path7za } = require('7zip-bin')
const { version, build, main } = require('./legacy-package-metadata.json')
const project = path.resolve(__dirname, '..')
const release = path.join(project, build.directories.output)
const output = path.resolve(release, process.argv[2] || '.')
assert(output === release || output.startsWith(release + path.sep), 'Use the release output only')
const name = 'Nmodm-' + version + '-x64-portable.exe'
const portable = path.join(output, name)
const unpacked = path.join(output, 'win-unpacked')
const tmp = fs.realpathSync(os.tmpdir())
const extraction = fs.mkdtempSync(path.join(tmp, 'nmodm-verify-'))
const digest = (data) => createHash('sha256').update(data).digest('hex')
const hash = (file) => {
  const fd = fs.openSync(file, 'r')
  const block = Buffer.alloc(1024 * 1024)
  const sha = createHash('sha256')
  try {
    let count
    while ((count = fs.readSync(fd, block, 0, block.length, null))) sha.update(block.subarray(0, count))
    return sha.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}

try {
  const files = [
    'Nmodm.exe',
    'resources/app.asar',
    'resources/mod-archive.cjs',
    'resources/mod-archive/7zz.wasm',
    'resources/mod-archive/7zz.umd.js',
    'resources/mod-archive/License.txt',
    'resources/mod-archive/unRarLicense.txt',
    'resources/bundled-onlinefix/OnlineFix.zip',
    'resources/bundled-onlinefix/manifest.json',
  ]
  execFileSync(
    path7za,
    ['x', '-bd', '-y', '-o' + extraction, portable, ...files.map((file) => path.normalize(file))],
    { windowsHide: true, timeout: 120000 }
  )
  for (const file of files) {
    const target = path.join(extraction, file)
    assert.equal(hash(target), hash(path.join(unpacked, file)), 'Unexpected packaged file ' + file)
    if (file.startsWith('resources/mod-archive/')) {
      assert.equal(
        hash(target),
        hash(path.join(project, 'node_modules', '7z-wasm', path.basename(file))),
        'Outdated worker runtime'
      )
    }
  }
  const worker = 'resources/mod-archive.cjs'
  assert.equal(hash(path.join(extraction, worker)), hash(path.join(project, worker)))
  const archive = path.join(extraction, 'resources/app.asar')
  const contents = asar.listPackage(archive).map((name) => name.replace(/\\/g, '/').replace(/^\//, ''))
  for (const file of contents) {
    assert.match(
      file,
      /^(?:dist|dist-electron|node_modules|resources)(?:\/|$)|^package\.json$/,
      'Unintended file ' + file
    )
    assert(!/^(?:resources\/bundled-onlinefix|node_modules\/7z-wasm)(?:\/|$)/.test(file), 'Duplicate asset ' + file)
  }
  const metadata = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'))
  assert.equal(metadata.version, version)
  assert.equal(metadata.main, main)
  const outputs = new Set()
  for (const folder of ['dist', 'dist-electron']) {
    const root = path.join(project, folder)
    for (const rel of fs.readdirSync(root, { recursive: true })) {
      const local = path.join(root, rel)
      if (fs.lstatSync(local).isDirectory()) continue
      const file = folder + '/' + rel.split(path.sep).join('/')
      assert(fs.lstatSync(local).isFile(), 'Unexpected build output ' + file)
      assert.equal(digest(asar.extractFile(archive, path.normalize(file))), hash(local), 'Outdated ' + file)
      outputs.add(file)
    }
  }
  for (const file of [main, 'dist-electron/preload/index.js', 'dist/index.html']) {
    assert(outputs.has(file), 'Missing entry ' + file)
  }
  for (const file of contents.filter((name) => /^dist(?:-electron)?\//.test(name))) {
    const entry = asar.statFile(archive, path.normalize(file))
    if (!entry.files) assert(outputs.has(file), 'Unexpected packaged output ' + file)
  }
  const zip = 'resources/bundled-onlinefix/OnlineFix.zip'
  const manifest = require('../resources/bundled-onlinefix/manifest.json')
  assert.equal(hash(path.join(extraction, zip)), manifest.sha256)
  assert.equal(
    hash(path.join(extraction, 'resources/bundled-onlinefix/manifest.json')),
    hash(path.join(project, 'resources/bundled-onlinefix/manifest.json'))
  )
  const checksum = hash(portable)
  fs.writeFileSync(portable + '.sha256', checksum + '  ' + name + '\n')
  console.log(
    'Verified ' +
      name +
      ' · ' +
      files.length +
      ' packaged files · ' +
      outputs.size +
      ' build outputs · SHA256 ' +
      checksum
  )
} finally {
  if (
    fs.existsSync(extraction) &&
    path.dirname(extraction) === tmp &&
    path.basename(extraction).startsWith('nmodm-verify-') &&
    fs.realpathSync(extraction) === extraction
  ) {
    fs.rmSync(extraction, { recursive: true, force: true, maxRetries: 5 })
  }
}
