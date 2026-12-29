import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const legacyMetadata = JSON.parse(
  readFileSync(new URL('../scripts/legacy-package-metadata.json', import.meta.url), 'utf8'),
)

describe('Archived Electron distribution', () => {
  it('builds only an x64 portable artifact', () => {
    expect(legacyMetadata.build.win.target).toEqual([{ target: 'portable', arch: ['x64'] }])
    expect(legacyMetadata.build.nsis).toBeUndefined()
    expect(legacyMetadata.build.win.artifactName).toBe('Nmodm-${version}-x64-portable.${ext}')
  })
})

describe('Windows native distribution', () => {
  it('ships a verified portable Tauri x64 build with a consistent version', () => {
    const tauri = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
    const cargo = readFileSync(new URL('../src-tauri/Cargo.toml', import.meta.url), 'utf8')
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
    const notice = readFileSync(new URL('../docs/NATIVE-NOTICE.txt', import.meta.url), 'utf8')
    const rustLock = readFileSync(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(lock.version).toBe(tauri.version)
    expect(lock.packages[''].version).toBe(tauri.version)
    expect(notice.split('\n')[0]).toContain('Nmodm ' + tauri.version + ' · Windows x64')
    expect(rustLock).toContain('name = "nmodm"\nversion = "' + tauri.version + '"')
    expect(packageJson.version).toBe(tauri.version)
    expect(cargo).toContain('version = "' + tauri.version + '"')
    expect(packageJson.scripts.build).toBe('npm run build:native')
    expect(packageJson.scripts.pack).toBe(
      'node scripts/package-native.cjs --check-output && npm run build && node scripts/package-native.cjs',
    )
    expect(packageJson.devDependencies['electron-builder']).toBeUndefined()
    expect(packageJson.scripts.dist).toBe('npm run pack && npm run verify:portable')
    expect(packageJson.scripts['verify:portable']).toBe('node scripts/verify-native.cjs')
    expect(tauri.bundle.active).toBe(false)
    expect(packageJson.build).toBeUndefined()
  })
})
