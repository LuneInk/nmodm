import { isValidElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NexusPanel from '../src/renderer/src/components/library/NexusPanel'

// Call the real panel handlers and operation lock. No browser, OS dialogs,
// process environment, credentials or Nexus connections are needed.
const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<() => void | (() => void)>,
  cleanups: [] as Array<() => void>,
  job: vi.fn(),
  library: vi.fn(),
  invoke: vi.fn(),
  ask: vi.fn(),
  toast: vi.fn(),
  fail: vi.fn(),
  busy: vi.fn(),
}))
vi.mock('../src/renderer/src/platform', () => ({ nativeDesktop: true }))
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState(initial: unknown) {
    const index = h.cursor++
    if (!(index in h.slots)) h.slots[index] = typeof initial === 'function' ? initial() : initial
    return [h.slots[index], (v: unknown) => {
      h.slots[index] = typeof v === 'function' ? v(h.slots[index]) : v
    }]
  },
  useRef(current: unknown) {
    const index = h.cursor++
    return (h.slots[index] ??= { current })
  },
  useEffect(effect: () => void | (() => void)) { h.effects.push(effect) },
}))
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../src/renderer/src/components/UI', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/components/UI')>()),
  useUI: () => h,
}))
vi.mock('../src/renderer/src/hooks/useManager', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/hooks/useManager')>()),
  library: h.library,
  invoke: h.invoke,
  useJob: () => h.job,
}))

type Props = Record<string, any>
type Item = { props: Props; ref?: { current: unknown } }
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

function collect(tree: ReactNode, entries: Item[] = []): Item[] {
  if (Array.isArray(tree)) tree.forEach((child) => collect(child, entries))
  if (isValidElement<Props>(tree)) {
    entries.push(tree as Item)
    collect(tree.props.children, entries)
    collect(tree.props.footer, entries)
    collect(tree.props.action, entries)
  }
  return entries
}

const existing = { name: 'Existing', premium: false, remembered: true }
const candidate = { id: 71, user: { name: 'Candidate', premium: false, remembered: false } }
const game = 'nightreign'
async function renderPanel(props: Partial<Parameters<typeof NexusPanel>[0]> = {}) {
  const wrapper = NexusPanel({
    gameId: game, installed: [], onBusyChange: h.busy, onDownloads: vi.fn(), onInstall: vi.fn(),
    ...props,
  })
  const render = () => {
    h.cursor = h.effects.length = 0
    return collect((wrapper.type as (props: Props) => ReactNode)(wrapper.props))
  }
  render()
  for (const effect of h.effects) {
    const cleanup = effect()
    if (cleanup) h.cleanups.push(cleanup)
  }
  await tick()
  const field = (value: string) => {
    const item = render().find(({ props }) => props.label === value || props.children === value)
    if (!item) throw Error('Missing ' + value)
    return item.props
  }
  return { render, field }
}

async function mount(sso: boolean, connected = false, broken = false) {
  let user = connected ? existing : null
  h.library.mockImplementation(async (_game: string, action: string, ...args: unknown[]) => {
    if (action === 'nexus-session') {
      if (broken && !user) throw Error('Cannot decrypt synthetic record')
      return { user, sso }
    }
    if (action === 'nexus-sso-available') return sso
    if (action === 'nexus-begin-connect') return candidate
    if (action === 'nexus-finish-connect') {
      if (!args[1]) return null
      return (user = candidate.user)
    }
    throw Error('Unexpected action ' + action)
  })
  const { render, field } = await renderPanel()
  field(connected ? 'nx.reconnect' : 'nx.signIn').onClick()
  const typeKey = () => {
    const input = render().find(({ props }) => props.type === 'password')!
    const element = { value: 'synthetic-input-value' }
    input.ref!.current = element
    input.props.onChange({ currentTarget: element })
    return element
  }
  return { field, typeKey, render }
}

beforeEach(() => {
  h.slots.length = 0
  vi.resetAllMocks()
  h.ask.mockResolvedValue(false)
  h.job.mockResolvedValue(candidate)
})
afterEach(() => {
  for (const cleanup of h.cleanups.splice(0)) cleanup()
})

describe('native Nexus authentication', () => {
  it('keeps the personal key route functional when no application is configured', async () => {
    const { field, typeKey, render } = await mount(false)
    expect(() => field('nx.sso')).toThrow('Missing')
    const input = typeKey()
    render().find(({ props }) => props.id === 'nexus-login')!.props.onSubmit({ preventDefault: vi.fn() })
    expect(input.value).toBe('')
    await tick()
    expect(h.job).not.toHaveBeenCalled()
    expect(h.library).toHaveBeenCalledWith(game, 'nexus-begin-connect', 'synthetic-input-value', false)
    expect(h.library).toHaveBeenCalledWith(game, 'nexus-finish-connect', candidate.id, true)
    expect(h.toast).toHaveBeenCalledWith('nx.connected')
    expect(h.busy).toHaveBeenLastCalledWith(false)
  })

  it('sends only the remember option to a cancellable SSO job, then confirms the candidate', async () => {
    const { field, typeKey } = await mount(true)
    const input = typeKey()
    const button = field('nx.sso')
    expect(button.type).toBe('button')
    button.onClick()
    expect(input.value).toBe('')
    await tick()
    expect(h.job.mock.calls).toEqual([[game, 'nexus-sso', false]])
    expect(JSON.stringify(h.library.mock.calls)).not.toContain('synthetic-input-value')
    expect(h.library).toHaveBeenCalledWith(game, 'nexus-finish-connect', candidate.id, true)
    expect(h.toast).toHaveBeenCalledWith('nx.connected')
    expect(h.busy.mock.calls).toEqual([[true], [false]])
  })

  it.each(['cancel', 'timeout'])('releases the UI after SSO %s without committing or reporting success', async (mode) => {
    const { field } = await mount(true, true)
    if (mode === 'cancel') h.job.mockResolvedValue(null)
    else h.job.mockRejectedValue(Error('Simulated timeout'))
    field('nx.sso').onClick()
    await tick()
    expect(h.library.mock.calls).toEqual([[game, 'nexus-session']])
    expect(h.toast).not.toHaveBeenCalled()
    expect(h.fail).toHaveBeenCalledTimes(mode === 'cancel' ? 0 : 1)
    expect(h.busy).toHaveBeenLastCalledWith(false)
    expect(field('nx.sso').disabled).toBe(false)
  })

  it.each([true, false])('preserves a working or unreadable saved account if replacement is declined (%s)', async (working) => {
    const { field } = await mount(true, working, !working)
    field('nx.remember').onChange(true)
    field('nx.sso').onClick()
    await tick()
    expect(h.job).toHaveBeenCalledWith(game, 'nexus-sso', true)
    expect(h.ask).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining('Candidate') }))
    expect(h.library).toHaveBeenCalledWith(game, 'nexus-finish-connect', candidate.id, false)
    expect(h.toast).not.toHaveBeenCalled()
    expect(h.busy).toHaveBeenLastCalledWith(false)
  })

  it('discards a late SSO result after the panel has been unmounted', async () => {
    const { field } = await mount(true)
    field('nx.sso').onClick()
    for (const cleanup of h.cleanups.splice(0)) cleanup()
    await tick()
    expect(h.library).toHaveBeenCalledWith(game, 'nexus-finish-connect', candidate.id, false)
    expect(h.toast).not.toHaveBeenCalled()
    expect(h.busy).toHaveBeenLastCalledWith(false)
  })
})

describe('Nexus file actions', () => {
  it.each([
    { premium: true, watching: true },
    { premium: true, watching: false },
    { premium: false, watching: true },
    { premium: false, watching: false },
  ])('uses separate download routes with premium=$premium, watching=$watching', async ({ premium, watching }) => {
    const source = { id: '742', domain: 'eldenring', version: '1' }
    const target = { name: 'Hero', kind: 'folder', nexus: source }
    const onDownloads = vi.fn()
    const inbox = { folder: 'D:/Downloads', files: [] }
    const profile = { profileId: 'default', modsPath: 'D:/Mods' }
    const update = vi.fn()
    h.invoke.mockResolvedValue(profile)
    h.library.mockImplementation(async (_game: string, action: string) => {
      if (action === 'nexus-session') return { user: { ...existing, premium }, sso: false }
      if (action === 'nexus-details') return { ...source, name: 'New Hero', downloads: 1 }
      if (action === 'nexus-files') return [
        { id: 93, name: 'Main.zip', size: 384 * 1024 ** 2 },
        { id: 97, name: 'Full.7z', estimatedBytes: 8 * 1024 ** 3, browserOnly: true },
      ]
      if (action === 'watch') return inbox
      if (action === 'nexus-manual') return true
      throw Error('Unexpected action ' + action)
    })
    h.job.mockResolvedValue(null)
    const { render, field } = await renderPanel({
      gameId: 'elden-ring', initial: target, installed: [target], onDownloads,
      queue: { inbox: watching ? inbox : { folder: null, files: [] }, update },
    })
    const detail = render().find(({ props }) => Array.isArray(props.children) && props.children.includes('lib.details'))
    expect(detail).toBeDefined()
    detail!.props.onClick()
    await tick()
    const page = render()
    const manual = page.filter(({ props }) => props.children === 'nx.manual')
    const direct = page.filter(({ props }) => props.children === 'nx.download')
    expect(manual).toHaveLength(2)
    expect(manual.every(({ props }) => !props.disabled)).toBe(true)
    expect(direct).toHaveLength(premium ? 1 : 0)
    expect(page.some(({ props }) => props.label === 'nx.directTarget')).toBe(premium)
    expect(page.some(({ props }) => props.children === '≈ 8.00 GiB · Full.7z')).toBe(true)
    if (premium) {
      direct[0].props.onClick()
      await tick()
      expect(h.job.mock.calls).toEqual([['elden-ring', 'nexus-install', '742', null, 93, 'Hero']])
    }
    manual[1].props.onClick()
    await tick()
    expect(h.invoke).toHaveBeenCalledWith('elden-ring', 'game:workspace')
    expect(update).toHaveBeenCalledTimes(watching ? 0 : 1)
    if (!watching) {
      expect(h.library).toHaveBeenCalledWith('elden-ring', 'watch', null, null, profile)
      expect(update).toHaveBeenCalledWith(inbox)
    }
    expect(h.library).toHaveBeenLastCalledWith('elden-ring', 'nexus-manual', '742', 97, { ...profile, folder: inbox.folder })
    field('lib.downloads').onClick()
    expect(onDownloads).toHaveBeenCalledOnce()
    expect(h.fail).not.toHaveBeenCalled()
    expect(h.job).toHaveBeenCalledTimes(premium ? 1 : 0)
  })
})
