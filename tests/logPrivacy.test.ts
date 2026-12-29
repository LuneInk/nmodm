import { expect, it } from 'vitest'
import { logForClipboard } from '../src/shared/logPrivacy'

const clean = (text: string) => logForClipboard(text, '[hidden]')

it('keeps ordinary loader messages, game IDs, error codes and multilingual text', () => {
  const text = '[Nmodm] engine=YAFSML argument_count=2\n[WARN] regulation.bin 资源冲突\nError 0xc0000005'
  expect(clean(text)).toBe(text)
  expect(clean('before\r\nafter\r')).toBe('before\nafter\n')
})

it.each([
  String.raw`[Nmodm] args=["--flag","example-private input"]`,
  String.raw`[ERROR] missing D:\example-private folder\mods\mod.dll`,
  'reading C:/Users/example-private/Desktop/pack.zip',
  String.raw`loading \\host\example-private\Mods`,
  'networkSecret = "example-private user input"',
  '{"api_key":"example-private", "name":"user"}',
  'Authorization: Bearer example-private',
  'room_code example-private',
  '房间码: ESR://example-private',
  'link nxm://eldenring/mods/1?key=example-private',
  'link https://example-private.invalid?token=123',
  'Failed: --password example-private --other value',
  'session access_token=example-private',
  'userName: example-private',
])('removes sensitive content on a single line only [%#]', (line) => {
  const original = line + '\n[ERROR] Failed to start'
  const text = clean(original)
  expect(text).not.toContain('example-private')
  expect(text).toContain('[hidden]\n[ERROR] Failed to start')
  expect(original).toContain('example-private')
})

it('masks standalone account numbers and IPv4 addresses while retaining following diagnostics', () => {
  expect(clean('peer 192.0.2.1 (76000000000000001) timeout')).toBe('peer [hidden] ([hidden]) timeout')
})
