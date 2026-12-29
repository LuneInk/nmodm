/** Renderer-facing subset. The desktop host supplies the real game and workspace. */
export type VersionImpact = { references: string[]; active: boolean; revision: string }
export type InstallStatus = {
  enabledProfile?: string
  enabledProfileId?: string
  enableError?: string
  conflictingRegulations?: string[]
}
export type VaultRequest =
  | { action: 'pick'; folder: boolean }
  | { action: 'list' | 'recover' }
  | { action: 'impact'; name: string }
  | { action: 'review'; source: string; name?: string }
  | { action: 'inspect'; source: string; name?: string; variant?: string }
  | {
      action: 'install'
      source: string
      revision: string
      name: string
      variant: string
      merge: boolean
      remember: boolean
      enableRevision?: string
      version?: string
    }
  | { action: 'switch'; id: string; name: string; revision: string; impactRevision?: string }
  | { action: 'remove' | 'forget'; name: string; revision: string; impactRevision?: string }

export interface VaultVersion {
  name: string
  version: string
  kind: string
  date: number
  variant?: string
  origin?: string
  multipleRegulations?: boolean
}

export interface VaultCatalog {
  revision: string
  installed: VaultVersion[]
  backups: (VaultVersion & { id: string })[]
  rules: Array<{ name: string; variant: string; merge: boolean }>
  recovered: string[]
  skipped?: Array<{ name: string; id?: string }>
}

export interface VaultPreview extends InstallStatus {
  chosen?: boolean
  rememberChoice?: boolean
  dllApproval?: string
  skippedScripts?: number
  suggestedName?: boolean
  enableRevision?: string
  enableProfile?: string
  source: string
  revision: string
  name: string
  kind: string
  replaces: boolean
  bytes: number
  files: number
  variant: string
  variants: string[]
  remembered: boolean
  drift?: boolean
  merge: boolean
  merged?: number
  version: string
  dlls: string[]
  configs: string[]
  references: string[]
  profile?: string
}
