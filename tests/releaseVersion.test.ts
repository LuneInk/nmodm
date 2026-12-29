import { expect, it } from 'vitest'
import { newerRelease } from '../src/shared/releaseVersion'

it.each([
  ['v1.3.0', '1.3.0-beta.1', true],
  ['1.3.0-beta.1', 'v1.3.0', false],
  ['v1.3.0-beta.10', '1.3.0-beta.2', true],
  ['v1.3.0+win64', '1.3.0', false],
  ['v0.14.0', 'v0.9.0', true],
  ['1.0.0', '', false],
  [null, '0.14.0', false],
  ['not-a-release', '0.14.0', false],
])('compares release %s against %s', (candidate, current, expected) => {
  expect(newerRelease(candidate, current)).toBe(expected)
})
