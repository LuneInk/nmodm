import type { InstallDecision } from '../../../../shared/managerJobs'
import type { VaultCatalog, VaultPreview, VaultRequest, VaultVersion } from '../../../../shared/vault'

export type SavedVersion = VaultCatalog['backups'][number]
export type Family = {
  key: string
  name: string
  installed?: VaultVersion
  backups: SavedVersion[]
  rule?: VaultCatalog['rules'][number]
}

// Historic versions can outlive their current install. Keep rule-only entries
// reachable too, so a stale choice can always be forgotten.
export function families(data: VaultCatalog, english: boolean): Family[] {
  const groups = new Map<string, Family>()
  const group = (name: string) => {
    const key = name.toLowerCase()
    const found = groups.get(key)
    if (found) return found
    const next: Family = { name, key, backups: [] }
    groups.set(key, next)
    return next
  }
  for (const entry of data.installed) group(entry.name).installed = entry
  for (const entry of data.backups) group(entry.name).backups.push(entry)
  for (const entry of data.rules) group(entry.name).rule = entry
  const collator = new Intl.Collator(english ? 'en' : 'zh-CN', { numeric: true, sensitivity: 'base' })
  return Array.from(groups.values()).sort(
    (a, b) => Number(!!b.installed) - Number(!!a.installed) || collator.compare(a.name, b.name),
  )
}

export function matches(group: Family, query: string) {
  const term = query.trim().toLowerCase()
  const has = (row: VaultVersion) => [row.version, row.origin, row.variant].some((s) => s?.toLowerCase().includes(term))
  return group.key.includes(term) || (group.installed && has(group.installed)) || group.backups.some(has)
}

export type Draft = {
  preview: VaultPreview
  name: string
  version: string
  merge: boolean
  remember: boolean
  chosen: boolean
  enable?: boolean
}

export function draft(preview: VaultPreview, prior?: Draft, choice?: string): Draft {
  const same = prior?.preview.name === preview.name && prior.preview.source === preview.source
  return {
    preview,
    name: preview.name,
    version: prior?.version ?? preview.version,
    merge: same ? prior.merge : preview.merge,
    remember: same ? prior.remember : (preview.rememberChoice ?? preview.remembered),
    chosen:
      preview.chosen ?? (preview.variants.length < 2 || preview.remembered || (same && choice === preview.variant)),
  }
}

export function canEnableInstall(preview: VaultPreview) {
  return !preview.replaces && !preview.conflictingRegulations?.length && !!preview.enableRevision
}

export function installRequest(edit: Draft): Extract<VaultRequest, { action: 'install' }> | null {
  const { preview, name, version, chosen, merge, remember } = edit
  if (preview.profile || !chosen || !name.trim() || name.trim() !== preview.name || !preview.revision) {
    return null
  }
  return {
    action: 'install',
    source: preview.source,
    name: preview.name,
    variant: preview.variant,
    revision: preview.revision,
    version: version.trim(),
    ...(edit.enable && canEnableInstall(preview) ? { enableRevision: preview.enableRevision } : {}),
    merge,
    remember,
  }
}

export function needsDllConsent({ preview, enable }: Draft): boolean {
  return !!preview.dlls.length && (!!enable || preview.replaces || !!preview.references.length)
}

// Previews can be refreshed, but approval is valid for just one review.
export function reviewDecision(edit: Draft, trusted: boolean, refresh?: { variant?: string }): InstallDecision | null {
  const { preview, name, version, merge, remember } = edit
  if (!name.trim()) return null
  const data = { name: name.trim(), version: version.trim(), revision: preview.revision, merge, remember }
  if (refresh) return { ...data, variant: refresh.variant }
  const request = installRequest(edit)
  if (!request || (edit.enable && !request.enableRevision)) return null
  const consent = needsDllConsent(edit)
  if (consent && (!trusted || !preview.dllApproval)) return null
  return {
    ...data,
    variant: request.variant,
    ...(request.enableRevision ? { enableRevision: request.enableRevision } : {}),
    ...(consent ? { dllApproval: preview.dllApproval } : {}),
  }
}
