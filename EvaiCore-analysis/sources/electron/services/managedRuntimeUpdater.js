const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { pipeline } = require('stream/promises')
const got = require('got')
const sevenZip = require('./sevenZip')
const { ManagedRuntimeStore } = require('./managedRuntimeStore')
const { verifyRuntimeManifest } = require('./runtimeUpdateManifest')
const { runtimeArchiveFileName } = require('./managedRuntimeVersion')

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  const descriptor = fs.openSync(filePath, 'r')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let bytesRead = 0
    do {
      bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null)
      if (bytesRead) hash.update(buffer.subarray(0, bytesRead))
    } while (bytesRead)
  } finally {
    fs.closeSync(descriptor)
  }
  return hash.digest('hex')
}

function resolveUrl(baseUrl, value) {
  return new URL(String(value || ''), `${String(baseUrl || '').replace(/\/+$/, '')}/`).toString()
}

async function downloadToFile(url, destination, onProgress = () => {}) {
  const stream = got.stream(url, { timeout: { request: 120000 }, retry: { limit: 2 } })
  stream.on('downloadProgress', (progress) => {
    onProgress({ transferred: progress.transferred || 0, total: progress.total || 0 })
  })
  await pipeline(stream, fs.createWriteStream(destination))
}

class ManagedRuntimeUpdater {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '')
    this.publicKey = options.publicKey
    this.store = options.store || new ManagedRuntimeStore(options)
    this.fetchText = options.fetchText || (async (url) => got(url, {
      timeout: { request: 30000 }, retry: { limit: 1 }, responseType: 'text',
    }).then((response) => response.body))
    this.downloadFile = options.downloadFile || downloadToFile
    this.extractArchive = options.extractArchive || ((archive, destination) => sevenZip.unpack(archive, destination))
    this.validators = options.validators || {}
  }

  async sync({ requiredIds, expectedAppVersion = '', onProgress = () => {} } = {}) {
    const ids = [...new Set((requiredIds || []).map((id) => String(id || '').trim()).filter(Boolean))]
    if (!ids.length) return { updated: [], skipped: [] }
    if (!this.baseUrl) throw new Error('Runtime update base URL is unavailable')

    const manifestUrl = resolveUrl(this.baseUrl, 'runtime-update.json')
    const signatureUrl = resolveUrl(this.baseUrl, 'runtime-update.sig')
    const [manifestText, signature] = await Promise.all([this.fetchText(manifestUrl), this.fetchText(signatureUrl)])
    const manifest = verifyRuntimeManifest({
      manifest: JSON.parse(manifestText),
      signature,
      publicKey: this.publicKey,
      expectedAppVersion,
    })
    const entries = new Map((manifest.runtimes || []).map((entry) => [entry?.id, entry]))
    const updated = []
    const skipped = []

    for (const id of ids) {
      const entry = entries.get(id)
      if (!entry || !entry.version || !entry.url || !/^[a-f0-9]{64}$/i.test(String(entry.sha256 || ''))) {
        throw new Error(`Runtime update entry is invalid: ${id}`)
      }
      const validator = this.validators[id]
      if (typeof validator !== 'function') throw new Error(`Runtime validator is unavailable: ${id}`)
      const activeRoot = this.store.activeRoot(id)
      if (this.store.activeVersion(id) === String(entry.version) && validator(activeRoot)) {
        skipped.push(id)
        continue
      }

      const downloads = path.join(this.store.root, '.downloads')
      const archivePath = path.join(downloads, runtimeArchiveFileName(id, entry.version))
      const stagingRoot = `${this.store.runtimeRoot(id, entry.version)}.download-${process.pid}-${Date.now()}`
      fs.mkdirSync(downloads, { recursive: true })
      fs.rmSync(archivePath, { force: true })
      fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      try {
        await this.downloadFile(resolveUrl(this.baseUrl, entry.url), archivePath, (progress) => {
          onProgress({ stage: 'runtime-downloading', runtimeId: id, ...progress })
        })
        const actualSize = fs.statSync(archivePath).size
        if (Number.isFinite(entry.size) && actualSize !== Number(entry.size)) {
          throw new Error(`Runtime archive size mismatch: ${id}`)
        }
        if (sha256File(archivePath).toLowerCase() !== String(entry.sha256).toLowerCase()) {
          throw new Error(`Runtime archive checksum mismatch: ${id}`)
        }
        onProgress({ stage: 'runtime-verifying', runtimeId: id, transferred: actualSize, total: actualSize })
        await this.extractArchive(archivePath, stagingRoot)
        this.store.promoteExtractedRuntime({ id, version: entry.version, stagingRoot, validate: validator })
        updated.push(id)
      } finally {
        fs.rmSync(archivePath, { force: true })
        fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      }
    }
    return { updated, skipped }
  }
}

module.exports = {
  ManagedRuntimeUpdater,
  downloadToFile,
  sha256File,
}
