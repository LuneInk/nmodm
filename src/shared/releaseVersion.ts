import valid from 'semver/functions/valid'
import gt from 'semver/functions/gt'

/** Use the same precedence for the app, the toolbox and automatic ME3 selection.
 * An unknown version is not evidence that an update is available. */
export function newerRelease(candidate: unknown, current: unknown): boolean {
  const next = typeof candidate === 'string' && valid(candidate.trim())
  const previous = typeof current === 'string' && valid(current.trim())
  return !!next && !!previous && gt(next, previous)
}
