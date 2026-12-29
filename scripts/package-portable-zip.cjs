// Produce the second Windows download from the verified portable payload.
// win-unpacked may already contain a user's data, so never zip that folder.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { path7za } = require('7zip-bin')
const { build, version } = require('./legacy-package-metadata.json')
const release = path.resolve(__dirname, '..', build.directories.output)
const name = 'Nmodm-' + version + '-x64-portable'
const exe = path.join(release, name + '.exe')
const zip = path.join(release, name + '.zip')
const temp = fs.realpathSync(os.tmpdir())
const work = fs.mkdtempSync(path.join(temp, 'nmodm-zip-'))
const original = path.join(work, 'source')
const check = path.join(work, 'check')
const staging = path.join(release, '.' + name + '-' + randomUUID() + '.tmp.zip')
const archive = (args, cwd = work) => execFileSync(path7za, args, { cwd, windowsHide: true, timeout: 300000 })

async function checksum(file) {
  const digest = createHash('sha256')
  for await (const bytes of fs.createReadStream(file)) digest.update(bytes)
  return digest.digest('hex')
}
function ordinaryFiles(folder) {
  const items = []
  function read(subdir) {
    for (const item of fs.readdirSync(path.join(folder, subdir), { withFileTypes: true })) {
      const relative = path.join(subdir, item.name)
      if (item.isDirectory()) read(relative)
      else if (item.isFile()) items.push(relative)
      else throw Error('Unexpected archive entry ' + relative)
    }
  }
  read('')
  return items.sort()
}
async function pack() {
  const hash = await checksum(exe)
  const line = hash + '  ' + name + '.exe'
  assert.equal(fs.readFileSync(exe + '.sha256', 'utf8').trim(), line, 'First verify the portable executable')
  archive(['x', '-bd', '-y', '-o' + original, exe])
  const files = ordinaryFiles(original)
  assert(files.includes('Nmodm.exe') && files.includes(path.join('resources', 'app.asar')))
  const digests = new Map()
  for (const file of files) {
    const expected = await checksum(path.join(release, 'win-unpacked', file))
    assert.equal(await checksum(path.join(original, file)), expected, 'Unexpected packaged file ' + file)
    digests.set(file, expected)
  }
  assert.equal(await checksum(exe), hash, 'The portable executable changed while reading')
  archive(['a', '-tzip', '-mx=5', '-mmt=2', '-bd', '-y', staging, '*'], original)
  archive(['x', '-bd', '-y', '-o' + check, staging])
  assert.deepEqual(ordinaryFiles(check), files, 'ZIP contents differ')
  for (const file of files) {
    assert.equal(await checksum(path.join(check, file)), digests.get(file), 'Unexpected ZIP file ' + file)
  }
  const zipHash = await checksum(staging)
  fs.renameSync(staging, zip)
  fs.writeFileSync(path.join(release, 'SHA256SUMS.txt'), line + '\n' + zipHash + '  ' + name + '.zip\n')
  console.log('ZIP verified · ' + files.length + ' files · SHA256 ' + zipHash)
}
pack()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => {
    fs.rmSync(staging, { force: true })
    if (
      path.dirname(work) === temp &&
      path.basename(work).startsWith('nmodm-zip-') &&
      fs.realpathSync(work) === work
    )
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  })
