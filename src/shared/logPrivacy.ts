// Only alter the clipboard copy. An engine can emit arbitrary free-form
// output, so this is a privacy aid, never a promise that a log is anonymous.
const sensitiveField =
  /(?:\b(?:args?|argv|cmdline|commandline|executable|cwd|authorization|cookie|password|passwd|passphrase|bearer|(?:access|refresh|session|auth|api)?[-_ ]?token|(?:network|client)?[-_ ]?secret|(?:x-)?api[-_ ]?key|room[-_ ]?code|steam[-_ ]?id(?:64)?|user[-_ ]?name|account[-_ ]?id)\b|密码|口令|房间码|令牌|密钥|用户名)["']?(?:\s*[:=]|\s+)/i
const privateLocation = /(?:[a-z]:[\\/]|\\\\|(?:https?|file|esr|nxm|steam):\/\/|\/(?:Users|home)\/)/i
const networkIdentity = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b\d{16,20}\b/g

export function logForClipboard(text: string, hidden: string): string {
  return text
    .split(/\r\n?|\n/)
    .map((line) => {
      // A quoted value or a path may itself contain spaces or delimiters.
      // Keep the diagnostic prefix, hide the remainder of the line.
      const field = line.search(sensitiveField)
      const path = line.search(privateLocation)
      const start = field < 0 ? path : path < 0 ? field : Math.min(field, path)
      const prefix = start < 0 ? line : line.slice(0, start)
      return prefix.replace(networkIdentity, () => hidden) + (start < 0 ? '' : hidden)
    })
    .join('\n')
}
