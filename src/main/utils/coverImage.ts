import { nativeImage } from 'electron'

export const COVER_BYTES = 12 * 1024 * 1024
export const invalidCover =
  '请选择有效的 JPG 或 PNG 图片（最大 12 MiB、2400 万像素） / Choose a valid JPG or PNG up to 12 MiB and 24 megapixels'
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

// Bound decoded memory before asking Chromium to decompress an image. Only
// accept PNG and standard sequential/progressive JPEG, regardless of extension.
export function coverDimensions(bytes: Buffer) {
  if (bytes.length < 33 || bytes.length > COVER_BYTES) return null
  let width = 0,
    height = 0
  const isPng = bytes.subarray(0, 8).equals(png)
  if (isPng && bytes.readUInt32BE(8) === 13 && bytes.toString('latin1', 12, 16) === 'IHDR') {
    width = bytes.readUInt32BE(16)
    height = bytes.readUInt32BE(20)
  } else if (bytes.readUInt16BE(0) === 0xffd8) {
    let i = 2
    while (i < bytes.length && bytes[i] === 0xff) {
      while (bytes[i] === 0xff) i++
      if (i + 3 > bytes.length) return null
      const marker = bytes[i++]
      const length = bytes.readUInt16BE(i)
      if (length < 2 || i + length > bytes.length || marker === 0xda || marker === 0xd9) return null
      if (marker >= 0xc0 && marker <= 0xc2) {
        if (length < 8) return null
        height = bytes.readUInt16BE(i + 3)
        width = bytes.readUInt16BE(i + 5)
        break
      }
      i += length
    }
  }
  if (!width || !height || width > 8192 || height > 8192 || width * height > 24_000_000) return null
  return { width, height, mime: isPng ? 'image/png' : 'image/jpeg' }
}

export function decodeCover(bytes: Buffer, hero: boolean) {
  const info = coverDimensions(bytes)
  if (!info) return null
  // Don't mistake Steam's icons, blurred backdrops or store capsules for a hero.
  const ratio = info.width / info.height
  if (hero && (info.width < 800 || ratio < 2.8 || ratio > 3.4)) return null
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) return null
  const { width, height } = image.getSize()
  if (width !== info.width || height !== info.height) return null
  return { bytes, image, mime: info.mime }
}

export type CoverImage = NonNullable<ReturnType<typeof decodeCover>>
export function resizedJpeg({ image }: CoverImage, maxWidth: number, maxHeight: number) {
  const { width, height } = image.getSize()
  const scale = Math.min(1, maxWidth / width, maxHeight / height)
  const picture =
    scale === 1
      ? image
      : image.resize({
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
          quality: 'best',
        })
  return picture.toJPEG(maxWidth <= 400 ? 83 : 92)
}
