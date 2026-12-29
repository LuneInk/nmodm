import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDesktopBridge, type Transport } from '../src/shared/desktopBridge'
import { GAME_CHANNELS } from '../src/shared/gameApi'
import contract from './fixtures/desktop-parity.json'

// The baseline was captured from 1.3.0-beta.2 before the migration. Keep it
// independent of today's bridge so that deleting both ends cannot hide a loss.
function recorder() {
  const calls: unknown[][] = []
  const messages: string[] = []
  const subscriptions = new Map<string, Parameters<Transport['on']>[1]>()
  const removed: string[] = []
  const api = createDesktopBridge({
    async invoke(name, ...args) { calls.push([name, ...args]) },
    send(name) { messages.push(name) },
    on(name, callback) {
      expect(subscriptions.has(name)).toBe(false)
      subscriptions.set(name, callback)
    },
    off(name, callback) {
      expect(callback).toBe(subscriptions.get(name))
      subscriptions.delete(name)
      removed.push(name)
    },
  }, () => 'fixture')
  return { api, calls, messages, subscriptions, removed }
}

describe('1.3 desktop contracts', () => {
  it('accounts for handlers registered in Electron even if the old preload never exposed them', () => {
    const source = readFileSync('src/main/ipcHandlers.ts', 'utf8')
    const handlers = [...source.matchAll(/\bhandle\s*\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    const legacy = [...contract.invoke, ...contract.promotedFromHost, ...contract.legacyHostOnly]
    expect(new Set(legacy).size).toBe(104)
    expect(handlers.sort()).toEqual(legacy.sort())
    expect(contract.promotedFromHost).toEqual(['system:get-running-processes'])
  })

  it('retains bridge methods, scoped operations and removable event listeners', async () => {
    const { api, calls, messages, subscriptions, removed } = recorder()
    for (const [key, method] of Object.entries(api)) {
      if (key === 'pathForDrop') continue
      const result = await (method as () => unknown)()
      if (typeof result === 'function') result()
    }
    expect(calls.map(([name]) => name).sort()).toEqual(
      [...contract.invoke, ...contract.promotedFromHost, ...contract.nativeAdditions].sort(),
    )
    expect(messages.sort()).toEqual([...contract.send].sort())
    expect(removed.sort()).toEqual([...contract.on].sort())
    expect(subscriptions.size).toBe(0)
    expect([...GAME_CHANNELS].sort()).toEqual([...contract.game].sort())
  })

  it('preserves the older argument lists and forwards review tokens only when supplied', async () => {
    const { api, calls } = recorder()
    const backup = { backupPath: 'C:\\fixture', keepCount: 5, autoBackupEnabled: false }
    const settings = { forceUnlockDeepNight: false, bypassOnlineCheck: false, forceDeepNight: { enable: false, level: 1 } }
    const flags = ['-d']
    const version = 'a'.repeat(64)
    await api.saveLaunchParams(flags)
    await api.saveLaunchParams(flags, version)
    await api.saveBackupConfig(backup)
    await api.saveBackupConfig(backup, version)
    await api.repairBackupConfig(version)
    await api.nighterSaveConfig(settings)
    await api.nighterSaveConfig(settings, version)
    await api.nighterResetConfig()
    await api.nighterResetConfig(version)
    await api.restoreBackup('snapshot', backup.backupPath, version)
    await api.deleteBackup('snapshot', version)
    await api.downloadSeamlessUpdate()
    await api.downloadSeamlessUpdate('approval')
    await api.launchPreset('one', version)
    await api.invokeGame('ds3', 'game:presets-launch', ['two', version])
    await api.getRunningProcesses()
    await api.cleanupProcesses()
    await api.cleanupProcesses('ds3', 'run')
    await api.runMe3Installer('choice')
    await api.cancelMe3Installer('choice')
    expect(calls).toEqual([
      ['quick-launch:save-params', flags],
      ['quick-launch:save-params', flags, version],
      ['misc:save-backup-config', backup],
      ['misc:save-backup-config', backup, version],
      ['misc:repair-backup-config', version],
      ['nighter:save-config', settings],
      ['nighter:save-config', settings, version],
      ['nighter:reset-config'],
      ['nighter:reset-config', version],
      ['misc:restore-backup', 'snapshot', backup.backupPath, version],
      ['misc:delete-backup', 'snapshot', version],
      ['misc:download-seamless-update'],
      ['misc:download-seamless-update', 'approval'],
      ['quick-launch:launch-preset', 'one', version],
      ['games:invoke', 'ds3', 'game:presets-launch', ['two', version]],
      ['system:get-running-processes'],
      ['system:cleanup-processes'],
      ['system:cleanup-processes', 'ds3', 'run'],
      ['me3:run-installer', 'choice'],
      ['me3:cancel-installer', 'choice'],
    ])
  })

  // A routing inventory, separate from tests that exercise the actual Rust
  // commands. Do not count a string match as a functional test.
  it('keeps the Rust routing inventory and explicit exclusions in sync', () => {
    const rust = (module: string) => readFileSync(join('src-tauri', module + '.rs'), 'utf8')
    const host = rust('src/host')
    const library = rust('src/library') + rust('crates/community/src/lib')
    const routes = [
      host, library, rust('src/lib'), rust('src/events'), rust('crates/rooms/src/lib'),
      rust('crates/rooms/src/runtime'), rust('crates/tools/src/lib'), rust('crates/tools/src/download'),
    ].join('\n')
    const missing = (names: string[], source: string) => names.filter(name => !source.includes(JSON.stringify(name)))
    expect(missing(contract.invoke, routes)).toEqual(contract.legacyOnly)
    expect(missing(contract.legacyHostOnly, routes)).toEqual(contract.legacyHostOnly)
    expect(missing([...contract.send, ...contract.on, ...contract.promotedFromHost, ...contract.nativeAdditions], routes))
      .toEqual([])
    expect(missing(contract.manager, host)).toEqual([])
    expect(missing(contract.library, library)).toEqual([])
    for (const name of contract.game) {
      const parts = /^game:(profiles|presets)-(.+)$/.exec(name)
      if (!parts || name === 'game:presets-launch') {
        expect(host).toContain(JSON.stringify(name))
        continue
      }
      expect(host).toContain('strip_prefix("game:' + parts[1] + '-")')
      expect(rust('src/' + parts[1])).toContain(JSON.stringify(parts[2]))
    }
    expect(contract.explicitlyUnavailable).toEqual(['misc:convert-save'])
    for (const ch of contract.legacyOnly) expect(contract.invoke).toContain(ch)
  })
})

function translations(value: unknown, path = '', result: Record<string, string[]> = {}) {
  if (typeof value === 'string') result[path] = (value.match(/\{\{[^{}]+\}\}/g) || []).sort()
  else for (const [name, child] of Object.entries(value as object)) translations(child, path + '.' + name, result)
  return result
}

it('keeps Chinese and English page keys and interpolation variables aligned', () => {
  const locale = (language: string) => join('src/renderer/src/i18n/locales', language)
  const files = readdirSync(locale('en_US')).filter(name => name.endsWith('.json')).sort()
  expect(readdirSync(locale('zh_CN')).filter(name => name.endsWith('.json')).sort()).toEqual(files)
  for (const name of files) {
    const keys = (language: string) => translations(JSON.parse(readFileSync(join(locale(language), name), 'utf8')))
    expect(keys('zh_CN'), name).toEqual(keys('en_US'))
  }
})
