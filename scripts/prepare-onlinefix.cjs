// Rebuild the offline baseline from the inspected local archive; never executes its contents.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');
const source = process.argv[2];
if (!source) throw Error('Usage: node scripts/prepare-onlinefix.cjs <OnlineFix.zip>');
if (fs.statSync(source).size > 128 * 1024 * 1024) throw Error('Archive exceeds 128 MiB');
const bytes = fs.readFileSync(source);
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const sourceSha256 = hash(bytes);
if (sourceSha256 !== 'fcfb61a0238d41c061a2171a240530d347f3c50a806e480d6db3215500b0d78a') throw Error('Source differs from the inspected baseline; review it before updating this script');
const original = new AdmZip(bytes);
const files = ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll', 'steam_api64.dll', 'esl2.zip'];
const zip = new AdmZip();
const digests = {};
for (const name of files) {
  const data = original.readFile(name);
  if (!data?.length) throw Error('Missing resource: ' + name);
  zip.addFile(name, data);
  zip.getEntry(name).header.time = new Date(2025, 11, 5);
  digests[name] = hash(data);
}
const output = path.resolve(__dirname, '../resources/bundled-onlinefix');
fs.mkdirSync(output, { recursive: true });
const archive = zip.toBuffer();
fs.writeFileSync(path.join(output, 'OnlineFix.zip'), archive);
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify({
  version: '2025-12-05', sourceSha256, sha256: hash(archive), bytes: archive.length, files: digests,
}, null, 2) + '\n');
console.log(JSON.stringify({ output, bytes: archive.length, files }));
