const fs = require('fs')
const path = require('path')

const IMAGE_MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
}

async function readImageAttachment(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()]) {
    return { ok: false, error: '请选择本地图片文件。' }
  }
  try {
    const data = await fs.promises.readFile(filePath)
    return { ok: true, data, mimeType: IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()] }
  } catch {
    return { ok: false, error: '图片不存在或无法读取，请重新添加后重试。' }
  }
}

module.exports = { readImageAttachment }
