'use strict'
// Prepare a local hand-off folder. Never copy the unpacked app, a previous
// practice folder, any runtime data, or the rest of release/.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { root, regular, readSafe, config, verifyNative, sha256 } = require('./verify-native.cjs')
const { samples } = require('./beta-samples.cjs')

function template(version) {
  return Buffer.from(
    '\ufeff' +
      [
        'Nmodm ' + version + ' 试用反馈',
        '可用记事本打开同目录的「试用指南.md」。请先复制本模板，再填写副本。',
        '请勿发送整个目录、存档或账号文件。日志或截图请先遮住真实姓名、路径、账号、令牌和联机口令。',
        '',
        '游戏名称及版本',
        '加载器及版本',
        'Windows 版本、系统缩放、应用缩放',
        '使用全新目录还是旧版副本',
        '压缩包格式及大概大小（如适用）',
        '',
        '操作步骤',
        '1. ',
        '2. ',
        '',
        '希望看到的结果',
        '实际出现的结果或完整错误提示（先去除私人信息）',
        '复现次数 / 尝试次数',
        '是否涉及原文件意外变化或恢复失败（遇到此情况请先暂停写入）',
        '',
      ].join('\r\n'),
  )
}

function expected(project) {
  const { version, zip, sums } = config(project)
  const release = path.join(project, 'release')
  const verified = verifyNative(project)
  const archive = readSafe(path.join(release, zip), verified.bytes)
  assert.equal(sha256(archive), verified.digest, 'ZIP changed after verification')
  const guide = readSafe(path.join(project, 'docs', 'BETA-TESTING.md'), 128 * 1024)
  const text = guide.toString('utf8')
  const practice = 'Nmodm-' + version + '-test-data'
  assert(
    text.startsWith('# Nmodm ' + version + ' ') && text.includes(zip) && text.includes(practice),
    'Outdated trial guide',
  )
  const files = new Map([
    [zip, archive],
    [sums, Buffer.from(verified.digest + '  ' + zip + '\n')],
    ['试用指南.md', guide],
    ['反馈模板.txt', template(version)],
  ])
  for (const sample of samples()) {
    const name = sample.name + '.zip'
    assert(text.includes(name) && text.includes(sha256(sample.zip)), 'Outdated practice sample in guide')
    files.set(path.join(practice, name), sample.zip)
  }
  return { release, target: path.join(release, 'Nmodm-' + version + '-trial'), practice, files }
}

function checkFolder(folder, { practice, files }) {
  regular(folder, true)
  const entries = [...files.keys()]
  const expectedTop = [practice, ...entries.filter((name) => path.dirname(name) === '.')].sort()
  assert.deepEqual(fs.readdirSync(folder).sort(), expectedTop, 'Unexpected trial contents')
  const sub = path.join(folder, practice)
  regular(sub, true)
  const expectedSamples = entries
    .filter((name) => path.dirname(name) === practice)
    .map((name) => path.basename(name))
    .sort()
  assert.deepEqual(fs.readdirSync(sub).sort(), expectedSamples, 'Unexpected practice contents')
  for (const [name, data] of files) {
    const bytes = readSafe(path.join(folder, name), data.length)
    assert(bytes.equals(data), 'Trial file mismatch: ' + name)
  }
}

function stageBeta(project = root, checkOnly = false) {
  const spec = expected(project)
  const { release, target, practice, files } = spec
  regular(release, true)
  if (!checkOnly) {
    const vacant = () =>
      assert(!fs.lstatSync(target, { throwIfNoEntry: false }), 'Refusing to overwrite the trial folder')
    vacant()
    const stage = fs.mkdtempSync(path.join(release, '.trial-'))
    regular(stage, true)
    fs.mkdirSync(path.join(stage, practice))
    for (const [name, bytes] of files) fs.writeFileSync(path.join(stage, name), bytes, { flag: 'wx', flush: true })
    checkFolder(stage, spec)
    // Publish only a complete set of known files, in the same release directory.
    const base = fs.realpathSync(release)
    assert.equal(path.dirname(fs.realpathSync(stage)), base)
    assert.equal(fs.realpathSync(path.dirname(target)), base)
    vacant()
    fs.renameSync(stage, target)
  }
  checkFolder(target, spec)
  return target
}

module.exports = { stageBeta }
if (require.main === module) {
  try {
    const args = process.argv.slice(2)
    assert(
      args.length === 0 || (args.length === 1 && args[0] === '--check'),
      'Usage: node scripts/stage-beta.cjs [--check]',
    )
    console.log('Verified local trial folder:', stageBeta(root, args.length === 1))
  } catch (error) {
    console.error('Trial staging failed:', error.message)
    process.exitCode = 1
  }
}
