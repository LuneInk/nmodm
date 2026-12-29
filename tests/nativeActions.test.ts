import { isValidElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDesktopBridge } from '../src/shared/desktopBridge'
import { notifyLaunch } from '../src/renderer/src/hooks/useLaunch'
import type { DiagnosticReport } from '../src/shared/diagnostics'
import type { VaultPreview, VaultRequest } from '../src/shared/vault'
import InstallReview from '../src/renderer/src/components/vault/InstallReview'
import VaultPanel from '../src/renderer/src/components/vault/VaultPanel'
import MiscPage from '../src/renderer/src/pages/MiscPage'
import VirtualLanPage from '../src/renderer/src/pages/VirtualLanPage'
import NightLaunchOptions from '../src/renderer/src/components/NightLaunchOptions'
import NightSettings from '../src/renderer/src/components/NightSettings'
import { Preflight } from '../src/renderer/src/components/diagnostics/Preflight'
import { Manifests } from '../src/renderer/src/components/diagnostics/Manifests'
import { Troubleshoot } from '../src/renderer/src/components/diagnostics/Troubleshoot'

// Invoke the pages' own event handlers without a browser, real OS dialogs,
// an actual clipboard, a subprocess or network access. Re-render on demand.
const harness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<() => void | (() => void)>,
  cleanups: [] as Array<() => void>,
  ask: vi.fn(),
  toast: vi.fn(),
  fail: vi.fn(),
  guard: vi.fn(),
}))
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState(initial: unknown) {
    const index = harness.cursor++
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === 'function' ? initial() : initial
    return [
      harness.slots[index],
      (value: unknown) => {
        harness.slots[index] = typeof value === 'function' ? value(harness.slots[index]) : value
      },
    ]
  },
  useEffect(effect: () => void | (() => void)) {
    harness.effects.push(effect)
  },
  useMemo: (get: () => unknown) => get(),
  useRef: (current: unknown) => ({ current }),
}))
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'en_US' },
    t: (key: string, params?: unknown) =>
      params && typeof params === 'object' && Object.keys(params).length ? key + JSON.stringify(params) : key,
  }),
}))
vi.mock('../src/renderer/src/components/UI', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/components/UI')>()),
  useUI: () => harness,
}))
vi.mock('../src/renderer/src/hooks/useManager', () => ({
  useLeaveGuard: (dirty: boolean) => harness.guard(dirty),
  useOperation: () => ({
    busy: false,
    run: async (action: () => Promise<unknown>) => {
      try {
        return await action()
      } catch (error) {
        harness.fail(error)
      }
    },
  }),
}))

type Props = Record<string, any>
function collect(tree: ReactNode, result: Props[] = []): Props[] {
  if (Array.isArray(tree)) tree.forEach((child) => collect(child, result))
  if (isValidElement<Props>(tree)) {
    result.push(tree.props)
    collect(tree.props.children, result)
    collect(tree.props.action, result)
    collect(tree.props.footer, result)
  }
  return result
}

const turn = () => new Promise<void>((done) => setImmediate(done))
async function mount(page: () => ReactNode, api: Record<string, unknown>) {
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {},
    electronAPI: api,
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
  })
  const render = () => {
    harness.cursor = 0
    harness.effects.length = 0
    return collect(page())
  }
  render()
  for (const effect of harness.effects) {
    const cleanup = effect()
    if (cleanup) harness.cleanups.push(cleanup)
  }
  await turn()
  const find = (value: string) => {
    const items = render()
    const item =
      items.find((p) => p['aria-label'] === value || p.label === value) ?? items.find((p) => p.children === value)
    if (!item) throw Error('Missing control ' + value)
    return item
  }
  const click = async (value: string) => {
    const item = find(value)
    expect(item.disabled).toBeFalsy()
    await item.onClick()
    await turn()
  }
  return { render, find, click }
}
beforeEach(() => {
  harness.slots.length = 0
  harness.ask.mockReset().mockResolvedValue(false)
  vi.clearAllMocks()
})
afterEach(() => {
  for (const cleanup of harness.cleanups.splice(0)) cleanup()
  vi.unstubAllGlobals()
})

const saveDir = 'D:/Fixture/空 格 🎮/' + 'long path '.repeat(20) + 'slot'

it('requires confirmation for obsolete flags and rejects changes to stale snapshots', async () => {
  const api = {
    getLaunchParams: vi.fn(async () => ({ params: [] as string[], version: 'a'.repeat(64), legacyOptions: true })),
    saveLaunchParams: vi.fn(async () => ({ success: false, error: 'External edit' })),
  }
  const { find } = await mount(() => NightLaunchOptions({}), api)
  find('showLogos').onChange(true)
  await turn()
  expect(harness.ask).toHaveBeenCalledWith(expect.objectContaining({ danger: true }))
  expect(api.saveLaunchParams).not.toHaveBeenCalled()
  expect(find('showLogos').checked).toBe(false)
  harness.ask.mockResolvedValueOnce(true)
  find('showLogos').onChange(true)
  await turn()
  expect(api.saveLaunchParams).toHaveBeenCalledWith(['--show-logos'], 'a'.repeat(64))
  expect(find('showLogos').checked).toBe(false)
  expect(find('showLogos').disabled).toBe(true)
  expect(find('External edit')).toBeDefined()
  expect(find('refresh')).toBeDefined()
})

it('saves an explicit empty selection and chains versions for successive Nightreign switches', async () => {
  const api = {
    getLaunchParams: vi.fn(async () => ({ params: ['-d'], version: 'a'.repeat(64) })),
    saveLaunchParams: vi.fn(async () => ({ success: true, version: 'b'.repeat(64) })),
  }
  const { find } = await mount(() => NightLaunchOptions({}), api)
  expect(find('diagnostics').checked).toBe(true)
  find('diagnostics').onChange(false)
  await turn()
  expect(api.saveLaunchParams).toHaveBeenCalledWith([], 'a'.repeat(64))
  expect(find('diagnostics').checked).toBe(false)
  find('diagnostics').onChange(true)
  await turn()
  expect(api.saveLaunchParams).toHaveBeenLastCalledWith(['-d'], 'b'.repeat(64))
  expect(harness.fail).not.toHaveBeenCalled()
})

it('resets the shared defaults from the presets dialog only after saving', async () => {
  const api = {
    getLaunchParams: vi.fn(async () => ({ params: ['-d', '--show-logos'], version: 'a'.repeat(64) })),
    saveLaunchParams: vi.fn(async () => ({ success: true, version: 'b'.repeat(64) })),
  }
  const onClose = vi.fn()
  const { find, click } = await mount(
    () =>
      NightSettings({
        mode: 'params',
        onClose,
        onBusyChange: vi.fn(),
      }),
    api,
  )
  expect(find('diagnostics_desc').checked).toBe(true)
  expect(find('show_logos_desc').checked).toBe(true)
  await click('reset')
  expect(find('diagnostics_desc').checked).toBe(false)
  expect(find('show_logos_desc').checked).toBe(false)
  expect(api.saveLaunchParams).not.toHaveBeenCalled()
  await click('save')
  expect(api.saveLaunchParams).toHaveBeenCalledWith([], 'a'.repeat(64))
  expect(onClose).toHaveBeenCalledOnce()
  expect(harness.fail).not.toHaveBeenCalled()
})

const report: DiagnosticReport = {
  ok: true,
  engine: 'me3',
  externalPack: false,
  issues: [],
  regulations: [],
  save: null,
  canCompare: true,
  canBisect: true,
  graph: { nodes: [], edges: [] },
  errors: 0,
  warnings: 0,
}
const digest = 'a'.repeat(64)
const diagnostic = {
  report,
  busy: false,
  t: (_zh: string, en: string) => en,
  run: async (action: () => Promise<void>) => {
    try {
      await action()
    } catch (e) {
      harness.fail(e)
    }
  },
}

it('shows launch and retention feedback together without overwriting the warning', () => {
  const toast = vi.fn()
  notifyLaunch({ toast }, 'Submitted', 'Backup kept\nHistory unavailable')
  expect(toast).toHaveBeenCalledExactlyOnceWith('Submitted · Backup kept · History unavailable', 'warn')
  toast.mockClear()
  notifyLaunch({ toast }, 'Submitted')
  expect(toast).toHaveBeenCalledExactlyOnceWith('Submitted')
})

describe('install and version controls', () => {
  const preview: VaultPreview = {
    source: 'C:/Fixture/list.zip',
    name: 'Mod-list-01234567',
    suggestedName: true,
    revision: 'reviewed',
    version: '1',
    kind: 'folder',
    files: 3,
    bytes: 10,
    replaces: false,
    dlls: [],
    configs: [],
    references: [],
    variant: '',
    variants: [],
    merge: false,
    remembered: false,
    conflictingRegulations: ['Easy/regulation.bin', 'Hard/regulation.bin'],
    enableRevision: 'stale',
    enableProfile: 'Test',
  }

  it('keeps both branch paths visible and never enables an ambiguous install', async () => {
    const reply = vi.fn()
    const { render, find, click } = await mount(() => InstallReview({ preview, reply, busy: false }), {})
    expect(find('lib.suggestedName')).toBeDefined()
    expect(find('Easy/regulation.bin\nHard/regulation.bin')).toBeDefined()
    expect(render().some((p) => p.className === 'install-activation')).toBe(false)
    await click('Install')
    expect(reply).toHaveBeenCalledOnce()
    const [answer, decision] = reply.mock.calls[0]
    expect(answer).toBe(0)
    expect(decision).toMatchObject({ name: preview.name, revision: preview.revision })
    expect(decision).not.toHaveProperty('enableRevision')
  })

  it('requires a refreshed preview for a renamed destination and allows cancellation', async () => {
    const reply = vi.fn()
    const { render, click } = await mount(() => InstallReview({ preview, reply, busy: false }), {})
    render()
      .find((p) => p.maxLength === 140)!
      .onChange({ target: { value: ' Other ' } })
    expect(render().some((p) => p.children === 'Install')).toBe(false)
    await click('Update preview')
    expect(reply.mock.calls[0][0]).toBe(1)
    expect(reply.mock.calls[0][1]).toMatchObject({ name: 'Other', revision: preview.revision })
    await click('cancel')
    expect(reply.mock.calls[1]).toEqual([-1])
  })

  it.each([true, false])(
    'checks the impact and warns before and after version changes (installed %s)',
    async (installed) => {
      const item = { name: 'Hero', date: 0, kind: 'folder', version: '1' }
      const request = vi.fn(async (req: VaultRequest) => {
        if (req.action === 'list')
          return {
            revision: 'catalog',
            rules: [],
            recovered: [],
            installed: installed ? [item] : [],
            backups: [{ ...item, id: 'v1', multipleRegulations: true }],
          }
        if (req.action === 'impact') return { revision: 'impact', references: ['Test'], active: false }
        return true
      })
      const onChanged = vi.fn()
      const { click } = await mount(() => VaultPanel({ request, onChanged, initialName: item.name, scoped: true }), {})
      const button = installed ? 'Switch' : 'Restore'
      await click(button)
      expect(harness.ask.mock.calls[0][0].detail).toContain('lib.versionRules')
      expect(request.mock.calls.map(([req]) => req.action)).toEqual(['list', 'impact'])
      expect(onChanged).not.toHaveBeenCalled()
      harness.ask.mockResolvedValueOnce(true)
      await click(button)
      expect(request.mock.calls.map(([req]) => req.action)).toEqual(['list', 'impact', 'impact', 'switch'])
      expect(request).toHaveBeenLastCalledWith({
        action: 'switch',
        name: item.name,
        id: 'v1',
        revision: 'catalog',
        impactRevision: 'impact',
      })
      expect(harness.toast).toHaveBeenCalledWith(expect.stringContaining('lib.versionRules'), 'warn')
      expect(onChanged).toHaveBeenCalledOnce()
      expect(harness.fail).not.toHaveBeenCalled()
    },
  )
})

describe('diagnostic controls', () => {
  it('can return to preflight when diagnostics are blocked and browser storage is unavailable', async () => {
    // Avoid reading Node's process-wide Web Storage in this simulated window.
    vi.stubGlobal('localStorage', {
      getItem() {
        throw new DOMException('Storage unavailable', 'SecurityError')
      },
    })
    const onCheck = vi.fn()
    const invoke = vi.fn()
    const blocked = { ...report, ok: false, canCompare: false, canBisect: false }
    const props = { ...diagnostic, report: blocked, invoke, onCheck }
    const checks = await mount(() => Manifests(props), {})
    await checks.click('View preflight')
    harness.slots.length = 0
    const trials = await mount(() => Troubleshoot({ ...props, gameId: 'nightreign', profileId: 'default' }), {})
    await trials.click('View preflight')
    expect(onCheck).toHaveBeenCalledTimes(2)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('activates only actionable repair links', async () => {
    const onFix = vi.fn()
    const issues = (['mods', 'profiles', 'backup', 'engines', 'launch', 'none'] as const).map((target) => ({
      target,
      severity: 'warning' as const,
      code: target,
      zh: '提示',
      en: 'Warning',
    }))
    const { render, click } = await mount(() => Preflight({ ...diagnostic, onFix, report: { ...report, issues } }), {})
    const labels = ['Manage mods', 'Profiles', 'Backups', 'Engines', 'Game options']
    for (const label of labels) await click(label)
    expect(onFix.mock.calls.flat()).toEqual(['mods', 'profiles', 'backup', 'engines', 'launch'])
    expect(render().filter((p) => p.onClick)).toHaveLength(5)
  })

  it('provides copyable JSON and refuses oversize files before reading them', async () => {
    const invoke = vi.fn(async () => ({
      schema: 'nmodm-session-v1',
      game: 'ds3',
      engine: 'me3',
      gameVersion: null,
      engineVersion: null,
      entries: [],
      flags: digest,
      checksum: digest,
      privatePath: 'never-shared',
    }))
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: vi.fn(async () => {
          throw Error('denied')
        }),
      },
    })
    const { render, find, click } = await mount(() => Manifests({ ...diagnostic, invoke }), {})
    await click('Generate')
    await click('Copy manifest')
    const text = find('Your manifest text')
    expect(text.readOnly).toBe(true)
    expect(text.value).not.toContain('never-shared')
    const input = render().find((p) => p.type === 'file')!
    const read = vi.fn()
    input.onChange({ target: { files: [{ size: 2 * 1024 * 1024 + 1, text: read }], value: '' } })
    await turn()
    expect(read).not.toHaveBeenCalled()
    expect(find('Compare').disabled).toBe(true)
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('requires confirmation before requesting a trial and persists no file names', async () => {
    const storage = { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() }
    vi.stubGlobal('localStorage', storage)
    const onTrial = vi.fn(async () => {})
    const selection = { fingerprint: digest, answers: [], packages: ['private-package'], natives: [] }
    const invoke = vi.fn(async () => ({
      stage: 'test',
      groups: [[0]],
      nodes: [{ title: 'private-package', kind: 'package' }],
      selected: [0],
      candidates: [0],
      answers: [],
      fingerprint: digest,
      selection,
    }))
    const { click } = await mount(
      () =>
        Troubleshoot({
          ...diagnostic,
          gameId: 'sekiro',
          profileId: 'default',
          onTrial,
          invoke,
        }),
      {},
    )
    await click('Create test groups')
    expect(JSON.parse(storage.setItem.mock.calls[0][1])).toEqual({ fingerprint: digest, answers: [] })
    await click('Launch subset')
    expect(onTrial).not.toHaveBeenCalled()
    harness.ask.mockResolvedValueOnce(true)
    await click('Launch subset')
    expect(onTrial).toHaveBeenCalledWith(selection)
    await click('End session')
    expect(storage.removeItem).toHaveBeenCalledWith('nmodm.trial.v1.sekiro.default')
  })
})

function saveApi() {
  const config = { backupPath: saveDir, autoBackupEnabled: true, keepCount: 7 }
  return {
    loadBackupConfig: vi.fn(async () => ({ success: true, config })),
    listBackups: vi.fn(async () => ({ success: true, backups: ['当前.zip'] })),
    browseBackupDir: vi.fn(
      async (): Promise<{ success: true; path: string | null }> => ({ success: true, path: null }),
    ),
    saveBackupConfig: vi.fn(async () => ({ success: true })),
    deleteBackup: vi.fn(async () => ({ success: true })),
    restoreBackup: vi.fn(async () => ({ success: true, recoveryPath: saveDir + '_backup', message: 'ok' })),
    onBackupProgress: vi.fn(() => vi.fn()),
  }
}

describe('save actions', () => {
  it('preserves the selected path on cancel, supports keyboard copy and clears auto backup only when saved', async () => {
    const api = saveApi()
    const { find, click } = await mount(MiscPage, api)
    const field = find('saves.folder')
    expect(field.readOnly).toBe(true)
    expect(field.title).toBe(saveDir)
    const select = vi.fn()
    field.onFocus({ currentTarget: { select } })
    expect(select).toHaveBeenCalledOnce()
    field.onChange({ target: { value: 'untrusted' } })
    await click('browse')
    expect(find('saves.folder').value).toBe(saveDir)
    expect(find('saves.persist').disabled).toBe(true)
    expect(harness.fail).not.toHaveBeenCalled()
    await click('misc_page:clear_source')
    expect(find('saves.restore').disabled).toBe(true)
    expect(find('saves.auto').checked).toBe(false)
    expect(find('misc_page:auto_disable_pending')).toBeDefined()
    expect(api.saveBackupConfig).not.toHaveBeenCalled()
    await click('discard')
    expect(find('saves.folder').value).toBe(saveDir)
    expect(find('saves.auto').checked).toBe(true)
    await click('misc_page:clear_source')
    await click('saves.persist')
    expect(api.saveBackupConfig).toHaveBeenCalledWith({ backupPath: '', autoBackupEnabled: false, keepCount: 7 })
  })

  it('previews the actual restore target, honors two cancellations and shows the retained original', async () => {
    const api = saveApi()
    const { find, click } = await mount(MiscPage, api)
    const updated = saveDir + ' [2]'
    api.browseBackupDir.mockResolvedValueOnce({ success: true, path: updated })
    await click('browse')
    await click('saves.restore')
    expect(harness.ask.mock.calls[0][0].detail).toContain(updated)
    expect(api.restoreBackup).not.toHaveBeenCalled()
    await click('delete · 当前.zip')
    expect(api.deleteBackup).not.toHaveBeenCalled()
    harness.ask.mockResolvedValueOnce(true)
    await click('saves.restore')
    expect(api.restoreBackup).toHaveBeenCalledWith('当前.zip', updated)
    expect(find(saveDir + '_backup')).toBeDefined()
    expect(api.saveBackupConfig).not.toHaveBeenCalled()
  })
})

function roomApi(installed = false) {
  const room = { networkName: 'Fixture', networkSecret: 'synthetic-value' }
  return {
    getEasyTierStatus: vi.fn(async () => ({ running: false })),
    getEasyTierInstallStatus: vi.fn(async () => ({ installed, version: null })),
    loadEasyTierConfig: vi.fn(async () => ({ config: room })),
    easytierListRooms: vi.fn(async () => ({ success: true, rooms: [room] })),
    easytierShareRoom: vi.fn(async () => ({ success: true, code: 'ESR://fake' })),
    easytierDeleteRoom: vi.fn(async () => ({ success: true })),
    easytierJoinRoom: vi.fn(async () => ({ success: true })),
    easytierPingServer: vi.fn(),
    onEasyTierStatusChanged: vi.fn(() => vi.fn()),
    onEasyTierLog: vi.fn((_listener: (line: string) => void) => vi.fn()),
  }
}

describe('room consent and privacy', () => {
  for (const installed of [true, false]) {
    it('cancels cleanly and sends only the confirmed launch choice, installed=' + installed, async () => {
      const api = roomApi(installed)
      const { find, click } = await mount(VirtualLanPage, api)
      find('page_title').onChange('join')
      find('room_code').onChange({ target: { value: ' ESR://fake ' } })
      find('player_name').onChange({ target: { value: ' fixture ' } })
      const action = installed ? 'join_btn' : 'native.importOnly'
      await click(action)
      expect(api.easytierJoinRoom).not.toHaveBeenCalled()
      expect(harness.ask.mock.calls[0][0].detail).toBe(installed ? 'native.joinDetail' : 'native.importDetail')
      expect(find('room_code').value).toBe(' ESR://fake ')
      harness.ask.mockResolvedValueOnce(true)
      await click(action)
      expect(api.easytierJoinRoom).toHaveBeenCalledWith('ESR://fake', 'fixture', installed)
      expect(api.easytierPingServer).not.toHaveBeenCalled()
      expect(harness.fail).not.toHaveBeenCalled()
    })
  }

  it('keeps the code in a dismissible copy field only after confirmation and clipboard failure', async () => {
    const api = roomApi()
    const writeText = vi.fn(async () => {
      throw Error('denied')
    })
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const { find, click, render } = await mount(VirtualLanPage, api)
    await click('delete')
    await click('share')
    expect(api.easytierDeleteRoom).not.toHaveBeenCalled()
    expect(api.easytierShareRoom).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
    harness.ask.mockResolvedValueOnce(true)
    await click('share')
    expect(writeText).toHaveBeenCalledWith('ESR://fake')
    const field = find('room_code')
    expect(field.readOnly).toBe(true)
    expect(field.value).toBe('ESR://fake')
    const select = vi.fn()
    field.onFocus({ currentTarget: { select } })
    expect(select).toHaveBeenCalledOnce()
    await click('desk:close')
    expect(render().some((p) => p.value === 'ESR://fake')).toBe(false)
    expect(JSON.stringify(harness.toast.mock.calls)).not.toContain('ESR://fake')
  })

  it('recovers after a failed initialization and never logs raw IPC exceptions or process lines', async () => {
    const api = roomApi(true)
    api.loadEasyTierConfig.mockRejectedValueOnce(Error('synthetic-value'))
    const { render, find, click } = await mount(VirtualLanPage, api)
    expect(find('start_btn').disabled).toBe(true)
    api.onEasyTierLog.mock.calls[0][0]('ESR://fake')
    await click('refresh')
    expect(api.loadEasyTierConfig).toHaveBeenCalledTimes(2)
    expect(find('start_btn').disabled).toBe(false)
    const messages = JSON.stringify([
      harness.toast.mock.calls,
      render().map((p) => (typeof p.children === 'string' ? p.children : '')),
    ])
    expect(messages).not.toMatch(/synthetic-value|ESR:\/\/fake/)
  })

  it('keeps Electron calls unchanged and passes explicit booleans through the native bridge', async () => {
    const invoke = vi.fn(async () => ({}))
    const bridge = createDesktopBridge({ invoke, on: vi.fn(), off: vi.fn(), send: vi.fn() }, () => '')
    await bridge.easytierJoinRoom('ESR://fake', 'fixture')
    await bridge.easytierJoinRoom('ESR://fake', 'fixture', false)
    await bridge.easytierJoinRoom('ESR://fake', 'fixture', true)
    const legacy = ['easytier:join-room', 'ESR://fake', 'fixture']
    expect(invoke.mock.calls).toEqual([legacy, [...legacy, false], [...legacy, true]])
  })
})
