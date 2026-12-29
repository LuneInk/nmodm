// Per-game UI memory only. Inventories, file contents and jobs must always be re-read.
export interface WorkspaceSession {
  scope: string
  query: string
  installation?: string
  filter: string
  key: string
  tab: 'details' | 'conflicts' | 'toml'
  conflictSource: string
  fold: { packages: boolean; natives: boolean }
  pageIndex: number
  collapsed: Set<string>
  scrollTop: number
  inspectorTop: number
  docked: boolean
}
