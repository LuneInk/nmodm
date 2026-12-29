import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type {
  ComparisonResult,
  DiagnosticGraph,
  DiagnosticManifest,
  DiagnosticReport,
  TrialRound,
} from '../../../../shared/diagnostics'
import { adjacent, parseProgress, shareText } from './helpers'
import { Preflight } from './Preflight'
import { DependencyGraph } from './DependencyGraph'
import { Comparison } from './Manifests'
import { TrialGroups } from './Troubleshoot'

const graph: DiagnosticGraph = {
  nodes: [
    { key: 0, rank: 1, kind: 'package', title: 'Base <svg onclick="bad()">', status: 'ok' },
    { key: 1, rank: 2, kind: 'package', title: 'Patch', status: 'ok' },
    { key: 2, rank: 3, kind: 'package', title: 'Textures', status: 'ok' },
  ],
  edges: [
    { from: 0, to: 1, optional: false },
    { from: 1, to: 2, optional: true },
  ],
}
const t = (zh: string) => zh
const en = (_zh: string, text: string) => text
const digest = 'a'.repeat(64)

describe('diagnostic UI', () => {
  it('renders the blocked status with a bilingual fix action without exposing a trusted snapshot', () => {
    const report: DiagnosticReport = {
      graph,
      engine: 'me3',
      ok: false,
      warnings: 0,
      errors: 1,
      issues: [{ severity: 'error', code: 'missing', target: 'mods', zh: '资源缺失', en: 'Missing package' }],
      save: null,
      regulations: [],
      baseline: { private: 'secret-marker' },
      canCompare: false,
      canBisect: false,
      externalPack: false,
    }
    const html = renderToStaticMarkup(createElement(Preflight, { report, t, onFix: () => {} }))
    expect(html).toContain('启动前需要修复')
    expect(html).toContain('管理 Mod')
    expect(html).not.toContain('secret-marker')
    expect(renderToStaticMarkup(createElement(Preflight, { report, t: en, onFix: () => {} }))).toContain('Manage mods')
  })
  it('preserves arrows, optional rules, accessible controls and escaped node titles', () => {
    expect(adjacent(graph, 1)).toEqual({
      before: [{ node: graph.nodes[0], optional: false }],
      after: [{ node: graph.nodes[2], optional: true }],
    })
    const html = renderToStaticMarkup(createElement(DependencyGraph, { graph, t: en, opaque: false }))
    expect(html).toContain('Earlier')
    expect(html).toContain('Later')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('Base &lt;svg')
    expect(html).not.toContain('<svg onclick=')
  })
  it('opens a late dependency on its own page and points external pack users to the launcher', () => {
    const nodes = Array.from({ length: 62 }, (_, key) => ({ ...graph.nodes[0], title: 'Node-' + key, key }))
    const sparse = { nodes, edges: [{ from: 61, to: 60, optional: false }] }
    const html = renderToStaticMarkup(createElement(DependencyGraph, { graph: sparse, t: en, opaque: false }))
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('Node-61')
    expect(html).not.toContain('Node-0')
    const pack = renderToStaticMarkup(
      createElement(DependencyGraph, { graph: { nodes: [], edges: [] }, t: en, opaque: true }),
    )
    expect(pack).toContain('linked pack and engine settings')
    expect(pack).not.toContain('Enable and save mods')
  })
  it('keeps the previous digest after a removed override and does not report unreadable data as absent', () => {
    const report: DiagnosticReport = {
      graph,
      engine: 'yafsml',
      ok: false,
      warnings: 0,
      errors: 1,
      externalPack: true,
      issues: [{ severity: 'error', code: 'regulation-unreadable', target: 'engines', zh: '不可读', en: 'Unreadable' }],
      save: {
        mode: 'default',
        exists: null,
        lastLaunch: 1,
        sameSlotLaunch: 1,
        slotChanged: false,
        regulationChanged: true,
        previousRegulation: digest,
      },
      regulations: [],
      canCompare: false,
      canBisect: false,
    }
    const html = renderToStaticMarkup(createElement(Preflight, { report, t: en, onFix: () => {} }))
    expect(html).toContain('linked pack')
    expect(html).toContain('Engines')
    expect(html).toContain('Previous recorded gameplay hash')
    expect(html).toContain(digest)
    expect(html).not.toContain('No custom regulation.bin detected')
  })
  it('never serializes extra local fields into a shared manifest', () => {
    const entry = {
      kind: 'native' as const,
      id: digest,
      settings: digest,
      sha256: digest,
      files: 1,
      bytes: 8,
      path: 'hidden-name',
    }
    const manifest: DiagnosticManifest & { localPath: string } = {
      schema: 'nmodm-session-v1',
      game: 'elden-ring',
      engine: 'me3',
      flags: digest,
      engineVersion: null,
      gameVersion: null,
      entries: [entry],
      checksum: digest,
      localPath: 'hidden-name',
    }
    expect(shareText(manifest)).not.toContain('hidden-name')
    const v2 = shareText({ ...manifest, schema: 'nmodm-session-v2' })
    expect(v2).toContain('nmodm-session-v2')
    expect(v2).not.toContain('hidden-name')
    expect(() => shareText({ ...manifest, schema: 'nmodm-session-v3' as DiagnosticManifest['schema'] })).toThrow()
    expect(() => shareText({ ...manifest, engineVersion: 'local-path' })).toThrow()
    expect(() => shareText({ ...manifest, entries: [{ ...entry, id: 'local-path' }] })).toThrow()
  })
  it('shows missing version information and both participants’ ranks', () => {
    const result: ComparisonResult = {
      same: false,
      total: 1,
      localChecksum: digest,
      peerChecksum: digest,
      versionKnown: false,
      optionsKnown: true,
      differences: [{ code: 'order', kind: 'native', label: 'plugin.dll', localRank: 2, peerRank: 1 }],
    }
    const html = renderToStaticMarkup(createElement(Comparison, { result, t: en }))
    expect(html).toContain('Different order')
    expect(html).toContain('Here #2')
    expect(html).toContain('Peer #1')
    expect(html).toContain('version information is unavailable')
  })
  it('marks older manifests and missing versions as incomplete even for identical files', () => {
    const result: ComparisonResult = {
      same: false,
      total: 0,
      localChecksum: digest,
      peerChecksum: digest,
      versionKnown: true,
      optionsKnown: false,
      differences: [],
    }
    const render = (overrides: Partial<ComparisonResult>) =>
      renderToStaticMarkup(createElement(Comparison, { result: { ...result, ...overrides }, t: en }))
    expect(render({})).toContain('multiplayer manifests in v2 format')
    expect(render({})).not.toContain('0 differences')
    expect(render({ same: true })).toContain('still need confirmation')
    expect(render({ same: true, optionsKnown: true, versionKnown: false })).toContain('still need confirmation')
    expect(render({ same: true, optionsKnown: true })).toContain('All compared items match.')
    expect(render({ total: 1, optionsKnown: true, differences: [{ code: 'flags' }] })).toContain(
      'Different launch or pack settings',
    )
  })
  it('persists only bounded trial answers and fingerprints', () => {
    expect(parseProgress('{"broken":')).toBeNull()
    expect(parseProgress(JSON.stringify({ fingerprint: digest, answers: ['anything'] }))).toBeNull()
    expect(parseProgress(JSON.stringify({ fingerprint: digest, answers: Array(49).fill('clear') }))).toBeNull()
    const progress = { fingerprint: digest, answers: ['fault', 'clear'] }
    expect(parseProgress(JSON.stringify({ ...progress, packages: ['private-label'] }))).toEqual(progress)
    const round: TrialRound = {
      stage: 'test',
      groups: [[0, 1], [2]],
      nodes: graph.nodes,
      candidates: [0, 1],
      selected: [0],
      complement: false,
      selection: null,
      answers: [],
      fingerprint: digest,
    }
    const html = renderToStaticMarkup(createElement(TrialGroups, { round, t }))
    expect(html).toContain('Patch')
    expect(html).not.toContain('Textures')
  })
})
