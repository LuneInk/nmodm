function rejectResponse(value: unknown): never {
  const failure = value as { error?: unknown; message?: unknown } | null
  for (const detail of [failure?.error, failure?.message]) {
    if (typeof detail === 'string' && detail.trim()) throw Error(detail)
  }
  throw Error('Invalid response from the desktop app / 桌面程序返回的数据无效')
}

export function pickedGamePath(value: unknown): string | null {
  if (value === null || value === '') return null
  if (typeof value === 'string' && value.trim()) return value
  return rejectResponse(value)
}

// The host reports command errors as { success: false, error }. Only legacy
// calls whose success type has no such envelope need to reject instead.
export function nativeResponse(channel: string, args: unknown[], value: unknown): unknown {
  const field = (value ?? {}) as Record<string, unknown>
  const name = channel === 'games:invoke' ? args[1] : channel
  let valid: boolean
  switch (name) {
    case 'games:browse':
    case 'config:browse-game-path':
    case 'config:get-game-path':
      return pickedGamePath(value)
    case 'app:version':
      valid = typeof value === 'string'
      break
    case 'i18n:get-language':
      valid = typeof field.language === 'string'
      break
    case 'quick-launch:get-params':
      valid = Array.isArray(field.params) && field.params.every((param) => typeof param === 'string')
      break
    case 'mods:preview-config':
      valid = typeof field.content === 'string'
      break
    case 'config:get-game-info':
      valid = typeof field.gamePathValid === 'boolean'
      break
    case 'config:check-system':
      valid = ['vcredist', 'directx', 'dotnet'].every((key) => typeof field[key] === 'boolean') &&
        Array.isArray(field.details) && field.details.every((detail) => typeof detail === 'string')
      break
    case 'config:get-software-paths':
      valid = ['me3Path', 'easyTierPath', 'onlineFixPath', 'eslPath'].every(
        (key) => field[key] === null || typeof field[key] === 'string',
      )
      break
    case 'nighter:is-installed':
      valid = typeof field.installed === 'boolean'
      break
    case 'me3:get-status':
      valid = typeof field.portableInstalled === 'boolean' && typeof field.fullInstalled === 'boolean'
      break
    case 'easytier-tool:get-status':
      valid = typeof field.installed === 'boolean'
      break
    case 'me3:get-latest':
    case 'easytier-tool:get-latest':
      valid = typeof field.tagName === 'string'
      break
    default:
      return value
  }
  if (!valid || field.success === false) rejectResponse(value)
  return value
}
