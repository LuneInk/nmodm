import { isJobCancellation } from '../src/shared/managerJobs'
import { describe, expect, it, vi } from 'vitest'
import { createDesktopBridge } from '../src/shared/desktopBridge'
import { GAME_DEFINITIONS } from '../src/shared/games'
import { gameAliases, needsCliRepair } from '../src/renderer/src/gameCli'
import { nativeResponse, pickedGamePath } from '../src/renderer/src/nativeResponses'

describe('native game management', () => {
  it('keeps cancelled file picks distinct from failed native validation', async () => {
    const results: unknown[] = [
      null,
      '',
      'X:\\合成游戏\\eldenring.exe',
      { success: false, error: 'Select eldenring.exe' },
    ]
    const bridge = createDesktopBridge(
      {
        invoke: async (key, ...args) => nativeResponse(key, args, results.shift()),
        on: vi.fn(),
        off: vi.fn(),
        send: vi.fn(),
      },
      () => '',
    )
    expect(await bridge.browseGameInstallation('elden-ring')).toBeNull()
    expect(await bridge.browseGamePath()).toBeNull()
    expect(await bridge.browseGameInstallation('elden-ring')).toBe('X:\\合成游戏\\eldenring.exe')
    await expect(bridge.browseGameInstallation('elden-ring')).rejects.toThrow('Select eldenring.exe')
    expect(() => pickedGamePath({ message: 'Select the correct game' })).toThrow('Select the correct game')
    expect(() => pickedGamePath(['wrong'])).toThrow('Invalid response')
  })

  it.each([
    'games:browse',
    'config:browse-game-path',
    'config:get-game-path',
    'app:version',
    'i18n:get-language',
    'quick-launch:get-params',
    'mods:preview-config',
    'config:get-game-info',
    'me3:get-status',
    'easytier-tool:get-status',
    'me3:get-latest',
    'easytier-tool:get-latest',
  ])('%s rejects a native error without losing the error message', (name) => {
    expect(() => nativeResponse(name, [], { success: false, error: 'Simulated failure' })).toThrow('Simulated failure')
  })

  it('validates nested preview, flag and install results but preserves structured failures', () => {
    const error = { success: false, error: 'Synthetic profile error' }
    const preview = ['elden-ring', 'mods:preview-config', []]
    expect(() => nativeResponse('games:invoke', preview, error)).toThrow(error.error)
    expect(nativeResponse('games:invoke', preview, { content: '' })).toEqual({ content: '' })
    expect(() => nativeResponse('quick-launch:get-params', [], { params: ['ok', false] })).toThrow()
    expect(nativeResponse('quick-launch:get-params', [], { params: [] })).toEqual({ params: [] })
    expect(() => nativeResponse('config:get-game-info', [], { gamePathValid: 'false' })).toThrow()
    const warning = { error: 'Re-select custom engine', fullInstalled: false, portableInstalled: true }
    expect(nativeResponse('me3:get-status', [], warning)).toBe(warning)
    expect(nativeResponse('games:invoke', ['elden-ring', 'game:catalog', []], error)).toBe(error)
    const status = { ...error, running: null }
    expect(nativeResponse('easytier:get-status', [], status)).toBe(status)
  })

  it('limits each base to its own aliases and offers repair for an older mismatched record', () => {
    for (const game of GAME_DEFINITIONS) {
      expect(gameAliases[game.id][0]).toBe(game.cliId)
      for (const entry of GAME_DEFINITIONS) {
        for (const cli of gameAliases[entry.id]) {
          expect(needsCliRepair(game.id, cli.toUpperCase())).toBe(entry.id !== game.id)
        }
      }
      expect(needsCliRepair(game.id, 'legacy-unsupported')).toBe(true)
    }
  })
})

describe('native job feedback', () => {
  it('silences only cancellation responses from the host', () => {
    for (const message of ['Cancelled / 已取消', 'Cancelled', '已取消']) {
      expect(isJobCancellation(new Error(message))).toBe(true)
    }
    for (const message of [
      'Connection aborted',
      'Aborted with a rollback failure',
      'Missing archive: Cancelled_Content.zip',
      '已取消，备份未能恢复',
    ]) {
      expect(isJobCancellation(new Error(message))).toBe(false)
    }
  })
})
