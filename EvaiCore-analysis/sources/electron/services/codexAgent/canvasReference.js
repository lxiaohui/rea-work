const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const sharp = require('sharp')
const { canvasWorkspacePath } = require('./canvasWorkspace')

const extensions = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/avif': 'avif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
}

// Indexed paths come from the repository, never from the renderer. Snapshots
// survive replacement/deletion of the canvas node and share the normal composer flow.
async function saveCanvasReference(userDataDir, projectId, source) {
  const root = path.join(canvasWorkspacePath(userDataDir, projectId), 'references')
  const mimeType = String(source.mimeType || '').split(';')[0].toLowerCase().trim()
  const convertToPng = mimeType === 'image/avif' || mimeType === 'image/svg+xml'
  const extension = convertToPng ? 'png' : extensions[mimeType]
  if (!extension) throw new Error('暂不支持引用此媒体格式。')
  let bytes
  let identity
  if (source.path) {
    identity = source.identity
    if (!/^[a-f0-9]{64}$/.test(identity || '')) throw new Error('Invalid canvas media identity.')
  } else {
    if (!(source.bytes instanceof Uint8Array) && !(source.bytes instanceof ArrayBuffer)) throw new Error('Invalid canvas media bytes.')
    bytes = Buffer.from(source.bytes)
    if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw new Error('媒体文件为空或超过 25 MB。')
    identity = crypto.createHash('sha256').update(bytes).digest('hex')
  }
  await fs.promises.mkdir(root, { recursive: true })
  const target = path.join(root, `${identity}.${extension}`)
  try {
    if (convertToPng) {
      const png = await sharp(source.path || bytes, { limitInputPixels: 268402689 }).png().toBuffer()
      await fs.promises.writeFile(target, png, { flag: 'wx' })
    } else if (source.path) await fs.promises.copyFile(source.path, target, fs.constants.COPYFILE_EXCL)
    else await fs.promises.writeFile(target, bytes, { flag: 'wx' })
  } catch (error) { if (error.code !== 'EEXIST') throw error }
  return { path: target, kind: mimeType.startsWith('image/') ? 'image' : 'video' }
}
module.exports = { saveCanvasReference }
