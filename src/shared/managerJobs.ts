import type { VaultPreview } from './vault'

// Only the host's cancellation response is silent. Network failures, cleanup
// errors and filenames containing words like "Abort" must reach the user.
export function isJobCancellation(error: unknown) {
  return error instanceof Error && /^(?:Cancelled(?:\s*\/\s*已取消)?|已取消)$/i.test(error.message.trim())
}

export type InstallDecision = Pick<VaultPreview, 'name' | 'version' | 'revision' | 'merge'> & {
  variant?: string
  remember: boolean
  enableRevision?: string
  dllApproval?: string
}

export type JobPhase = 'prepare' | 'download' | 'inspect' | 'extract' | 'copy' | 'pack' | 'check' | 'commit'
export interface JobQuestion {
  id: number
  title: string
  detail: string
  choices: string[]
  dangerous?: boolean
  install?: VaultPreview
}
export interface JobView {
  phase: JobPhase
  name: string
  done: number
  total: number
  cancellable: boolean
  question?: JobQuestion
}
