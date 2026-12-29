/** Profile labels use the same UTF-16 limit as the native index. */
export function suggestProfileName(base: string, profiles: ReadonlyArray<{ name?: string }>): string {
  const existing = new Set(profiles.map((p) => p.name?.trim().toLowerCase()))
  const fit = (suffix: string) => {
    let prefix = ''
    for (const character of base.trim()) {
      if (prefix.length + character.length + suffix.length > 80) break
      prefix += character
    }
    return prefix.trimEnd() + suffix
  }
  let label = fit('')
  for (let i = 2; existing.has(label.toLowerCase()); i++) label = fit(' ' + i)
  return label
}
