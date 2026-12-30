const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const sharp = require('sharp')
const { CanvasRepositoryError } = require('./canvasProjectRepository')

const PREVIEW_SIZES = new Set(['256', '512', '1536', '3072'])
// Full 16K professional originals are slightly above sharp's default pixel
// threshold. Bound native decoding explicitly and serialize large sources.
const MAX_PREVIEW_INPUT_PIXELS = 16384 * 16384
const LARGE_PREVIEW_PIXELS = 64 * 1024 * 1024
let largePreviewTail = Promise.resolve()
function withLargePreview(operation) {
  const task = largePreviewTail.then(operation)
  largePreviewTail = task.catch(() => {})
  return task
}
sharp.concurrency(2)
sharp.cache({ memory: 64, files: 0, items: 128 })

class CanvasAssetPreviewCache {
  constructor(repository, { previewBudgetBytes = 1024 * 1024 * 1024, previewConcurrency = 2 } = {}) {
    this.repository = repository
    this.root = path.join(repository.root, 'previews')
    this.budget = previewBudgetBytes
    this.concurrency = Math.max(1, Math.min(2, previewConcurrency))
    this.running = 0
    this.queue = []
    this.metadataRunning = 0
    this.metadataQueue = []
    this.inflight = new Map()
    // Header metadata is shared by all consumers and bounded separately from
    // the on-disk preview cache.  It must never retain a reference to decoded
    // image pixels (sharp.metadata() only reads the header).
    this.metadataEntries = new Map()
    this.metadataInflight = new Map()
    this.entries = new Map()
    this.ready = false
  }
  async metadata(source, currentSource, retries = 1, signal) {
    if (signal?.aborted) throw new CanvasRepositoryError('ABORTED', 'Canvas metadata request cancelled')
    // Video/audio assets do not have image dimensions. Returning the indexed
    // MIME type lets callers keep their normal media sizing path without
    // attempting to decode a non-image with sharp.
    if (!String(source.mimeType || '').startsWith('image/')) {
      const latest = await currentSource()
      if (latest.identity !== source.identity) {
        if (retries > 0) return this.metadata(latest, currentSource, retries - 1, signal)
        throw new CanvasRepositoryError('STALE', 'Asset changed before reading metadata')
      }
      return { width: null, height: null, mimeType: source.mimeType, identity: source.identity }
    }
    const cached = this.metadataEntries.get(source.identity)
    if (cached) {
      const latest = await currentSource()
      if (latest.identity !== source.identity) {
        if (retries > 0) return this.metadata(latest, currentSource, retries - 1, signal)
        throw new CanvasRepositoryError('STALE', 'Asset changed before reading metadata')
      }
      cached.accessed = Date.now()
      return cached.value
    }
    let entry = this.metadataInflight.get(source.identity)
    if (!entry) {
      entry = { consumers: new Set() }
      entry.task = this.schedule(async () => {
        if (!entry.consumers.size) throw new CanvasRepositoryError('ABORTED', 'Canvas metadata request cancelled')
        let details
        try {
          // Header reads do not allocate the decoded pixel buffer, so they do
          // not need the preview decoder's pixel budget.
          details = await sharp(source.path, { limitInputPixels: false, sequentialRead: true, animated: false }).metadata()
        } catch (error) {
          throw new CanvasRepositoryError('VALIDATION', 'Asset is not a readable image', { cause: String(error?.message || error) })
        }
        if (!Number.isFinite(details.width) || !Number.isFinite(details.height) || details.width <= 0 || details.height <= 0) {
          throw new CanvasRepositoryError('VALIDATION', 'Image dimensions are unavailable')
        }
        // EXIF orientations 5-8 rotate the encoded dimensions by 90 degrees.
        const rotated = [5, 6, 7, 8].includes(Number(details.orientation))
        const value = {
          width: rotated ? details.height : details.width,
          height: rotated ? details.width : details.height,
          mimeType: source.mimeType,
          identity: source.identity,
        }
        this.metadataEntries.set(source.identity, { value, accessed: Date.now() })
        // Keep this map bounded even if a canvas has many generations.
        if (this.metadataEntries.size > 512) {
          const oldest = [...this.metadataEntries.entries()].sort((a, b) => a[1].accessed - b[1].accessed)[0]
          if (oldest) this.metadataEntries.delete(oldest[0])
        }
        return value
      }, 'metadata')
      this.metadataInflight.set(source.identity, entry)
      entry.task.finally(() => this.metadataInflight.delete(source.identity)).catch(() => {})
    }
    try {
      const consumer = {}
      entry.consumers.add(consumer)
      const result = await new Promise((resolve, reject) => {
        const release = () => { entry.consumers.delete(consumer); signal?.removeEventListener('abort', abort) }
        const abort = () => { release(); reject(new CanvasRepositoryError('ABORTED', 'Canvas metadata request cancelled')) }
        signal?.addEventListener('abort', abort, { once: true })
        entry.task.then((value) => { release(); resolve(value) }, (error) => { release(); reject(error) })
      })
      const latest = await currentSource()
      if (latest.identity !== source.identity) throw new CanvasRepositoryError('STALE', 'Asset changed before reading metadata')
      return result
    } catch (error) {
      // A rewrite may remove the old file while sharp is reading its header.
      // In that case the decoder error is not a format error for the new file.
      if (error.code !== 'ABORTED' && retries > 0) {
        const latest = await currentSource()
        if (latest.identity !== source.identity) return this.metadata(latest, currentSource, retries - 1, signal)
      }
      throw error
    }
  }
  initialize() {
    if (this.ready) return
    fs.mkdirSync(this.root, { recursive: true })
    for (const file of fs.readdirSync(this.root)) {
      const filename = path.join(this.root, file)
      if (/^[a-f0-9]{64}\.webp$/.test(file)) {
        const stat = fs.statSync(filename)
        this.entries.set(filename, { size: stat.size, accessed: stat.mtimeMs })
      } else if (/^[a-f0-9]{64}\.webp\.[a-f0-9-]+\.tmp$/.test(file)) fs.rmSync(filename, { force: true })
    }
    this.ready = true
    this.prune()
  }
  source(storageKey, size) {
    if (size !== 'original' && !PREVIEW_SIZES.has(size)) throw new CanvasRepositoryError('VALIDATION', 'Invalid preview size')
    // The index is authoritative. Never accept renderer-provided paths.
    const index = this.repository.loadAssetIndex()
    const metadata = Object.hasOwn(index.assets, storageKey) ? index.assets[storageKey] : undefined
    if (!metadata) throw new CanvasRepositoryError('NOT_FOUND', 'Asset not found')
    const filename = this.repository.resolveAssetPath(storageKey, metadata)
    let real, stat
    try { real = fs.realpathSync(filename); stat = fs.statSync(real) } catch (error) {
      if (error.code === 'ENOENT') throw new CanvasRepositoryError('NOT_FOUND', 'Asset file not found')
      throw error
    }
    const root = fs.realpathSync(this.repository.root)
    if (!real.startsWith(root + path.sep) || !stat.isFile()) throw new CanvasRepositoryError('VALIDATION', 'Invalid asset file')
    const mimeType = String(metadata.mimeType || metadata.type || 'application/octet-stream')
    const identity = crypto.createHash('sha256').update(JSON.stringify([storageKey, metadata.relativePath, metadata.updatedAt, real, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs])).digest('hex')
    return { path: real, mimeType, size: stat.size, identity, tier: size, storageKey }
  }
  async resolve(source, currentSource, retries = 1, signal) {
    if (signal?.aborted) throw new CanvasRepositoryError('ABORTED', 'Canvas media request cancelled')
    if (source.tier === 'original' || !source.mimeType.startsWith('image/')) return source
    this.initialize()
    const key = crypto.createHash('sha256').update(`webp-v1:${source.identity}:${source.tier}`).digest('hex')
    const filename = path.join(this.root, `${key}.webp`)
    let entry = this.inflight.get(filename)
    if (!entry) {
      entry = { consumers: new Set() }
      entry.task = this.schedule(async () => {
        if (!entry.consumers.size) throw new CanvasRepositoryError('ABORTED', 'Canvas media request cancelled')
        if (!this.entries.has(filename) || !fs.existsSync(filename)) {
          const temporary = `${filename}.${crypto.randomUUID()}.tmp`
          try {
            const metadata = await sharp(source.path, { limitInputPixels: false, sequentialRead: true, animated: false }).metadata()
            const pixels = metadata.width * metadata.height
            if (!Number.isSafeInteger(pixels) || pixels <= 0 || pixels > MAX_PREVIEW_INPUT_PIXELS) {
              throw new CanvasRepositoryError('PREVIEW_RESOURCE_LIMIT', '图片已保存，原件超过当前原生预览解码范围，无法生成预览', { maxPixels: MAX_PREVIEW_INPUT_PIXELS })
            }
            const render = () => sharp(source.path, { limitInputPixels: MAX_PREVIEW_INPUT_PIXELS, sequentialRead: true, animated: false })
              .rotate().resize({ width: Number(source.tier), height: Number(source.tier), fit: 'inside', withoutEnlargement: true })
              .webp({ quality: 84, effort: 3 }).toFile(temporary)
            if (pixels > LARGE_PREVIEW_PIXELS) await withLargePreview(render)
            else await render()
            const latest = await currentSource()
            if (latest.identity !== source.identity) throw new CanvasRepositoryError('STALE', 'Asset changed during preview processing')
            fs.renameSync(temporary, filename)
          } catch (error) {
            // Only permanent decoder limitations allow a browser-original
            // fallback. Disk errors and queue pressure must remain retryable.
            if (/unsupported image format|exceeds pixel limit/i.test(String(error?.message || ''))) {
              const latest = await currentSource()
              if (latest.identity !== source.identity) throw new CanvasRepositoryError('STALE', 'Asset changed during preview processing')
              throw new CanvasRepositoryError('PREVIEW_UNSUPPORTED', 'Preview decoder does not support this image', { cause: error.message })
            }
            throw error
          } finally { fs.rmSync(temporary, { force: true }) }
        }
        const stat = fs.statSync(filename)
        this.entries.set(filename, { size: stat.size, accessed: Date.now() })
        // Persist LRU timestamps for the next app session.
        fs.utimesSync(filename, new Date(), new Date())
        this.prune(filename)
        return { path: filename, mimeType: 'image/webp', size: stat.size, identity: key, tier: source.tier, storageKey: source.storageKey }
      })
      this.inflight.set(filename, entry)
      entry.task.finally(() => this.inflight.delete(filename)).catch(() => {})
    }
    try {
      const consumer = {}
      entry.consumers.add(consumer)
      const result = await new Promise((resolve, reject) => {
        const release = () => { entry.consumers.delete(consumer); signal?.removeEventListener('abort', abort) }
        const abort = () => { release(); reject(new CanvasRepositoryError('ABORTED', 'Canvas media request cancelled')) }
        signal?.addEventListener('abort', abort, { once: true })
        entry.task.then((value) => { release(); resolve(value) }, (error) => { release(); reject(error) })
      })
      const latest = await currentSource()
      if (latest.identity !== source.identity) throw new CanvasRepositoryError('STALE', 'Asset changed before serving preview')
      return result
    } catch (error) {
      if (error.code === 'STALE' && retries > 0) return this.resolve(await currentSource(), currentSource, retries - 1, signal)
      throw error
    }
  }
  schedule(operation, lane = 'preview') {
    const queue = lane === 'metadata' ? this.metadataQueue : this.queue
    if (queue.length >= 256) return Promise.reject(new CanvasRepositoryError('BUSY', 'Canvas media queue is full'))
    return new Promise((resolve, reject) => {
      queue.push({ operation, resolve, reject })
      this.pump(lane)
    })
  }
  pump(lane = 'preview') {
    const queue = lane === 'metadata' ? this.metadataQueue : this.queue
    const counter = lane === 'metadata' ? 'metadataRunning' : 'running'
    // Header reads have their own small lane. A saturated thumbnail queue must
    // never delay a node's real dimensions or encourage an original fallback.
    while (this[counter] < this.concurrency && queue.length) {
      const item = queue.shift()
      this[counter]++
      Promise.resolve().then(item.operation).then(item.resolve, item.reject).finally(() => { this[counter]--; this.pump(lane) })
    }
  }
  prune(protectedPath) {
    let size = [...this.entries.values()].reduce((sum, item) => sum + item.size, 0)
    for (const [filename, item] of [...this.entries].sort((a, b) => a[1].accessed - b[1].accessed)) {
      if (size <= this.budget) break
      if (filename === protectedPath || this.inflight.has(filename)) continue
      try { fs.rmSync(filename, { force: true }); this.entries.delete(filename); size -= item.size } catch { /* Retry eviction on the next request. */ }
    }
  }
  async close() {
    await Promise.allSettled([...this.inflight.values(), ...this.metadataInflight.values()].map((entry) => entry.task))
    this.metadataEntries.clear()
    this.prune()
  }
}
module.exports = { CanvasAssetPreviewCache, PREVIEW_SIZES }
