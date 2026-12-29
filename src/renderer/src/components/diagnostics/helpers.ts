import type { DiagnosticGraph, DiagnosticManifest, TrialProgress } from '../../../../shared/diagnostics'

export type Translate = (zh: string, en: string) => string
export const maxManifest = 2 * 1024 * 1024
const digest = /^[0-9a-f]{64}$/

export function parseProgress(value: string | null): TrialProgress | null {
  if (!value || value.length > 1024) return null
  try {
    const parsed = JSON.parse(value)
    if (
      typeof parsed?.fingerprint !== 'string' ||
      !digest.test(parsed.fingerprint) ||
      !Array.isArray(parsed.answers) ||
      parsed.answers.length > 48 ||
      parsed.answers.some((answer: unknown) => answer !== 'fault' && answer !== 'clear')
    )
      return null
    return { fingerprint: parsed.fingerprint, answers: parsed.answers }
  } catch {
    return null
  }
}

export function adjacent(graph: DiagnosticGraph, key: number) {
  return {
    before: graph.edges
      .filter((edge) => edge.to === key)
      .map(({ from, optional }) => ({ node: graph.nodes[from], optional })),
    after: graph.edges
      .filter((edge) => edge.from === key)
      .map(({ to, optional }) => ({ node: graph.nodes[to], optional })),
  }
}

/** Deny accidental future sharing of local-only additions to the native response. */
export function shareText(manifest: DiagnosticManifest) {
  const bad = 'Malformed manifest / 联机清单格式无效'
  const { schema, game, engine, engineVersion, gameVersion, flags, checksum } = manifest
  const valid = (s: unknown) => typeof s === 'string' && digest.test(s)
  if (
    !['nmodm-session-v1', 'nmodm-session-v2'].includes(schema) ||
    !['me3', 'yafsml'].includes(engine) ||
    !['elden-ring', 'nightreign', 'sekiro', 'ds3', 'armoredcore6'].includes(game) ||
    !valid(checksum) ||
    !valid(flags) ||
    (engineVersion !== null && !valid(engineVersion)) ||
    (gameVersion !== null && !valid(gameVersion)) ||
    !Array.isArray(manifest.entries) ||
    manifest.entries.length > 4096
  )
    throw Error(bad)
  const entries = manifest.entries.map(({ kind, id, sha256, settings, bytes, files }) => {
    if (
      !['package', 'native', 'zip'].includes(kind) ||
      ![id, sha256, settings].every(valid) ||
      !Number.isSafeInteger(bytes) ||
      !Number.isSafeInteger(files) ||
      bytes < 0 ||
      files < 0
    )
      throw Error(bad)
    return { kind, id, sha256, settings, bytes, files }
  })
  const text = JSON.stringify({ schema, game, engine, engineVersion, gameVersion, flags, entries, checksum })
  if (text.length > maxManifest) throw Error(bad)
  return text
}
