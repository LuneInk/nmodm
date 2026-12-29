/** The renderer never provides paths, a trusted profile or launch history. */
export type DiagnosticAction = 'preflight' | 'manifest' | 'compare' | 'bisect'
export type DiagnosticTarget = 'mods' | 'profiles' | 'backup' | 'engines' | 'launch' | 'settings' | 'none'
export type DiagnosticInvoke = (action: DiagnosticAction, payload?: unknown) => Promise<unknown>
export type TrialAnswer = 'fault' | 'clear'
export interface TrialProgress {
  fingerprint: string
  answers: TrialAnswer[]
}
export interface DiagnosticTrial extends TrialProgress {
  packages: string[]
  natives: string[]
}
export interface DiagnosticsPanelProps {
  gameId: string
  profileId: string
  initialKind?: EntryKind
  profileName?: string
  invoke: DiagnosticInvoke
  onFix?: (target: DiagnosticTarget) => void
  onTrial?: (selection: DiagnosticTrial) => Promise<void>
  onBusyChange?: (busy: boolean) => void
}
export interface DiagnosticIssue {
  code: string
  severity: 'error' | 'warning' | 'info'
  target: DiagnosticTarget
  zh: string
  en: string
}
type EntryKind = 'package' | 'native'
export interface DependencyNode {
  key: number
  title: string
  kind: EntryKind
  rank: number | null
  status: 'ok' | 'missing' | 'invalid' | 'cycle'
}
export interface DependencyEdge {
  from: number
  to: number
  optional: boolean
}
export interface DiagnosticGraph {
  nodes: DependencyNode[]
  edges: DependencyEdge[]
}
export interface DiagnosticReport {
  effectiveMemPatch?: boolean
  detectedGamePath?: string | null
  ok: boolean
  errors: number
  warnings: number
  issues: DiagnosticIssue[]
  graph: DiagnosticGraph
  engine: 'me3' | 'yafsml'
  save: {
    mode: 'plugin' | 'custom' | 'default'
    exists: boolean | null
    lastLaunch: number | null
    sameSlotLaunch: number | null
    slotChanged: boolean
    regulationChanged: boolean
    previousRegulation: string | null
  } | null
  regulations: { owner: string; sha256: string }[]
  canCompare: boolean
  canBisect: boolean
  externalPack: boolean
  baseline?: unknown
}
export interface DiagnosticManifest {
  schema: 'nmodm-session-v1' | 'nmodm-session-v2'
  checksum: string
  entries: { kind: EntryKind | 'zip'; id: string; sha256: string; settings: string; files: number; bytes: number }[]
  engine: string
  game: string
  engineVersion: string | null
  gameVersion: string | null
  flags: string
}
export interface ComparisonResult {
  same: boolean
  total: number
  localChecksum: string
  peerChecksum: string
  versionKnown: boolean
  optionsKnown: boolean
  differences: {
    code:
      | 'game'
      | 'gameVersion'
      | 'engine'
      | 'engineVersion'
      | 'flags'
      | 'missingPeer'
      | 'missingLocal'
      | 'content'
      | 'settings'
      | 'order'
    kind?: EntryKind | 'zip'
    label?: string
    localRank?: number
    peerRank?: number
  }[]
}
export interface TrialRound extends TrialProgress {
  stage: 'test' | 'suspect' | 'interaction' | 'notReproduced'
  groups: number[][]
  nodes: Pick<DependencyNode, 'title' | 'kind'>[]
  candidates: number[]
  selected: number[]
  complement: boolean
  selection: DiagnosticTrial | null
}
