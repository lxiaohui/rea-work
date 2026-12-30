const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024
const MAX_COPY_PIXELS = 32_000_000
const MAX_IMAGE_SOURCE_BYTES = 128 * 1024 * 1024
let retainedSourceBytes = 0, retainedSources = 0
function sourceBudgetError() { return Object.assign(new Error('图片原件或等待处理的图片合计超过 128 MB 安全预算，请分批处理；原文件保持不变'), { code: 'TOO_LARGE' }) }

// Keep large decodes sequential when a workflow uploads several references.
let compressionQueue = Promise.resolve()

async function encodeUploadCopy(input, { maxBytes = MAX_IMAGE_UPLOAD_BYTES, maxPixels = MAX_COPY_PIXELS, resizeLarge = false } = {}) {
  const sharp = require('sharp')
  const source = sharp(input, { limitInputPixels: maxPixels, sequentialRead: true, animated: false })
  const metadata = await source.metadata()
  const alpha = metadata.hasAlpha
  let width, height
  if (resizeLarge && metadata.width * metadata.height > MAX_COPY_PIXELS) {
    const rotated = [5, 6, 7, 8].includes(Number(metadata.orientation))
    const scale = Math.sqrt(MAX_COPY_PIXELS / (metadata.width * metadata.height))
    width = Math.max(1, Math.floor((rotated ? metadata.height : metadata.width) * scale))
    height = Math.max(1, Math.floor((rotated ? metadata.width : metadata.height) * scale))
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    let encoded
    for (const quality of alpha ? [null] : [95, 90, 85, 80, 70]) {
      let image = source.clone().rotate().keepIccProfile()
      if (width) image = image.resize(width, height, { fit: 'inside', withoutEnlargement: true })
      encoded = await (alpha ? image.png({ compressionLevel: 9 }) : image.jpeg({ quality, mozjpeg: true })).toBuffer({ resolveWithObject: true })
      if (encoded.data.length <= maxBytes) {
        return { bytes: encoded.data, mimeType: alpha ? 'image/png' : 'image/jpeg', extension: alpha ? '.png' : '.jpg' }
      }
    }
    const scale = Math.min(0.8, Math.sqrt(maxBytes / encoded.data.length) * 0.9)
    const nextWidth = Math.max(1, Math.floor(encoded.info.width * scale))
    const nextHeight = Math.max(1, Math.floor(encoded.info.height * scale))
    if (nextWidth === encoded.info.width && nextHeight === encoded.info.height) break
    width = nextWidth
    height = nextHeight
  }
  throw new Error('Image remains over upload limit')
}

async function imageFileUploadCopy(filePath, mimeType, extension, maxBytes = MAX_IMAGE_UPLOAD_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw Object.assign(new Error('参考图片没有剩余上传预算，请减少参考素材'), { code: 'VALIDATION' })
  maxBytes = Math.min(MAX_IMAGE_UPLOAD_BYTES, maxBytes)
  // Queue paths, never original buffers: large local files do not consume the
  // old in-memory source budget while waiting for the native decoder.
  const pending = compressionQueue.then(async () => {
    const fs = require('fs')
    const metadata = await require('sharp')(filePath, { limitInputPixels: false, sequentialRead: true, animated: false }).metadata()
    const pixels = metadata.width * metadata.height
    if (!Number.isSafeInteger(pixels) || pixels <= 0 || pixels > 16384 * 16384) throw Object.assign(new Error('原图已保存，当前上传副本无法处理该分辨率'), { code: 'VALIDATION' })
    const stat = await fs.promises.stat(filePath)
    if (stat.size <= maxBytes && pixels <= MAX_COPY_PIXELS && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) {
      return { bytes: await fs.promises.readFile(filePath), mimeType, extension }
    }
    return encodeUploadCopy(filePath, { maxBytes, maxPixels: 16384 * 16384, resizeLarge: true })
  })
  compressionQueue = pending.catch(() => {})
  return pending
}

async function imageUploadCopy(bytes, mimeType, extension) {
  if (bytes.byteLength > MAX_IMAGE_SOURCE_BYTES) throw sourceBudgetError()
  if (bytes.byteLength <= MAX_IMAGE_UPLOAD_BYTES) return { bytes, mimeType, extension }
  if (retainedSources >= 64 || bytes.byteLength > MAX_IMAGE_SOURCE_BYTES - retainedSourceBytes) throw sourceBudgetError()
  retainedSourceBytes += bytes.byteLength; retainedSources++
  const pending = compressionQueue.then(() => encodeUploadCopy(bytes))
  compressionQueue = pending.catch(() => {})
  try { return await pending } finally { retainedSourceBytes -= bytes.byteLength; retainedSources-- }
}

module.exports = { imageUploadCopy, imageFileUploadCopy, MAX_IMAGE_SOURCE_BYTES, sourceBudgetError }
