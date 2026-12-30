const fs = require('fs')
const crypto = require('crypto')

const DEFAULT_CHUNK_SIZE = 64 * 1024 * 1024
const MAX_CHUNKS = 65536
function invalid(message) { return Object.assign(new Error(`Invalid block manifest: ${message}`), { code: 'VALIDATION' }) }
function digest(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) }
function checkSignal(signal) { if (signal?.aborted) throw Object.assign(new Error('Hashing cancelled'), { code: 'CANCELLED' }) }

function validateChunkManifest(raw, archive = {}) {
  if (!raw || raw.schemaVersion !== 1 || !Number.isSafeInteger(raw.sizeBytes) || raw.sizeBytes <= 0
    || !Number.isSafeInteger(raw.chunkSizeBytes) || raw.chunkSizeBytes <= 0 || raw.chunkSizeBytes > 256 * 1024 * 1024
    || !digest(raw.sha256) || !Array.isArray(raw.hashes) || raw.hashes.length > MAX_CHUNKS
    || raw.hashes.length !== Math.ceil(raw.sizeBytes / raw.chunkSizeBytes) || !raw.hashes.every(digest)) throw invalid('schema, size or hashes')
  if ((archive.sizeBytes != null && archive.sizeBytes !== raw.sizeBytes) || (archive.sha256 != null && archive.sha256 !== raw.sha256)) throw invalid('archive identity mismatch')
  return { schemaVersion: 1, sizeBytes: raw.sizeBytes, sha256: raw.sha256, chunkSizeBytes: raw.chunkSizeBytes, hashes: [...raw.hashes] }
}

/** Whole-file and block hashes share one streaming pass and at most 1 MiB of input. */
async function generateChunkManifest(filePath, { chunkSizeBytes = DEFAULT_CHUNK_SIZE, signal, onProgress } = {}) {
  checkSignal(signal)
  const before = fs.statSync(filePath)
  if (!Number.isSafeInteger(chunkSizeBytes) || chunkSizeBytes <= 0 || chunkSizeBytes > 256 * 1024 * 1024
    || before.size <= 0 || Math.ceil(before.size / chunkSizeBytes) > MAX_CHUNKS) throw invalid('unsupported file or block size')
  const whole = crypto.createHash('sha256')
  let block = crypto.createHash('sha256')
  let blockBytes = 0
  let transferred = 0
  const hashes = []
  for await (const buffer of fs.createReadStream(filePath, { highWaterMark: Math.min(chunkSizeBytes, 1024 * 1024) })) {
    checkSignal(signal)
    whole.update(buffer)
    let offset = 0
    while (offset < buffer.length) {
      const length = Math.min(buffer.length - offset, chunkSizeBytes - blockBytes)
      block.update(buffer.subarray(offset, offset + length))
      offset += length; blockBytes += length
      if (blockBytes === chunkSizeBytes) { hashes.push(block.digest('hex')); block = crypto.createHash('sha256'); blockBytes = 0 }
    }
    transferred += buffer.length
    onProgress?.({ transferred, total: before.size, percent: transferred / before.size * 100 })
  }
  checkSignal(signal)
  const after = fs.statSync(filePath)
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino) throw Object.assign(new Error('Archive changed while generating block manifest'), { code: 'VERIFY' })
  if (blockBytes) hashes.push(block.digest('hex'))
  return validateChunkManifest({ schemaVersion: 1, sizeBytes: transferred, sha256: whole.digest('hex'), chunkSizeBytes, hashes })
}

module.exports = { DEFAULT_CHUNK_SIZE, generateChunkManifest, validateChunkManifest }
