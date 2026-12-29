import { describe, expect, it } from 'vitest'
import {
  parseProfile,
  relocateProfile,
  stringifyProfile,
  type ProfileDocument,
} from '../src/main/utils/profileCodec'

const RICH_V1 = `
profileVersion = "v1"
description = "完整配置"
start_online = false
disable_arxan = false
mem_patch = true
mem_patch_heap_size = 2048
savefile = "ER0000.sl2"
tags = ["稳定", "联机"]
released = 2026-09-11T08:30:00Z
metadata = { author = "测试者", verified = false }

[[supports]]
game = "eldenring"
since = "1.16"
channel = "stable"

[[supports]]
game = "nightreign"

[[natives]]
id = "loader"
path = "Mods/共享 插件/loader.dll"
enabled = false
optional = false
load_early = true
initializer = { delay = { ms = 250 } }
finalizer = "shutdown"
custom_native = { retries = 0, active = false }
load_before = [{ id = "overlay", optional = false }]
load_after = [{ id = "bootstrap", optional = true }]

[[natives]]
path = "Mods/function.dll"
initializer = { function = "initialize" }

[[packages]]
id = "base"
path = "Mods/纹理 包"
enabled = false
custom_package = [1, 2, 3]
load_after = [{ id = "prerequisite", optional = false }]
`

describe('Profile TOML codec', () => {
  it('rejects v1 documents that would silently ignore a v2 mods table', () => {
    expect(() => parseProfile('profileVersion="v1"\n[mods.assets]\npath="Mods/assets"', 'elden-ring')).toThrow()
  })

  it('rejects conflicting or unknown v2 launch games even when supports contains the selected game', () => {
    for (const launch of ['nightreign', 'unknown-game']) {
      expect(() => parseProfile(`profileVersion="v2"\nsupports=[{game="eldenring"}]\n[game]\nlaunch="${launch}"`, 'elden-ring')).toThrow()
    }
  })

  it('rejects genuinely ambiguous v2 dependencies that alias another DLL basename', () => {
    expect(() => parseProfile(`profileVersion="v2"
[mods.foo]
path="foo.dll"
[mods."foo.dll"]
path="second.dll"
[mods.consumer]
path="consumer.dll"
load_after=[{id="foo.dll",optional=true}]
`, 'elden-ring')).toThrow()
  })
  it('round-trips a rich v1 document without dropping false values or extension fields', () => {
    const parsed = parseProfile(RICH_V1, 'elden-ring')

    expect(parsed.profileVersion).toBe('v1')
    expect(parsed.start_online).toBe(false)
    expect(parsed.metadata).toEqual({ author: '测试者', verified: false })
    expect(parsed.supports).toHaveLength(2)
    expect(parsed.natives[0]).toMatchObject({
      id: 'loader',
      enabled: false,
      optional: false,
      load_early: true,
      initializer: { delay: { ms: 250 } },
      finalizer: 'shutdown',
      custom_native: { retries: 0, active: false },
      load_before: [{ id: 'overlay', optional: false }],
      load_after: [{ id: 'bootstrap', optional: true }],
    })
    expect(parsed.natives[1].initializer).toEqual({ function: 'initialize' })
    expect(parsed.packages[0]).toMatchObject({
      id: 'base',
      enabled: false,
      custom_package: [1, 2, 3],
      load_after: [{ id: 'prerequisite', optional: false }],
    })

    const reparsed = parseProfile(stringifyProfile(parsed), 'elden-ring')
    expect(reparsed).toEqual(parsed)
  })

  it('normalizes legacy section names and package source aliases without losing fields', () => {
    const parsed = parseProfile(`
description = "legacy"
[[native]]
path = "mods/legacy.dll"
enabled = false
legacy_flag = "keep"
[[package]]
id = "legacy-assets"
source = "mods/legacy assets"
enabled = false
`, 'nightreign')

    expect(parsed).toEqual({
      profileVersion: 'v1',
      description: 'legacy',
      natives: [{ path: 'mods/legacy.dll', enabled: false, legacy_flag: 'keep' }],
      packages: [{ id: 'legacy-assets', path: 'mods/legacy assets', enabled: false }],
    })
  })

  it('converts the representable v2 game/mods shape to canonical v1 losslessly', () => {
    const parsed = parseProfile(`
profileVersion = "v2"
supports = [{ game = "nr", since = "1.02" }]
metadata = { author = "Alice", public = false }
root_extension = 7

[game]
savefile = "NR0000.sl2"
start_online = false
disable_arxan = false
launch = "nightreign"

[mods.loader]
path = "mods/loader.dll"
enabled = false
optional = false
initializer = { delay = { ms = 10 } }
custom_native = "kept"
load_after = [{ id = "bootstrap", optional = false }]

[mods.bootstrap]
path = "mods/native/bootstrap.dll"

[mods.assets]
path = "mods/assets"
enabled = false
custom_package = { quality = 4 }
`, 'nightreign')

    expect(parsed).toEqual({
      profileVersion: 'v1',
      supports: [{ game: 'nr', since: '1.02' }],
      metadata: { author: 'Alice', public: false },
      root_extension: 7,
      savefile: 'NR0000.sl2',
      start_online: false,
      disable_arxan: false,
      launch: 'nightreign',
      natives: [{
        id: 'loader',
        path: 'mods/loader.dll',
        enabled: false,
        optional: false,
        initializer: { delay: { ms: 10 } },
        custom_native: 'kept',
        load_after: [{ id: 'bootstrap.dll', optional: false }],
      }, {
        id: 'bootstrap',
        path: 'mods/native/bootstrap.dll',
      }],
      packages: [{
        id: 'assets',
        path: 'mods/assets',
        enabled: false,
        custom_package: { quality: 4 },
      }],
    })
  })

  it.each([
    ['a scalar mod', `profileVersion = "v2"\n[mods]\nbroken = "mods/a.dll"`],
    ['a mod without a path', `profileVersion = "v2"\n[mods.broken]\nenabled = false`],
    ['conflicting root and game values', `profileVersion = "v2"\nstart_online = true\n[game]\nstart_online = false`],
    ['legacy lists alongside mods', `profileVersion = "v2"\n[[natives]]\npath = "a.dll"\n[mods.a]\npath = "a.dll"`],
    ['a cross-kind dependency', `profileVersion = "v2"\n[mods.dll]\npath = "a.dll"\n[mods.assets]\npath = "assets"\nload_after = [{ id = "dll", optional = false }]`],
    ['colliding native basenames', `profileVersion = "v2"\n[mods.first]\npath = "a/same.dll"\n[mods.second]\npath = "b/same.dll"`],
  ])('rejects ambiguous v2 conversion with %s', (_case, content) => {
    expect(() => parseProfile(content, 'elden-ring')).toThrow(/v2|ambiguous|represent/i)
  })

  it('accepts game aliases and empty supports, but rejects incompatible games', () => {
    expect(parseProfile('supports = []', 'elden-ring').profileVersion).toBe('v1')
    expect(parseProfile('supports = [{ game = "er" }]', 'elden-ring').supports[0].game).toBe('er')
    expect(parseProfile('supports = [{ game = "nightrein" }]', 'nightreign').supports[0].game).toBe('nightrein')
    expect(() => parseProfile('supports = [{ game = "nr" }]', 'elden-ring')).toThrow(/game|support/i)
    expect(() => parseProfile('supports = [{ game = "sekiro" }]', 'nightreign')).toThrow(/game|support/i)
  })

  it('uses a recognized v2 game launch target when supports is empty', () => {
    expect(() => parseProfile(`
profileVersion = "v2"
supports = []
[game]
launch = "nightreign"
`, 'elden-ring')).toThrow(/game|launch/i)
  })

  it.each([
    ['future version', 'profileVersion = "v3"'],
    ['non-string version', 'profileVersion = 1'],
    ['non-array supports', 'supports = "eldenring"'],
    ['support without a game', 'supports = [{ since = "1.0" }]'],
    ['non-array natives', 'natives = "a.dll"'],
    ['native without a path', '[[natives]]\nenabled = true'],
    ['bad initializer', '[[natives]]\npath = "a.dll"\ninitializer = { function = "init", delay = { ms = 1 } }'],
    ['negative initializer delay', '[[natives]]\npath = "a.dll"\ninitializer = { delay = { ms = -1 } }'],
    ['non-string finalizer', '[[natives]]\npath = "a.dll"\nfinalizer = 3'],
    ['non-boolean dependency optional', '[[packages]]\npath = "mods/a"\nload_after = [{ id = "base", optional = "yes" }]'],
    ['conflicting source alias', '[[packages]]\npath = "mods/a"\nsource = "mods/b"'],
    ['plural and legacy native lists', '[[natives]]\npath = "a.dll"\n[[native]]\npath = "b.dll"'],
  ])('rejects malformed known fields: %s', (_case, content) => {
    expect(() => parseProfile(content, 'elden-ring')).toThrow()
  })

  it('relocates only relative package/native paths and returns an independent deep clone', () => {
    const original: ProfileDocument = {
      profileVersion: 'v1',
      savefile: 'ER0000.sl2',
      metadata: { owner: '林', flags: [false, 2] },
      packages: [
        { id: 'textures', path: '..\\共享 Mods\\纹理 包', enabled: false },
        { id: 'absolute', path: 'D:\\Mods\\固定包' },
      ],
      natives: [
        { path: '..\\共享 Mods\\插件\\加载器.dll', initializer: { delay: { ms: 25 } } },
      ],
    }

    const relocated = relocateProfile(
      original,
      'D:\\游戏配置\\活动 Profile',
      'D:\\导出\\Profile 副本',
    )

    expect(relocated.packages[0].path).toBe('..\\..\\游戏配置\\共享 Mods\\纹理 包')
    expect(relocated.packages[1].path).toBe('D:\\Mods\\固定包')
    expect(relocated.natives[0].path).toBe('..\\..\\游戏配置\\共享 Mods\\插件\\加载器.dll')
    expect(relocated.savefile).toBe('ER0000.sl2')
    expect(original.packages[0].path).toBe('..\\共享 Mods\\纹理 包')
    expect(relocated).not.toBe(original)
    expect(relocated.metadata).not.toBe(original.metadata)
    expect(relocated.natives[0].initializer).not.toBe(original.natives[0].initializer)
  })
})
