const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const MAX_CHUNK_BYTES = 1024 * 1024
const IDLE_MS = 15 * 60 * 1000
const error = (code, message) => Object.assign(new Error(message), { code })

// Original files stay on disk. Only one small transfer chunk and image headers
// enter the worker heap, independently of the original's encoded file size.
class CanvasAssetImports {
  constructor(repository) {
    this.repository = repository
    this.root = path.join(repository.root, 'image-imports')
    this.active = new Map()
    this.initialized = false
  }
  initialize() {
    fs.mkdirSync(this.root, { recursive: true })
    if (this.initialized) return
    this.initialized = true
    for (const name of fs.readdirSync(this.root)) {
      if (/^[a-f0-9-]{36}\.part$/.test(name)) fs.rmSync(path.join(this.root, name), { force: true })
    }
  }
  begin({ storageKey, expectedBytes, mimeType = "application/octet-stream", requireImage = true, replaceExisting = false } = {}) {
    this.initialize()
    for (const [importId, state] of this.active) if (Date.now() - state.touched > IDLE_MS) this.abort(importId)
    if (this.active.size >= 4) throw error('BUSY', '正在导入图片，请等待当前导入完成后重试')
    if (typeof storageKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/.test(storageKey)) throw error('VALIDATION', 'Invalid image storage key')
    if ((!replaceExisting && this.repository.loadAssetIndex().assets[storageKey]) || [...this.active.values()].some(state => state.storageKey === storageKey)) throw error('CONFLICT', 'Image storage key already exists')
    if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0)) throw error('VALIDATION', 'Invalid image byte count')
    const importId = crypto.randomUUID()
    const file = path.join(this.root, `${importId}.part`)
    this.active.set(importId, { file, fd: fs.openSync(file, 'wx'), storageKey, expectedBytes, mimeType: typeof mimeType === 'string' && mimeType.length <= 128 ? mimeType : 'application/octet-stream', requireImage, replaceExisting, size: 0, digest: crypto.createHash('sha256'), touched: Date.now() })
    return { importId }
  }
  state(importId) {
    const state = this.active.get(importId)
    if (!state) throw error('NOT_FOUND', 'Image import session is unavailable')
    state.touched = Date.now()
    return state
  }
  append({ importId, offset, bytes } = {}) {
    const state = this.state(importId)
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_CHUNK_BYTES) throw error('VALIDATION', 'Image transfer chunk must be at most 1 MiB')
    if (offset !== state.size) throw error('CONFLICT', 'Image transfer chunk offset does not match')
    if (state.expectedBytes !== undefined && bytes.byteLength > state.expectedBytes - state.size) throw error('VERIFY', 'Image exceeds its declared byte count')
    let written = 0
    while (written < bytes.length) {
      const count = fs.writeSync(state.fd, bytes, written, bytes.length - written)
      if (!count) throw error('IO', 'Unable to write image transfer chunk')
      written += count
    }
    state.digest.update(bytes)
    state.size += bytes.length
    return { bytes: state.size }
  }
  close() {
    let failure
    for (const importId of [...this.active.keys()]) {
      try { this.abort(importId) } catch (error) { failure ||= error }
    }
    if (failure) throw failure
  }
  abort(importId) {
    const state = this.active.get(importId)
    if (!state) return { aborted: true }
    let failure, removed = false
    if (state.fd !== undefined) {
      try { fs.closeSync(state.fd); state.fd = undefined }
      catch (error) { if (error.code === 'EBADF') state.fd = undefined; else failure = error }
    }
    try { fs.rmSync(state.file, { force: true }); removed = true } catch (error) { failure ||= error }
    if (state.fd === undefined && removed) this.active.delete(importId)
    if (failure) throw failure
    return { aborted: true }
  }
  cleanup(importId) {
    const state = this.active.get(importId)
    try { this.abort(importId) }
    catch (error) {
      if (!state?.published) throw error
      // The durable transaction already succeeded; retain failed cleanup state
      // for close/retry without falsely reporting that the saved asset failed.
      console.warn('[CanvasAssetImport] Committed asset cleanup deferred:', error.code || 'IO')
    }
  }
  async commit({ importId } = {}) {
    const state = this.state(importId)
    try {
      if (state.expectedBytes !== undefined && state.size !== state.expectedBytes) throw error('VERIFY', 'Image transfer is incomplete')
      fs.fsyncSync(state.fd)
      fs.closeSync(state.fd)
      state.fd = undefined
      const publish = properties => {
        const result = this.repository.publishImportedAsset(state.file, properties, { replaceExisting: state.replaceExisting })
        state.published = true
        return result
      }
      // Reading metadata never decodes original pixels. Preview decoding keeps
      // its own resource controls at the point where pixels are allocated.
      if (!state.requireImage) return publish({ storageKey: state.storageKey, size: state.size, sha256: state.digest.digest('hex'), mimeType: state.mimeType })
      const details = await require('sharp')(state.file, { limitInputPixels: false, animated: false, sequentialRead: true }).metadata()
      if (!(details.width > 0 && details.height > 0)) throw error('VALIDATION', 'Image dimensions are unavailable')
      const rotated = [5, 6, 7, 8].includes(Number(details.orientation))
      const mimeType = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', tiff: 'image/tiff', heif: 'image/heif', avif: 'image/avif', jp2: 'image/jp2', jxl: 'image/jxl' }[details.format]
      if (!mimeType) throw error('VALIDATION', 'Unsupported image format')
      return publish({ storageKey: state.storageKey, size: state.size, sha256: state.digest.digest('hex'), mimeType,
        width: rotated ? details.height : details.width, height: rotated ? details.width : details.height })
    } finally { this.cleanup(importId) }
  }
  async importFile({ storageKey, filePath } = {}) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw error('VALIDATION', 'Image source path must be absolute')
    const before = await fs.promises.stat(filePath)
    if (!before.isFile()) throw error('VALIDATION', 'Image source must be a regular file')
    const { importId } = this.begin({ storageKey, expectedBytes: before.size })
    try {
      for await (const bytes of fs.createReadStream(filePath, { highWaterMark: 64 * 1024 })) this.append({ importId, offset: this.state(importId).size, bytes })
      const after = await fs.promises.stat(filePath)
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino) throw error('VERIFY', 'Image source changed during import')
      return await this.commit({ importId })
    } finally { this.cleanup(importId) }
  }
}
module.exports = { CanvasAssetImports }
