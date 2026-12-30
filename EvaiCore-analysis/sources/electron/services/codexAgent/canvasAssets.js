const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { fileURLToPath, pathToFileURL } = require('node:url')
const sharp = require('sharp')

// Take an immutable, content-addressed copy before publishing a canvas URL.
// In particular, replacing output.png later must not replace earlier results.
async function prepareCanvasAssets(assets, projectPath, signal) {
  if (!Array.isArray(assets) || !assets.length) throw new Error('assets 必须包含真实素材文件。')
  for (const asset of assets) {
    if (!asset || typeof asset.path !== 'string' || !asset.path.trim()) throw new Error('素材缺少本地文件路径。')
    if (asset.kind !== undefined && !['image', 'video', 'audio'].includes(asset.kind)) throw new Error('素材类型无效。')
    if (asset.source_node_ids !== undefined && (!Array.isArray(asset.source_node_ids) || asset.source_node_ids.some(id => typeof id !== 'string' || !id))) throw new Error('source_node_ids 必须为节点 ID 数组。')
    if (asset.title !== undefined && typeof asset.title !== 'string' || asset.result_id !== undefined && typeof asset.result_id !== 'string') throw new Error('素材标题和 result_id 必须是字符串。')
  }
  const directory = path.resolve(projectPath, 'artifacts')
  await fs.promises.mkdir(directory, { recursive: true })
  const results = []
  for (const asset of assets) {
    signal?.throwIfAborted()
    const source = asset.path.startsWith('file:') ? fileURLToPath(asset.path) : asset.path
    if (!path.isAbsolute(source)) throw new Error('素材必须使用绝对本地路径。')
    const stat = await fs.promises.stat(source)
    if (!stat.isFile() || !stat.size) throw new Error('素材文件为空或不是普通文件。')
    const temporary = path.join(directory, `.import-${crypto.randomUUID()}`)
    try {
      const hash = crypto.createHash('sha256')
      await pipeline(fs.createReadStream(source), new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk) } }), fs.createWriteStream(temporary, { flags: 'wx' }), { signal })
      const digest = hash.digest('hex')
      const media = await inspectMedia(temporary, source, asset.kind)
      const target = path.join(directory, `${digest}.${media.extension}`)
      try { await fs.promises.copyFile(temporary, target, fs.constants.COPYFILE_EXCL) } catch (error) { if (error.code !== 'EEXIST') throw error }
      const identity = crypto.createHash('sha256').update(JSON.stringify([asset.result_id || '', digest])).digest('hex')
      results.push({ identity, kind: media.kind, path: target, url: pathToFileURL(target).href, title: asset.title || path.basename(source), source_node_ids: [...new Set(asset.source_node_ids || [])],
        bytes: (await fs.promises.stat(temporary)).size, mimeType: media.mimeType, ...(media.width ? { width: media.width, height: media.height } : {}) })
    } finally { await fs.promises.rm(temporary, { force: true }) }
  }
  return results
}

async function inspectMedia(file, source, requestedKind) {
  const handle = await fs.promises.open(file, 'r')
  const header = Buffer.alloc(32)
  try {
    if ((await handle.stat()).size < 32) throw new Error('素材文件不完整，无法读取媒体信息。')
    await handle.read(header, 0, header.length, 0)
  } finally { await handle.close() }
  const ascii = header.toString('ascii')
  const audioContainer = requestedKind === 'audio' || /\.(?:m4a|m4b|weba|opus)$/i.test(source) || ascii.slice(8, 12) === 'M4A '
  if (ascii.slice(4, 8) === 'ftyp' && !/avif|avis|heic|heix|mif1|msf1/.test(ascii)) return audioContainer ? { kind: 'audio', extension: 'm4a', mimeType: 'audio/mp4' } : { kind: 'video', extension: 'mp4', mimeType: 'video/mp4' }
  if (header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return audioContainer ? { kind: 'audio', extension: 'webm', mimeType: 'audio/webm' } : { kind: 'video', extension: 'webm', mimeType: 'video/webm' }
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WAVE') return { kind: 'audio', extension: 'wav', mimeType: 'audio/wav' }
  if (ascii.startsWith('OggS')) return { kind: 'audio', extension: 'ogg', mimeType: 'audio/ogg' }
  if (ascii.startsWith('fLaC')) return { kind: 'audio', extension: 'flac', mimeType: 'audio/flac' }
  if (ascii.startsWith('ID3') || header[0] === 0xff && (header[1] & 0xe0) === 0xe0) return { kind: 'audio', extension: 'mp3', mimeType: 'audio/mpeg' }
  const image = await sharp(file, { limitInputPixels: 268402689 }).metadata()
  const types = { png: ['png', 'image/png'], jpeg: ['jpg', 'image/jpeg'], webp: ['webp', 'image/webp'], gif: ['gif', 'image/gif'], avif: ['avif', 'image/avif'], ...(/avif|avis/.test(ascii) ? { heif: ['avif', 'image/avif'] } : {}) }
  const type = types[image.format]
  if (!type || !image.width || !image.height) throw new Error('无法识别可显示的素材格式。')
  return { kind: 'image', extension: type[0], mimeType: type[1], width: image.width, height: image.height }
}

module.exports = { prepareCanvasAssets }
