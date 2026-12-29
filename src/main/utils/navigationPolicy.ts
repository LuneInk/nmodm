import { pathToFileURL } from 'url'

export const DEVELOPMENT_ORIGIN = 'http://localhost:5173'

export function isAllowedNavigation(value: string, development: boolean, rendererFile: string): boolean {
  try {
    const url = new URL(value)
    if (url.username || url.password) return false
    if (development) return url.origin === DEVELOPMENT_ORIGIN
    url.hash = ''; url.search = ''
    return url.href === pathToFileURL(rendererFile).href
  } catch { return false }
}

export function externalWebUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('外部链接必须为 HTTP(S) URL')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('仅允许打开 HTTP(S) 网页')
  return url.href
}
