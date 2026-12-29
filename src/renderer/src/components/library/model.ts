import type { InstallStatus } from '../../../../shared/vault'
import type { ProfileSummary } from '../../../../shared/profiles'

export interface Source {
  id: string
  domain: string
  version: string
  fileId?: number
  filename?: string
  latest?: string
  checked?: number
  inferred?: boolean
}
export interface Installed {
  name: string
  kind: string
  nexus?: Source
}
export interface LibraryCatalog {
  installed: Installed[]
  backups: Array<{ id: string; name: string; date: number }>
}
export type InstallResult = InstallStatus & { name: string; kind: string; merged?: number; profile?: ProfileSummary }
export interface PublishedFile {
  id: number
  name: string
  version?: string
  label?: string
  browserOnly?: boolean
  estimatedBytes?: number
  size?: number
}
export interface NexusMod {
  name: string
  id: string
  author: string
  version: string
}
export interface ModDetails extends NexusMod {
  image: string | null
  updated: string
  downloads: number
  endorsements: number
  summary: string
}
export interface Account {
  user: { name: string; premium: boolean; remembered: boolean } | null
  sso: boolean
}
export interface ModFiles {
  files: Array<{ name: string; config: boolean; size: number }>
  truncated: boolean
}
export interface CommunityCatalog {
  revision: string
  time: number
  stale?: boolean
  entries: Array<{ name: string; file: string; size: number; script: boolean }>
}
export const prettySize = (bytes: number) =>
  bytes < 1024
    ? bytes + ' B'
    : bytes < 1048576
      ? (bytes / 1024).toFixed(1) + ' KiB'
      : bytes < 1024 ** 3
        ? (bytes / 1048576).toFixed(1) + ' MiB'
        : (bytes / 1024 ** 3).toFixed(2) + ' GiB'
export const publishedSize = ({ size, estimatedBytes }: PublishedFile) =>
  size ? prettySize(size) : estimatedBytes ? '≈ ' + prettySize(estimatedBytes) : ''
export const fileLabel = (file: string) => file.split(/[\\/]/).pop() || file
export const changed = (m: Installed) =>
  !!(m.nexus?.version && m.nexus.latest && m.nexus.version.toLowerCase() !== m.nexus.latest.toLowerCase())
