// For display and clipboard only. Explorer is opened through the scoped game:open-mods command.
export function modLocation(root: string, source: string, external: boolean) {
  if (!root || external || /^(?:[A-Za-z]:[\\/]|[\\/])/.test(source)) return source
  const sep = root.includes('\\') ? '\\' : '/'
  return root.replace(/[\\/]+$/, '') + sep + source.replace(/[\\/]+/g, sep)
}
