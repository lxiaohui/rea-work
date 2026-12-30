const fs = require('node:fs/promises')
const path = require('node:path')
const sharp = require('sharp')

// A preview target, not an input limit: keep the best usable image if an
// unusual resource cannot reach this size. Originals always remain on disk.
const CONTEXT_IMAGE_PREVIEW_BYTES = 1024 * 1024
const CONTEXT_IMAGE_PREVIEW_EDGE = 3072
const ORIGINAL_MIMES = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const FIRST_FRAME = { page: 0, pages: 1, animated: false, failOn: 'warning' }

function animatedPng(bytes) {
  if (bytes.length < 8 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') return false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    if (length > bytes.length - offset - 12) break
    if (bytes.toString('ascii', offset + 4, offset + 8) === 'acTL' && length >= 8) {
      return bytes.readUInt32BE(offset + 8) > 1
    }
    offset += length + 12
  }
  return false
}

function decodeRgbBmp(bytes) {
  const invalid = message => { throw new Error(`Unable to decode BMP image: ${message}`) }
  if (bytes.length < 54 || bytes.toString('ascii', 0, 2) !== 'BM') invalid('invalid or truncated BMP header')
  const fileSize = bytes.readUInt32LE(2)
  const pixelOffset = bytes.readUInt32LE(10)
  const headerSize = bytes.readUInt32LE(14)
  if (headerSize < 40 || headerSize > bytes.length - 14) invalid('unsupported or truncated DIB header')
  if (pixelOffset < 14 + headerSize || pixelOffset > bytes.length) invalid('pixel offset overlaps the header or exceeds the file')
  const width = bytes.readInt32LE(18)
  const signedHeight = bytes.readInt32LE(22)
  const height = Math.abs(signedHeight)
  const pixels = width * height
  if (width <= 0 || !height || !Number.isSafeInteger(pixels)) invalid('invalid image dimensions')
  // Match sharp's existing default input pixel protection before allocating
  // decoded pixels. This is a decoder safeguard, not a request body byte cap.
  if (pixels > 0x3fff * 0x3fff) invalid('image dimensions exceed the input pixel limit')
  if (bytes.readUInt16LE(26) !== 1) invalid('the BMP must have exactly one color plane')
  const bits = bytes.readUInt16LE(28)
  if (bits !== 24 && bits !== 32) invalid('only 24-bit and 32-bit RGB BMP images are supported')
  if (bytes.readUInt32LE(30) !== 0) invalid('only uncompressed BI_RGB BMP images are supported')
  const rowStride = Math.ceil(width * bits / 32) * 4
  const pixelBytes = rowStride * height
  const declaredImageBytes = bytes.readUInt32LE(34)
  if (fileSize < pixelOffset + pixelBytes || fileSize > bytes.length || pixelBytes > bytes.length - pixelOffset) {
    invalid('invalid file size or truncated pixel data')
  }
  if (declaredImageBytes && (declaredImageBytes < pixelBytes || declaredImageBytes > fileSize - pixelOffset)) {
    invalid('declared image size does not cover valid pixel data')
  }
  const data = Buffer.allocUnsafe(pixels * 3)
  for (let y = 0; y < height; y++) {
    const row = pixelOffset + (signedHeight < 0 ? y : height - y - 1) * rowStride
    for (let x = 0; x < width; x++) {
      const source = row + x * (bits / 8)
      const target = (y * width + x) * 3
      data[target] = bytes[source + 2]
      data[target + 1] = bytes[source + 1]
      data[target + 2] = bytes[source]
      // In BI_RGB 32-bit BMP the fourth byte is reserved, not an alpha channel.
    }
  }
  return { data, width, height, channels: 3 }
}

async function prepareContextImage(filePath, { targetBytes = CONTEXT_IMAGE_PREVIEW_BYTES } = {}) {
  const target = Number.isFinite(targetBytes) && targetBytes > 0 ? Math.floor(targetBytes) : CONTEXT_IMAGE_PREVIEW_BYTES
  let bytes = await fs.readFile(filePath)
  let metadata
  let imageInput = () => sharp(bytes, FIRST_FRAME)
  try {
    metadata = await imageInput().metadata()
    // A readable header is insufficient: reject truncated/corrupt pixel data.
    await imageInput().stats()
  } catch (error) {
    if (path.extname(filePath).toLowerCase() !== '.bmp' && bytes.toString('ascii', 0, 2) !== 'BM') {
      throw new Error(`Unable to decode image: ${error.message}`)
    }
    const decoded = decodeRgbBmp(bytes)
    imageInput = () => sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: decoded.channels } })
    metadata = { width: decoded.width, height: decoded.height, format: 'raw' }
    // The decoder already validated every row. Keep its RGB pixels as the
    // resize input instead of encoding another full-resolution PNG in memory.
    bytes = null
  }
  if (!metadata.width || !metadata.height) throw new Error('Unable to decode image dimensions.')
  const frameHeight = metadata.pageHeight || metadata.height
  const fitsPreview = Math.max(metadata.width, frameHeight) <= CONTEXT_IMAGE_PREVIEW_EDGE
  const animated = (metadata.pages || 1) > 1 || (metadata.format === 'png' && animatedPng(bytes))
  const mimeType = ORIGINAL_MIMES[metadata.format]
  const original = !animated && mimeType ? { mimeType, data: bytes } : null
  if (fitsPreview && original && bytes.length <= target) return original

  // Preserve exact pixels for tiny BMPs without creating an intermediate PNG
  // for large decoded inputs. This PNG is itself a final preview candidate.
  let decodedPreview
  if (fitsPreview && metadata.format === 'raw' && metadata.width * frameHeight * 3 <= target) {
    decodedPreview = { mimeType: 'image/png', data: await imageInput().png().toBuffer() }
    if (decodedPreview.data.length <= target) return decodedPreview
  }

  // Animated inputs deliberately start without the original candidate: a
  // returned preview must contain only the first frame, never an animation.
  let best = fitsPreview ? (original || decodedPreview) : null
  let lastError
  const encode = async (options, edge) => {
    try {
      let image = imageInput().rotate()
      if (edge) image = image.resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      const data = await image.webp(options).toBuffer()
      if (!best || data.length < best.data.length) best = { mimeType: 'image/webp', data }
    } catch (error) {
      lastError = error
    }
  }
  // Full-size lossless WebP can consume hundreds of MB on large noisy images.
  // Inputs beyond the preview resolution go straight through the resize path;
  // the untouched source is still available via its local file reference.
  if (fitsPreview) await encode({ lossless: true })
  if (best && best.data.length <= target) return best

  let edge = Math.min(CONTEXT_IMAGE_PREVIEW_EDGE, Math.max(metadata.width, frameHeight))
  for (let attempt = 0; attempt < 6; attempt++) {
    await encode({ quality: 90 - attempt * 5 }, edge)
    if (best && best.data.length <= target) break
    const scale = best ? Math.min(0.85, Math.sqrt(target / best.data.length) * 0.9) : 0.75
    edge = Math.max(64, Math.floor(edge * scale))
  }
  if (!best && original) return original
  if (!best) throw new Error(`Unable to prepare image preview: ${lastError?.message || 'no supported image encoding'}`)
  return best
}

module.exports = { CONTEXT_IMAGE_PREVIEW_BYTES, prepareContextImage }
