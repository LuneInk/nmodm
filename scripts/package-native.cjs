'use strict'
// Repackage only the checked release build. This script never builds, runs,
// signs, uploads or scans a user data directory.
const fs = require('node:fs')
const path = require('node:path')
const AdmZip = require('adm-zip')
const { root, config, regular, sourceFiles, verifyZip, verifyNative } = require('./verify-native.cjs')

function makeZip(files) {
  const archive = new AdmZip()
  for (const [name, contents] of files) {
    const entry = archive.addFile(name, contents, '', 0o100644)
    // DOS local time keeps builds of the same inputs byte-for-byte reproducible.
    entry.header.time = new Date(2000, 0, 1, 0, 0, 0)
  }
  return archive.toBuffer()
}
function publish(source, destination) {
  try {
    fs.linkSync(source, destination)
  } catch (err) {
    if (!['ENOSYS', 'ENOTSUP', 'EPERM', 'EXDEV'].includes(err.code)) throw err
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL)
  }
}
function exists(file) {
  try {
    fs.lstatSync(file)
    return true
  } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}
// Run before compiling as well as before writing. Rebuilding an existing
// version would invalidate its local byte-for-byte verification baseline.
function checkOutput(project = root) {
  const settings = config(project)
  const release = path.join(project, 'release')
  const target = path.join(release, settings.zip)
  const checksums = path.join(release, settings.sums)
  if (exists(release)) regular(release, true)
  if (exists(target) || exists(checksums))
    throw new Error(
      'Refusing to overwrite an existing release (' +
        settings.base +
        '). Verify it with npm run verify:portable or use a fresh build directory.',
    )
  return { settings, release, target, checksums }
}
function packageNative(project = root) {
  const { settings, release, target, checksums } = checkOutput(project)
  const trusted = sourceFiles(settings)
  const bytes = makeZip(trusted.files)
  const result = verifyZip(bytes, settings, trusted)
  if (!exists(release)) fs.mkdirSync(release)
  regular(release, true)
  const stage = fs.mkdtempSync(path.join(release, '.native-'))
  const zip = path.join(stage, settings.zip)
  const sums = path.join(stage, settings.sums)
  try {
    fs.writeFileSync(zip, bytes, { flag: 'wx', flush: true })
    fs.writeFileSync(sums, result.digest + '  ' + settings.zip + '\n', { flag: 'wx', flush: true })
    verifyNative(project, zip)
    // Publish the checksum first, then the verified ZIP. Exclusive creation also
    // protects a concurrent build that won the race after the initial check.
    publish(sums, checksums)
    try {
      publish(zip, target)
    } catch (err) {
      if (fs.readFileSync(checksums).equals(fs.readFileSync(sums))) fs.unlinkSync(checksums)
      throw err
    }
    return { ...result, target, checksums }
  } finally {
    for (const file of [zip, sums]) if (exists(file)) fs.unlinkSync(file)
    fs.rmdirSync(stage)
  }
}
module.exports = { checkOutput, makeZip, packageNative }
if (require.main === module) {
  try {
    if (process.argv.length === 3 && process.argv[2] === '--check-output') {
      console.log('Available release path:', checkOutput().target)
    } else {
      if (process.argv.length !== 2) throw new Error('Usage: node scripts/package-native.cjs [--check-output]')
      const result = packageNative()
      console.log(result.target, '(' + result.files + ' files, ' + result.bytes + ' bytes)')
      console.log(result.checksums)
      console.log('SHA-256', result.digest)
    }
  } catch (error) {
    console.error('Native packaging failed:', error.message)
    process.exitCode = 1
  }
}
