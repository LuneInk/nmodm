// Development only. The portable app uses WebView2 and contains no Node runtime.
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const [action, ...args] = process.argv.slice(2)
const env = { ...process.env }
// Windows inherits "Path" or "PATH". Duplicates are discarded by spawnSync.
const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH'
if (env.CARGO_HOME) env[pathKey] = path.join(env.CARGO_HOME, 'bin') + path.delimiter + (env[pathKey] || '')
function run(file, params, cwd = root) {
  const p = spawnSync(file, params, { cwd, env, stdio: 'inherit', shell: false, windowsHide: true })
  if (p.error) throw p.error
  if (p.status !== 0) process.exit(p.status || 1)
}
if (action === 'test') {
  // Host integration tests verify both pinned engines even on a fresh checkout.
  run(process.execPath, ['scripts/prepare-engines.cjs'])
  run('cargo', ['test', '--workspace', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', ...args])
} else if (action === 'test-dev') {
  run(process.execPath, ['scripts/prepare-engines.cjs'])
  run('cargo', ['build', '--locked', '--manifest-path', 'src-tauri/Cargo.toml'])
  run(process.execPath, ['scripts/smoke-native.cjs', '--dev', ...args])
} else if (action === 'build' || action === 'dev') {
  run(process.execPath, ['scripts/prepare-engines.cjs'])
  run(process.execPath, [require.resolve('@tauri-apps/cli/tauri.js'), action, ...args])
} else throw Error('Use dev, build, test or test-dev')
