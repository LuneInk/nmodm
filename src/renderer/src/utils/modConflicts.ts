import type { ModFileConflict } from '../types'

type Partner = { path: string; name: string }
type Neighbors = { wins?: Partner | null; losses?: Partner | null }

// Show a name only when every affected file has the same counterpart.
// A scan can contain 50,000 files. Build this index once per scan, not per row.
export function conflictPartners(files: ModFileConflict[] = []) {
  const index = new Map<string, Neighbors>()
  function add(path: string, direction: keyof Neighbors, other: string, name: string) {
    const row = index.get(path) ?? {}
    const existing = row[direction]
    if (existing === undefined) row[direction] = { path: other, name }
    else if (existing && existing.path !== other) row[direction] = null
    index.set(path, row)
  }
  for (const file of files) {
    for (const loser of file.overwrittenMods) {
      add(loser.modPath, 'losses', file.winningModPath, file.winningModName)
      add(file.winningModPath, 'wins', loser.modPath, loser.modName)
    }
  }
  return index
}

export function involvesMod(file: ModFileConflict, source?: string) {
  return !source || file.winningModPath === source || file.overwrittenMods.some((mod) => mod.modPath === source)
}
