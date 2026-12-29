// Optional, redistributable practice data. The portable ZIP never includes it.
const path = require('node:path')
const fs = require('node:fs')
const { makeZip } = require('./package-native.cjs')
const { root, config, regular } = require('./verify-native.cjs')

function samples() {
  return ['A', 'B'].map((letter) => {
    const name = 'Nmodm 示例 ' + letter
    const entry = 'parts/nmodm-practice.txt'
    const text = Buffer.from('Nmodm practice data ' + letter + '. No game assets or code.\r\n')
    return { name, entry, text, zip: makeZip(new Map([[entry, text]])) }
  })
}

if (require.main === module) {
  const release = path.join(root, 'release')
  if (!fs.existsSync(release)) fs.mkdirSync(release)
  regular(release, true)
  const folder = path.join(release, 'Nmodm-' + config().version + '-test-data')
  fs.mkdirSync(folder)
  regular(folder, true)
  for (const { name, zip } of samples()) {
    const target = path.join(folder, name + '.zip')
    fs.writeFileSync(target, zip, { flag: 'wx' })
    console.log(target)
  }
}

module.exports = { samples }
