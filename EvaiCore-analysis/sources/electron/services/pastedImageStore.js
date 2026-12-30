const fs = require('fs')
const path = require('path')
const { randomUUID } = require('crypto')

function pastedImageExtension(mimeType) {
  const aliases = { jpeg: 'jpg', jpg: 'jpg', pjpeg: 'jpg', 'x-png': 'png', 'x-ms-bmp': 'bmp', 'svg+xml': 'svg', 'vnd.microsoft.icon': 'ico', 'x-icon': 'ico' }
  const subtype = mimeType.slice('image/'.length)
  return aliases[subtype] || subtype.replace(/[^a-z0-9]/g, '') || 'image'
}

async function savePastedImage(payload = {}, { tempDir }) {
  const mimeType = String(payload?.mimeType || '').split(';', 1)[0].trim().toLowerCase()
  if (!mimeType.startsWith('image/')) return { ok: false, error: 'Only image clipboard data can be saved.' }
  try {
    const data = payload?.data
    const buffer = ArrayBuffer.isView(data)
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(data instanceof ArrayBuffer ? data : [])
    if (buffer.length === 0) return { ok: false, error: 'Clipboard image is empty.' }
    // Attachments stay local. Image transport preparation happens only when
    // a tool actually inspects them, so saving never needs a byte-size cap.
    const dirPath = path.join(tempDir, 'evai-pasted-images')
    await fs.promises.mkdir(dirPath, { recursive: true })
    const filePath = path.join(dirPath, `pasted-${randomUUID()}.${pastedImageExtension(mimeType)}`)
    await fs.promises.writeFile(filePath, buffer, { flag: 'wx' })
    return { ok: true, path: filePath }
  } catch (error) {
    return { ok: false, error: `粘贴图片保存失败：${error?.message || String(error)}` }
  }
}

module.exports = { savePastedImage }
