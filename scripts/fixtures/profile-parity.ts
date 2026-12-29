import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { gameDefinition, type GameId } from '../../src/shared/games'
import { runForGame } from '../../src/main/utils/gameContext'
import { renderGameProfile } from '../../src/main/utils/gameProfile'
import { parseProfile, stringifyProfile, exportInterchange } from '../../src/main/utils/profileCodec'
import { parseImportedProfile } from '../../src/main/utils/profileDependencies'
import { exportBundle, importBundle } from '../../src/main/utils/profileBundles'
import {
  activateProfile,
  exportProfile,
  getActiveProfile,
  getProfile,
  importProfile,
} from '../../src/main/utils/profileManager'
import { readManagedMods, saveManagedMods } from '../../src/main/utils/managedProfileMods'
import {
  generatePythonToml,
  generateTomlConfig,
  loadSavedModsState,
  scanModsDirectory,
} from '../../src/main/utils/modManager'
import { orderedMods, type OrderedMod } from '../../src/main/utils/modOrder'
import { scanModConflicts } from '../../src/main/utils/conflictScanner'
import {
  getCurrentMe3ConfigPath,
  getDefaultMe3ConfigPath,
  getDefaultModsDir,
  getGameWorkspaceDir,
  getModsStatePath,
  getUserDataPath,
} from '../../src/main/utils/paths'

const root = process.env.NMODM_PARITY_FIXTURES!
const nonce = process.env.NMODM_PARITY_TOKEN!
const portable = path.join(root, process.argv[2] === 'rollback' ? 'rollback' : 'portable')
const ids: GameId[] = ['nightreign', 'elden-ring', 'sekiro', 'ds3', 'armoredcore6']
const aliases = ['nr', 'er', 'sdt', 'ds3', 'ac6']
const output = path.join(root, 'ts.json')
const read = (file: string) => fs.readFileSync(file, 'utf8')
assert.equal(path.resolve(root), process.cwd())
assert.equal(read(path.join(root, 'owner')), nonce)
assert.equal(getUserDataPath(), portable)
assert.match(path.basename(root), /^nmodm-profile-parity-[a-zA-Z0-9]+$/)
function write(file: string, content: string) {
  const rel = path.relative(root, file)
  assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
type Data = Record<string, any>
function check<T>(fn: () => T) {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

function corpus(game: GameId, example: string) {
  const meta = gameDefinition(game)
  const nexus = 'https://www.nexusmods.com/' + meta.nexus + '/mods/'
  const alias = aliases[ids.indexOf(game)]
  const rows: Data[] = []
  function add(name: string, raw: string, imported = false, valid = true) {
    const parsed = check(() => (imported ? parseImportedProfile(raw) : parseProfile(raw, game)))
    assert.equal(parsed.ok, valid, game + '/' + name + ': ' + parsed.error)
    const row: Data = { name, game, raw, imported, parsed }
    if (parsed.ok) {
      row.v1 = check(() => stringifyProfile(parsed.value!))
      row.v2 = check(() => exportInterchange(parsed.value!, game))
    }
    rows.push(row)
  }
  add('generated-default', example)
  add('empty', 'profileVersion = "v1"\n')
  add(
    'legacy-sections',
    [
      'package = [{ id="Kit", source="mods/套件" }, "mods/第二项"]',
      'native = [{ path="mods/加载器.dll", initializer="Init", finalizer="Shutdown", optional=false, load_early=true, load_after=[{id="Base.dll"}] }]',
      '[[supports]]',
      'game="' + alias + '"',
    ].join('\n'),
  )
  add(
    'modern',
    [
      'profileVersion="v1"',
      'start_online=false',
      'disable_arxan=false',
      'mem_patch=true',
      'mem_patch_heap_size=512',
      'savefile="profile.save"',
      'debug_properties={ tracing=true, scales={ level=4, unit="ms" } }',
      '[[supports]]',
      'game="' + meta.profileGame + '"',
      'since="1.0"',
      '[[packages]]',
      'id="Core.base"',
      'path="mods/Core"',
      'comment="核心"',
      '[[packages]]',
      'id="Core_base"',
      'path="mods/Extra"',
      'enabled=false',
      'load_after=[{id="Core.base"}]',
      '[[natives]]',
      'path="mods/Engine/Loader.x.dll"',
      'initializer={delay={ms=700}}',
      'load_early=false',
      '[[natives]]',
      'path="mods/Bridge.dll"',
      'load_before=[{id="Loader.x.dll",optional=true}]',
    ].join('\r\n'),
  )
  add(
    'v2-aliases',
    [
      'profileVersion="v2"',
      '[game]',
      'launch="' + alias + '"',
      'start_online=false',
      '[mods.main]',
      'path="mods/First"',
      '[mods.other]',
      'path="mods/Second"',
      'load_after=[{id="main"}]',
      '[mods.loader]',
      'path="mods/Engine/Loader.x.dll"',
      '[mods.fixes]',
      'path="mods/Hook.dll"',
      'load_before=[{id="loader"}]',
    ].join('\n'),
  )
  add(
    'v2-id-roundtrip',
    [
      'profileVersion="v2"',
      '[game]',
      'launch="' + alias + '"',
      '[mods.a_b]',
      'nmodm_original_id="a.b"',
      'path="mods/a.b"',
      '[mods.a_b_2]',
      'nmodm_original_id="a_b"',
      'path="mods/a_b"',
      'load_after=[{id="a_b"}]',
    ].join('\n'),
  )
  add(
    'v1-pending-links',
    [
      '[[packages]]',
      'nexus_link="' + nexus + '13"',
      'install_name="Community"',
      '[[natives]]',
      'nexus_link="' + nexus + '27"',
      'nexus_file_name="renderer.dll"',
    ].join('\n'),
    true,
  )
  add(
    'v2-pending-links',
    [
      'profileVersion="v2"',
      '[mods.community]',
      'nexus_link="' + nexus + '98"',
      '[mods."graphics.dll"]',
      'nexus_link="' + nexus + '99"',
    ].join('\n'),
    true,
  )
  add('mixed-form', 'profileVersion="v2"\npackages=[]\n[mods]\n', false, false)
  add('wrong-game', '[[supports]]\ngame="' + (game === 'ds3' ? 'er' : 'ds3') + '"', false, false)
  add('invalid-dependency', '[[packages]]\npath="a"\nload_after=[{id=3}]', false, false)
  add('invalid-options', '[[natives]]\npath="a.dll"\ninitializer={delay={ms=-1}}', false, false)
  add('conflicting-paths', '[[packages]]\nsource="A"\npath="B"', false, false)
  add('wrong-link', '[[packages]]\nnexus_link="https://www.nexusmods.com/not-this-game/mods/1"', true, false)
  add('bad-alias', 'profileVersion="v2"\n[game]\nlaunch="unsupported"', false, false)
  add('ambiguous-dll', 'profileVersion="v2"\n[mods.A]\npath="a/file.dll"\n[mods.B]\npath="b/FILE.dll"', false, false)
  return rows
}

const local = { enabled: true, isExternal: false }
const pkg = (id: string, source = id, extra: Data = {}) => ({ id, source, ...local, ...extra })
const dll = (path: string, extra: Data = {}) => ({ path, ...local, ...extra })
function orderFixtures() {
  const out: Data[] = []
  function add(name: string, kind: 'packages' | 'natives', rows: OrderedMod[]) {
    const expected = check(() => orderedMods(rows).map((row) => ('source' in row ? row.id : path.basename(row.path))))
    out.push({ name, kind, rows, expected })
  }
  add('case-insensitive', 'packages', [pkg('B', 'b', { loadAfter: [{ id: 'a' }] }), pkg('A'), pkg('C')])
  add('anchored', 'packages', [pkg('first'), pkg('unrelated'), pkg('patch', 'patch', { loadAfter: [{ id: 'first' }] })])
  add('common-base', 'packages', [
    pkg('A', 'a', { loadAfter: [{ id: 'C' }] }),
    pkg('B', 'b', { loadAfter: [{ id: 'C' }] }),
    pkg('C'),
  ])
  add('optional-anchor', 'packages', [
    pkg('A', 'Base', { loadAfter: [{ id: 'C' }] }),
    pkg('B', 'Overlay', { loadAfter: [{ id: 'C' }] }),
    pkg('C', '补丁', { loadAfter: [{ id: 'missing', optional: true }] }),
  ])
  add('before-only', 'packages', [
    pkg('A'),
    pkg('B'),
    pkg('C', 'c', { loadBefore: [{ id: 'A' }, { id: 'B', optional: true }] }),
  ])
  add('before-inversion', 'packages', [
    pkg('B'),
    pkg('C', 'c', { loadBefore: [{ id: 'A' }, { id: 'B', optional: true }] }),
    pkg('A'),
  ])
  add('optional-edge', 'packages', [
    pkg('A', 'a', { loadAfter: [{ id: 'C' }] }),
    pkg('B', 'b', { loadAfter: [{ id: 'C', optional: true }] }),
    pkg('C'),
  ])
  add('stable', 'packages', [pkg('4', 'four', { loadAfter: [{ id: '3' }, { id: '2' }] }), pkg('1'), pkg('3'), pkg('2')])
  add('cycle', 'packages', [pkg('B', 'b', { loadAfter: [{ id: 'A' }] }), pkg('A', 'a', { loadAfter: [{ id: 'B' }] })])
  add('duplicate', 'natives', [dll('a/loader.dll'), dll('b/LOADER.dll')])
  add('optional', 'natives', [dll('a/loader.dll', { loadAfter: [{ id: 'x.dll', optional: true }] }), dll('b/a.dll')])
  add('missing-reference', 'packages', [pkg('X', 'x', { loadBefore: [{ id: 'not-present' }] }), pkg('B')])
  add('disabled', 'natives', [
    dll('a/X.dll', { enabled: false }),
    dll('b/X.dll'),
    dll('Y.dll', { loadBefore: [{ id: 'X.dll' }] }),
  ])
  for (const optional of [true, false]) {
    add('disabled-' + (optional ? 'optional' : 'required'), 'packages', [
      pkg('A', 'Base', { loadAfter: [{ id: 'C', optional }] }),
      pkg('B', 'Overlay'),
      pkg('C', '补丁', { enabled: false }),
    ])
  }
  // A deterministic varied set stresses the order of simultaneously ready nodes.
  let seed = 44217
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed
  }
  for (let n = 0; n < 30; n++) {
    const rows = Array.from({ length: 17 }, (_, i) => {
      const edges = Array.from({ length: i }, (_, j) => j)
        .filter(() => rand() % 5 === 0)
        .map((j) => ({ id: 'm' + j }))
      return pkg('m' + i, 'res/' + i, { enabled: rand() % 7 !== 0, loadAfter: edges })
    })
    for (let i = rows.length - 1; i; i--) {
      const j = rand() % (i + 1)
      ;[rows[i], rows[j]] = [rows[j], rows[i]]
    }
    add('generated-' + n, 'packages', rows)
  }
  return out
}

// Independently follow ME3 0.14's insertion-ordered dependency graph, anchored
// runs and heap storage iteration. Sorting the heap's tail would mask a bug.
function loaderOrder(rows: OrderedMod[], id: (row: OrderedMod) => string) {
  const names = rows.map(id)
  const incoming = new Map<number, Set<number>>()
  const hasChildren = new Set<number>()
  const involved = new Set<number>()
  for (const [i, row] of rows.entries()) {
    for (const key of ['loadAfter', 'loadBefore'] as const) {
      for (const dep of row[key] || []) {
        const j = names.indexOf(dep.id)
        if (j < 0 && dep.optional) continue
        assert.ok(j >= 0)
        const [first, last] = key === 'loadAfter' ? [j, i] : [i, j]
        for (const k of [first, last]) {
          involved.add(k)
          if (!incoming.has(k)) incoming.set(k, new Set())
        }
        incoming.get(last)!.add(first)
        hasChildren.add(first)
      }
    }
  }
  const heap: { index: number; names: string[] }[] = []
  let chain: string[] = [],
    anchor: number | undefined
  while (incoming.size) {
    const [i] = [...incoming].find(([, deps]) => !deps.size)!
    incoming.delete(i)
    for (const deps of incoming.values()) deps.delete(i)
    chain.push(names[i])
    if (!rows[i].loadAfter?.length && !rows[i].loadBefore?.length) anchor ??= i
    if (hasChildren.has(i)) continue
    let pos = heap.push({ index: anchor ?? i, names: chain }) - 1
    while (pos > 0) {
      const parent = (pos - 1) >> 1
      if (heap[parent].index < heap[pos].index) break
      ;[heap[parent], heap[pos]] = [heap[pos], heap[parent]]
      pos = parent
    }
    chain = []
    anchor = undefined
  }
  const out: string[] = []
  for (const [i, name] of names.entries()) {
    if (involved.has(i)) continue
    if (heap.length && heap[0].index < i) {
      out.push(...heap[0].names)
      const last = heap.pop()!
      if (heap.length) heap[0] = last
      let pos = 0
      while (2 * pos + 1 < heap.length) {
        let child = 2 * pos + 1
        if (heap[child + 1]?.index < heap[child].index) child++
        if (heap[pos].index < heap[child].index) break
        ;[heap[pos], heap[child]] = [heap[child], heap[pos]]
        pos = child
      }
    }
    out.push(name)
  }
  return out.concat(heap.flatMap((run) => run.names))
}

const ruleFolders = ['Base', 'Overlay', '补丁', 'Disabled', 'Discovered']

// The Rust UI needs the physical folders with a direct regulation.bin, even
// for disabled or newly discovered packages. This is scan metadata only.
// Keep saved state and all legacy fields under the original strict comparison.
function expectedNativeScan(scan: Data, folders = ruleFolders) {
  assert(!Object.hasOwn(scan, 'regulationSources'))
  return { ...scan, regulationSources: [...folders].sort() }
}

async function setup(game: GameId) {
  const ws = getGameWorkspaceDir(),
    mods = getDefaultModsDir()
  const outside = path.join(portable, 'external', game)
  const state = {
    packages: [
      pkg('Patch', '补丁', { loadAfter: [{ id: 'Base.mod', optional: false }], comment: 'comment' }),
      pkg('Base.mod', 'Base', { user_options: { patch: '原版', flags: [1, 2, 3] } }),
      pkg('Overlay'),
      pkg('Disabled', 'Disabled', { enabled: false }),
      pkg('Missing', 'Removed', { enabled: false }),
      pkg('External', outside, { isExternal: true }),
    ],
    natives: [
      dll('Engine/Loader.dll', {
        optional: false,
        initializer: 'Init',
        finalizer: 'Stop',
        loadEarly: true,
        loadAfter: [{ id: 'Bridge.dll', optional: true }],
      }),
      dll('Engine/Bridge.dll', { initializerDelayMs: 125, custom_tags: ['local', '测试'] }),
      dll('Missing.dll', { enabled: false }),
    ],
  }
  for (const [i, name] of ruleFolders.entries()) {
    const folder = path.join(mods, name)
    write(path.join(folder, i === 1 ? 'PARTS/Hero.dcx' : 'parts/hero.dcx'), 'part' + 'x'.repeat(i))
    write(path.join(folder, 'regulation.bin'), 'base' + i)
    write(path.join(folder, 'README.md'), 'ignored')
    write(path.join(folder, 'nested/path.dcx'), 'tile')
  }
  write(path.join(outside, 'parts/hero.dcx'), 'external')
  write(path.join(mods, 'Engine/Loader.dll'), 'loader')
  write(path.join(mods, 'Engine/Bridge.dll'), 'bridge')
  write(path.join(mods, 'Engine/libzstd.dll'), 'ignore')
  write(path.join(mods, 'Untracked/Extra.dll'), 'extra')
  write(path.join(mods, 'steam_api64.dll'), 'ignore')
  const regular = renderGameProfile(state)
  const content = game === 'nightreign' ? generateTomlConfig(state.packages, state.natives) : regular
  write(getDefaultMe3ConfigPath(), content)
  if (game === 'nightreign') write(getCurrentMe3ConfigPath(), generatePythonToml(state.packages, state.natives))
  write(getModsStatePath(), JSON.stringify(state, null, 2))
  const saved = await loadSavedModsState()
  const scan = await scanModsDirectory()
  const ordered = orderedMods(scan.packages)
  let priority = ordered.length
  const conflicts = await scanModConflicts(
    ordered
      .filter((item) => !item.missing)
      .map((item) => ({
        modDir: item.isExternal ? item.source : path.join(mods, item.source),
        modName: item.id,
        modPath: item.source,
        priorityRank: --priority,
      })),
  )
  assert.ok(conflicts.totalConflicts >= 3)
  const source = path.join(ws, 'drop', '导入.me3')
  const rel = path.relative(path.dirname(source), mods).replace(/\\/g, '/')
  const importedRaw = [
    'profileVersion="v1"',
    'start_online=false',
    'savefile="slot.sl2"',
    'custom_extra={labels=["alpha","中文"],group={build=42,enabled=true}}',
    '[[supports]]',
    'game="' + gameDefinition(game).profileGame + '"',
    '[[packages]]',
    'id="Base.mod"',
    'path="' + rel.replace(/Mods$/, 'mods') + '/Base"',
    'comment="manual note"',
    'row_extension={tag="legacy",values=[1,2,3]}',
    '[[packages]]',
    'id="Overlay"',
    'path="' + rel + '/Overlay"',
    'load_after=[{id="Base.mod"}]',
    '[[natives]]',
    'path="' + rel + '/Engine/Bridge.dll"',
    'initializer={delay={ms=700}}',
    'user_options={channel="test",paths=["a","b"]}',
    '[[natives]]',
    'path="' + rel + '/Engine/Loader.dll"',
    'load_after=[{id="Bridge.dll",optional=false}]',
    'optional=true',
  ].join('\n')
  write(source, importedRaw)
  write(
    path.join(ws, 'drop', 'priority.me3'),
    [
      'profileVersion="v1"',
      '[[packages]]',
      'id="A"',
      'path="' + rel + '/Base"',
      'load_after=[{id="C"}]',
      '[[packages]]',
      'id="B"',
      'path="' + rel + '/Overlay"',
      'load_after=[{id="C"}]',
      '[[packages]]',
      'id="C"',
      'path="' + rel + '/补丁"',
      'load_after=[{id="missing",optional=true}]',
    ].join('\n'),
  )
  write(
    path.join(ws, 'drop', 'disabled.me3'),
    [
      'profileVersion="v1"',
      '[[packages]]',
      'id="A"',
      'path="' + rel + '/Base"',
      'load_after=[{id="C",optional=true}]',
      '[[packages]]',
      'id="B"',
      'path="' + rel + '/Overlay"',
      '[[packages]]',
      'id="C"',
      'path="' + rel + '/补丁"',
      'enabled=false',
    ].join('\n'),
  )
  const added = await importProfile(source)
  const named = await getProfile(added.id)
  await activateProfile(added.id)
  const managed = await readManagedMods()
  const edit = structuredClone(managed)
  edit.packages[0].comment = 'updated comment'
  edit.packages[1].enabled = false
  edit.natives[0].initializerDelayMs = 900
  await saveManagedMods(edit.packages, edit.natives)
  const merged = await getProfile(added.id)
  await activateProfile('default')
  // Restore the input for an independent export of the same profile in both hosts.
  write(named.path, named.content)
  const exported: Record<string, string> = {}
  const defaults: Record<string, string> = {}
  const bundles: Data = {}
  for (const version of ['v1', 'v2'] as const) {
    const dest = path.join(ws, 'outputs', 'typescript-' + version + '.me3')
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    await exportProfile(added.id, dest, version)
    exported[version] = read(dest)
    const original = path.join(ws, 'outputs', 'default-typescript-' + version + '.me3')
    await exportProfile('default', original, version)
    defaults[version] = read(original)
    const zip = path.join(ws, 'outputs', 'typescript-' + version + '.zip')
    bundles[version] = await exportBundle(added.id, zip, version === 'v2', async () => true)
    assert.ok(bundles[version].files > 2 && bundles[version].bytes > 0)
  }
  const docs = corpus(game, content)
  if (game === 'nightreign') {
    docs.push({
      name: 'legacy-python',
      game,
      raw: read(getCurrentMe3ConfigPath()),
      imported: false,
      parsed: check(() => parseProfile(read(getCurrentMe3ConfigPath()), game)),
    })
  }
  // The migration snapshot covers settings and profiles only. Replicate the
  // small synthetic assets for the independent legacy restoration check.
  const mirror = path.join(root, 'rollback', path.relative(portable, mods))
  assert.equal(path.relative(root, mirror).startsWith('rollback' + path.sep), true)
  fs.cpSync(mods, mirror, {
    recursive: true,
    filter(file) {
      assert.equal(fs.lstatSync(file).isSymbolicLink(), false)
      return !['current.me3', 'list', 'external_mods.json'].includes(path.basename(file))
    },
  })
  const baseline = [getModsStatePath(), getDefaultMe3ConfigPath(), path.join(ws, 'profiles/index.json'), named.path]
  if (game === 'nightreign') baseline.push(getCurrentMe3ConfigPath())
  return {
    game,
    regular,
    saved,
    scan,
    conflicts,
    named: named.content,
    managed,
    edit,
    merged: merged.content,
    exported,
    defaults,
    bundles,
    docs,
    original: content,
    legacyId: added.id,
    baseline: baseline.map((file) => path.relative(portable, file)),
  }
}

const plain = <T>(x: T) => JSON.parse(JSON.stringify(x))
function comparable(doc: Data) {
  const result = plain(doc)
  for (const group of ['packages', 'natives']) {
    for (const row of result[group] || []) {
      if (typeof row.path === 'string') row.path = row.path.replace(/\\/g, '/')
    }
  }
  return result
}
function firstDiff(want: any, got: any, location = ''): string {
  if (want && got && typeof want === 'object' && typeof got === 'object') {
    for (const key of new Set([...Object.keys(want), ...Object.keys(got)])) {
      if (!isDeepStrictEqual(want[key], got[key])) return firstDiff(want[key], got[key], location + '.' + key)
    }
  }
  const show = (s: any) =>
    String(JSON.stringify(s)).split(JSON.stringify(root).slice(1, -1)).join('<temp>').slice(0, 180)
  return location + ' expected ' + show(want) + ', received ' + show(got)
}
async function verify() {
  const expected = JSON.parse(read(output))
  const actual = JSON.parse(read(path.join(root, 'rust.json')))
  assert.equal(actual.nonce, nonce)
  assert.equal(actual.games.length, ids.length)
  const errors: string[] = []
  let checks = 0
  function compare(label: string, want: any, got: any) {
    checks++
    if (!isDeepStrictEqual(want, got)) errors.push(label + firstDiff(want, got))
  }
  function outcome(label: string, expected: Data, actual: Data, transform = (x: any) => x) {
    if (expected.ok !== actual?.ok) {
      checks++
      errors.push(
        label +
          ' expected ' +
          (expected.ok ? 'success' : 'rejection') +
          ', received ' +
          (actual?.ok ? 'success' : actual?.error),
      )
      return
    }
    if (expected.ok) compare(label, transform(expected.value), transform(actual.value))
    else checks++
  }
  let tieChanges = 0,
    reversedGraphs = 0,
    reversedEdges = 0,
    enabledEdges = 0
  compare('order/cases', expected.orders.length, actual.orders.length)
  // Distinguish a permissible change of tie order from a real inversion. The
  // old TS topological sort is an independent oracle for the stable repair.
  for (let i = 0; i < expected.orders.length; i++) {
    const sample = expected.orders[i],
      native = actual.orders[i]
    const label = 'order/' + sample.name
    compare(label + '/repeatable', true, native.repeatable)
    const enabled: Data[] = sample.rows.filter((row: Data) => row.enabled)
    const id = (row: Data) => (sample.kind === 'packages' ? row.id : path.basename(row.path))
    const names = new Set(enabled.map(id))
    const missing = enabled.some((row) =>
      [...(row.loadAfter || []), ...(row.loadBefore || [])].some((dep) => !dep.optional && !names.has(dep.id)),
    )
    compare(label + '/strict', sample.expected.ok && !missing, native.strict.ok)
    compare(label + '/accepted', sample.expected.ok, native.preview.ok)
    if (!native.preview.ok) {
      if (sample.name === 'cycle') compare(label + '/stable-cycle-rejected', false, native.details.ok)
      continue
    }
    if (!native.details.ok) throw Error(label + ' details: ' + native.details.error)
    const { valid, issues, stable, actual: actualOrder } = native.details.value
    const exact = enabled.map((x) => ({
      ...x,
      loadAfter: (x.loadAfter || []).filter((dep: Data) => names.has(dep.id)),
      loadBefore: (x.loadBefore || []).filter((dep: Data) => names.has(dep.id)),
    })) as OrderedMod[]
    compare(label + '/stable', orderedMods(exact).map(id), stable)
    compare(label + '/preview-simulation', loaderOrder(exact, id), native.preview.value)
    compare(label + '/preview-vs-diagnostic', native.preview.value, actualOrder)
    compare(label + '/ids', [...names].sort(), [...native.preview.value].sort())
    const inverted: (boolean | number)[][] = []
    for (const [item, x] of exact.entries()) {
      for (const [key, after] of [
        ['loadAfter', true],
        ['loadBefore', false],
      ] as const) {
        for (const dep of x[key] || []) {
          const other = enabled.findIndex((row) => id(row) === dep.id)
          const follows = (items: string[]) => items.indexOf(id(x)) > items.indexOf(dep.id)
          compare(label + '/legacy-edge-' + id(x) + '-' + dep.id, after, follows(sample.expected.value))
          compare(label + '/stable-edge-' + id(x) + '-' + dep.id, after, follows(stable))
          if (follows(native.preview.value) !== after) inverted.push([item, other, after, dep.optional === true])
          if (sample.name.startsWith('generated-')) enabledEdges++
        }
      }
    }
    compare(label + '/detect-each-inversion', inverted, issues)
    compare(label + '/validate-order', inverted.length === 0, valid)
    if (sample.kind === 'packages') {
      if (!native.host.ok) throw Error(label + ' host repair: ' + native.host.error)
      const runtime = inverted.length ? stable : native.preview.value
      compare(label + '/host-fixes', inverted.length, native.host.value.repairs)
      compare(label + '/preserve-correct-source', inverted.length === 0, native.host.value.unchanged)
      compare(label + '/runtime', runtime, native.host.value.runtime)
      compare(label + '/conflicts-follow-runtime', runtime, native.host.value.conflicts)
      if (inverted.length) compare(label + '/remove-runtime-rules', true, native.host.value.rulesCleared)
    }
    if (sample.name === 'case-insensitive') {
      compare(label + '/legacy', ['A', 'B', 'C'], sample.expected.value)
      compare(label + '/loader', ['B', 'A', 'C'], native.preview.value)
    } else if (sample.name === 'anchored') {
      compare(label + '/legacy', ['first', 'unrelated', 'patch'], sample.expected.value)
      compare(label + '/loader', ['first', 'patch', 'unrelated'], native.preview.value)
    } else if (['common-base', 'optional-edge', 'optional-anchor'].includes(sample.name)) {
      compare(label + '/legacy', ['C', 'A', 'B'], sample.expected.value)
      compare(label + '/loader', ['B', 'C', 'A'], native.preview.value)
      compare(label + '/repaired-copy', ['C', 'A', 'B'], native.host.value.runtime)
      compare(label + '/inversion', [[1, 2, true, sample.name === 'optional-edge']], issues)
      if (sample.name === 'optional-anchor')
        compare(label + '/strict-preserves-anchor', ['C', 'A', 'B'], native.strict.value)
    } else if (sample.name === 'before-only') {
      compare(label + '/legacy', ['C', 'A', 'B'], sample.expected.value)
      compare(label + '/loader', ['C', 'A', 'B'], native.preview.value)
    } else if (sample.name === 'before-inversion') {
      compare(label + '/legacy', ['C', 'B', 'A'], sample.expected.value)
      compare(label + '/loader', ['B', 'C', 'A'], native.preview.value)
      compare(label + '/inversion', [[1, 0, false, true]], issues)
    } else if (sample.name.startsWith('disabled-')) {
      // ME3 CLI sorts the whole file before dropping disabled entries. The
      // default serializer emits enabled entries only. A disabled required
      // dependency is still a preflight error, even when ME3 can sort the file.
      const raw = loaderOrder(sample.rows, id)
      compare(label + '/raw-file', ['B', 'C', 'A'], raw)
      outcome(label + '/raw-engine', { ok: true, value: raw }, native.raw)
      compare(
        label + '/named',
        ['B', 'A'],
        raw.filter((name) => names.has(name)),
      )
      compare(label + '/default', ['A', 'B'], native.preview.value)
      compare(label + '/enabled-only-strict', sample.name === 'disabled-optional', native.strict.ok)
    } else if (sample.name.startsWith('generated-')) {
      outcome(label + '/raw-engine', { ok: true, value: loaderOrder(sample.rows, id) }, native.raw)
      if (inverted.length) {
        reversedGraphs++
        reversedEdges += inverted.length
      } else if (!isDeepStrictEqual(sample.expected.value, native.preview.value)) tieChanges++
    } else {
      outcome(label, sample.expected, native.preview)
    }
    if (native.strict.ok)
      compare(label + '/strict-simulation', loaderOrder(enabled as OrderedMod[], id), native.strict.value)
  }
  for (const row of expected.games) {
    const game = row.game
    const result = actual.games.find((s: Data) => s.game === game)
    assert.ok(result, 'missing ' + game)
    const parse = (raw: string) => comparable(parseProfile(raw, game))
    if (game !== 'nightreign') outcome(game + '/default-owner', { ok: true, value: row.regular }, result.regular)
    outcome(game + '/scan', { ok: true, value: expectedNativeScan(row.scan) }, result.scan)
    for (const key of ['saved', 'conflicts']) outcome(game + '/' + key, { ok: true, value: row[key] }, result[key])
    outcome(game + '/ignore-vault-metadata', { ok: true, value: row.conflicts }, result.metadata)
    outcome(game + '/version-restoration', { ok: true, value: true }, result.version)
    outcome(game + '/named-optional-winner', { ok: true, value: 'B' }, result.winner)
    outcome(game + '/named-disabled-winner', { ok: true, value: 'A' }, result.disabledWinner)
    if (!result.managed.ok) errors.push(game + '/file-roundtrip ' + result.managed.error)
    else {
      const managed = result.managed.value
      compare(game + '/read', row.managed, managed.state)
      compare(game + '/import', parse(row.named), parse(managed.named))
      compare(game + '/edit', parse(row.merged), parse(managed.merged))
      compare(game + '/named-idempotent', true, managed.saved.stable)
      compare(game + '/default-idempotent', true, managed.default.stable)
      compare(game + '/written-content', parse(row.merged), parse(managed.saved.content))
      const changed = structuredClone(row.saved)
      changed.packages[0].comment = 'Rust roundtrip'
      compare(game + '/written-state', changed, managed.default.state)
      await runForGame(game, async () => {
        const original = await getActiveProfile()
        compare(game + '/revert-active', 'default', original.id)
        compare(game + '/revert-original', parse(managed.default.content), parse(original.content))
        compare(game + '/revert-state', changed, plain(await loadSavedModsState()))
        assert(!Object.hasOwn(JSON.parse(read(getModsStatePath())), 'regulationSources'))
        compare(game + '/revert-scan', expectedNativeScan(plain(await scanModsDirectory())), managed.default.snapshot)
        const named = await getProfile(managed.id)
        compare(game + '/revert-named', parse(row.merged), parse(named.content))
        await activateProfile(managed.id)
        try {
          const restored = await readManagedMods()
          compare(game + '/revert-mods', managed.saved.state, plain(restored))
          compare(
            game + '/revert-named-scan',
            expectedNativeScan(plain(await scanModsDirectory())),
            managed.saved.snapshot,
          )
          await saveManagedMods(restored.packages, restored.natives)
          const once = await getActiveProfile()
          const again = await readManagedMods()
          await saveManagedMods(again.packages, again.natives)
          compare(game + '/revert-idempotent', once.content, (await getActiveProfile()).content)
          const doc = parse(once.content)
          compare(game + '/revert-merged', parse(row.merged), doc)
          compare(
            game + '/preserve-top-level',
            { labels: ['alpha', '中文'], group: { build: 42, enabled: true } },
            doc.custom_extra,
          )
          compare(game + '/preserve-package', { tag: 'legacy', values: [1, 2, 3] }, doc.packages[0].row_extension)
          compare(game + '/preserve-native', { channel: 'test', paths: ['a', 'b'] }, doc.natives[0].user_options)
        } finally {
          await activateProfile('default')
        }
        compare(game + '/default-untouched', original.content, (await getActiveProfile()).content)
        compare(game + '/state-untouched', changed, plain(await loadSavedModsState()))
        for (const v of ['v1', 'v2']) {
          const zip = managed.bundles[v]
          const label = game + '/zip-' + v
          for (const key of ['files', 'bytes', 'skipped'])
            compare(label + '/' + key, row.bundles[v][key], zip.packed[key])
          const pathToRustZip = path.join(getGameWorkspaceDir(), 'outputs', 'rust-' + v + '.zip')
          const restored = await importBundle(pathToRustZip, async (plan) => {
            compare(label + '/bundle', true, plan.bundled)
            compare(label + '/unresolved', 0, plan.unresolved)
            return 'new'
          })
          assert.ok(restored)
          compare(label + '/still-default', 'default', (await getActiveProfile()).id)
          const targets = new Set<string>()
          try {
            for (const [direction, id] of [
              ['ts-to-rust', zip.id],
              ['rust-to-ts', restored.id],
            ]) {
              const item = await getProfile(id)
              assert.ok(item.modsPath)
              const parent = path.join(getGameWorkspaceDir(), 'profile-mods')
              assert.equal(path.dirname(item.modsPath), parent)
              assert.match(path.basename(item.modsPath), /^[a-f0-9-]{36}$/)
              targets.add(item.modsPath)
              await activateProfile(id)
              compare(label + '/' + direction, zip.state, plain(await readManagedMods()))
              compare(
                label + '/' + direction + '/snapshot',
                expectedNativeScan(plain(await scanModsDirectory()), ['Base', 'Overlay']),
                zip.scan,
              )
              const doc = parse(item.content)
              compare(label + '/' + direction + '/offline', false, doc.start_online)
              compare(label + '/' + direction + '/extension', parse(row.named).custom_extra, doc.custom_extra)
              for (const file of [
                'Base/parts/hero.dcx',
                'Overlay/PARTS/Hero.dcx',
                'Engine/Loader.dll',
                'Engine/Bridge.dll',
              ]) {
                compare(
                  label + '/' + direction + '/' + file,
                  read(path.join(getDefaultModsDir(), file)),
                  read(path.join(item.modsPath, file)),
                )
              }
              compare(
                label + '/' + direction + '/metadata',
                false,
                fs.existsSync(path.join(item.modsPath, 'Base/.nmodm-version.json')),
              )
            }
          } finally {
            await activateProfile('default')
          }
          compare(label + '/two-isolated-folders', 2, targets.size)
        }
      })
      for (const v of ['v1', 'v2']) {
        compare(game + '/export-default-' + v, parse(row.defaults[v]), parse(managed.defaults[v]))
        compare(game + '/export-' + v, parse(row.exported[v]), parse(managed.exported[v]))
        compare(game + '/reopen-' + v, parse(managed.exported[v]), managed.reopened[v])
        compare(game + '/ts-to-rust-' + v, parse(row.exported[v]), comparable(managed.foreign[v]))
      }
    }
    assert.equal(row.docs.length, result.docs.length)
    for (let k = 0; k < row.docs.length; k++) {
      const test = row.docs[k],
        actual = result.docs[k]
      const which = game + '/' + test.name
      outcome(which + '/parse', test.parsed, actual.parsed)
      for (const v of ['v1', 'v2']) {
        if (!test[v]) continue
        outcome(which + '/' + v, test[v], actual[v], parse)
        if (test[v].ok)
          outcome(which + '/rust-read-' + v, { ok: true, value: parse(test[v].value) }, actual['read_' + v], comparable)
      }
    }
  }
  compare(
    'generated-dag-regression',
    [30, 646, 13, 17, 69],
    [
      expected.orders.filter((row: Data) => row.name.startsWith('generated-')).length,
      enabledEdges,
      tieChanges,
      reversedGraphs,
      reversedEdges,
    ],
  )
  console.log(
    'Cross-language checks ' +
      checks +
      ' · games ' +
      ids.length +
      ' · order cases ' +
      expected.orders.length +
      ' · unexpected differences ' +
      errors.length,
  )
  console.log(
    '30 generated DAGs · ' +
      enabledEdges +
      ' active edges · ' +
      tieChanges +
      ' tie-only changes · ' +
      reversedGraphs +
      ' graphs with ' +
      reversedEdges +
      ' ME3 inversions',
  )
  if (errors.length) throw Error(errors.slice(0, 25).join('\n'))
}

async function rollback() {
  const expected = JSON.parse(read(output))
  assert.equal(expected.nonce, nonce)
  for (const row of expected.games) {
    await runForGame(row.game, async () => {
      assert.equal((await getActiveProfile()).id, 'default')
      assert.equal(read(getDefaultMe3ConfigPath()), row.original)
      assert.deepEqual(plain(await loadSavedModsState()), row.saved)
      assert.deepEqual(plain(await scanModsDirectory()), row.scan)
      assert.equal((await getProfile(row.legacyId)).content, row.named)
      await activateProfile(row.legacyId)
      try {
        assert.deepEqual(plain(await readManagedMods()), row.managed)
      } finally {
        await activateProfile('default')
      }
    })
  }
  console.log('Pre-upgrade snapshot restored and reopened by legacy TS for all five games')
}

async function main() {
  if (process.argv[2] === 'verify') return verify()
  if (process.argv[2] === 'rollback') return rollback()
  assert.equal(process.argv[2], 'generate')
  const games: Data[] = []
  for (const id of ids) games.push(await runForGame(id, () => setup(id)))
  write(output, JSON.stringify({ nonce, games, orders: orderFixtures() }))
  console.log(
    'Prepared ' +
      games.reduce((count, item) => count + item.docs.length, 0) +
      ' TS profile cases in a disposable workspace',
  )
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
