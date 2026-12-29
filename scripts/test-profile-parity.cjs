// Exercise the shipping Rust implementation against the old TypeScript modules.
// Both runners share a disposable portable root. No Electron process, registry,
// account, installed game, network request or graphical window is required.
const { build } = require('esbuild')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const repo = path.resolve(__dirname, '..')

async function main() {
  const temporary = fs.realpathSync.native(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temporary, 'nmodm-profile-parity-'))
  const nonce = randomUUID()
  const runner = path.join(root, 'fixture.cjs')
  const marker = path.join(root, 'owner')
  fs.writeFileSync(marker, nonce, { flag: 'wx' })
  const env = {
    ...process.env,
    NMODM_PARITY_FIXTURES: root,
    NMODM_PARITY_TOKEN: nonce,
    PORTABLE_EXECUTABLE_DIR: path.join(root, 'portable'),
    NODE_PATH: path.join(repo, 'node_modules'),
  }
  delete env.NODE_OPTIONS
  delete env.NMODM_TEST_ABORT
  delete env.NMODM_TX_TEST
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH'
  if (env.CARGO_HOME) env[pathKey] = path.join(env.CARGO_HOME, 'bin') + path.delimiter + (env[pathKey] || '')
  const run = (file, args, cwd) => {
    const result = spawnSync(file, args, { cwd, env, stdio: 'inherit', windowsHide: true, shell: false })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(file + ' exited with ' + result.status)
  }
  try {
    await build({
      entryPoints: [path.join(__dirname, 'fixtures', 'profile-parity.ts')],
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      bundle: true,
      packages: 'external',
      outfile: runner,
      plugins: [
        {
          name: 'isolated-desktop-paths',
          setup(api) {
            // Only desktop location and drive enumeration are substituted. The
            // actual profile, dependency, inventory, conflict and file I/O code runs.
            api.onResolve({ filter: /^(electron|\.\/windowsLocalDrives)$/ }, ({ path }) => ({
              path,
              namespace: 'desktop-path',
            }))
            api.onLoad({ filter: /.*/, namespace: 'desktop-path' }, ({ path: module }) => ({
              contents:
                module === 'electron'
                  ? `
              const dir = process.env.PORTABLE_EXECUTABLE_DIR
              export const app = { isPackaged: true, getAppPath: () => dir,
                getPath(key) { if (key !== 'exe') throw Error('Unexpected desktop access: ' + key)
                  return dir + '/fixture.exe' } }
              const forbidden = new Proxy({}, { get() { throw Error('Desktop service accessed by pure fixture') } })
              export const shell = forbidden
              export const safeStorage = forbidden
            `
                  : `
              import path from 'node:path'
              export const localDriveRoots = async () => new Set([path.parse(process.env.PORTABLE_EXECUTABLE_DIR).root.toLowerCase()])
            `,
              loader: 'js',
            }))
          },
        },
      ],
    })
    run(process.execPath, [runner, 'generate'], root)
    run(
      'cargo',
      [
        'test',
        '--locked',
        '--manifest-path',
        'src-tauri/Cargo.toml',
        '--lib',
        'parity::cross_language',
        '--',
        '--ignored',
        '--exact',
        '--nocapture',
      ],
      repo,
    )
    if (!fs.existsSync(path.join(root, 'rust.json'))) {
      throw new Error('The Rust parity test did not produce results. Check cfg(test) mod parity.')
    }
    run(process.execPath, [runner, 'verify'], root)
    env.PORTABLE_EXECUTABLE_DIR = path.join(root, 'rollback')
    run(process.execPath, [runner, 'rollback'], root)
  } finally {
    if (
      path.dirname(root) !== temporary ||
      !path.basename(root).startsWith('nmodm-profile-parity-') ||
      fs.realpathSync.native(root) !== root ||
      fs.lstatSync(root).isSymbolicLink() ||
      fs.readFileSync(marker, 'utf8') !== nonce
    ) {
      throw new Error('Parity temporary root changed, preserving files')
    }
    fs.rmSync(root, { recursive: true, force: false, maxRetries: 4 })
  }
}
main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
