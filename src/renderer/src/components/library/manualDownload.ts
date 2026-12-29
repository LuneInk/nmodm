import type { GameId } from '../../../../shared/games'
import type { Inbox } from '../../hooks/useDownloads'

type Target = { profileId: string; modsPath: string }
type Context = {
  gameId: GameId
  folder?: string | null
  current: () => Promise<Target>
  choose: (target: Target) => Promise<Inbox | null>
  valid: () => boolean
  update: (next: Inbox) => void
  track: (game: GameId, mod: string, file: number, target: Target & { folder: string }) => Promise<unknown>
}

// Carry the original file through the native picker. Never pick up a different
// result from the search page after the picker returns.
export async function manualDownload(ctx: Context, mod: string, file: number) {
  const { profileId, modsPath } = await ctx.current()
  const target = { profileId, modsPath }
  let folder = ctx.folder
  if (!ctx.valid()) return 'changed'
  if (!folder) {
    const chosen = await ctx.choose(target)
    if (!chosen?.folder) return 'cancelled'
    if (!ctx.valid()) return 'changed'
    ctx.update(chosen)
    folder = chosen.folder
    const next = await ctx.current()
    if (!ctx.valid() || next.profileId !== target.profileId || next.modsPath !== target.modsPath) return 'changed'
  }
  await ctx.track(ctx.gameId, mod, file, { ...target, folder })
  return 'tracked'
}
