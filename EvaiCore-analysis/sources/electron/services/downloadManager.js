/** Resumable downloader. Validate responses before writing archive bytes. */
const fs = require('fs')
const path = require('path')
const got = require('got')
const { once } = require('events')
const { setTimeout: delay } = require('timers/promises')
const { validateChunkManifest } = require('./chunkManifest')

const DEFAULT_IDLE_TIMEOUT_MS = 120000
const PROGRESS_INTERVAL_MS = 1000
const TRANSPORT_ERRORS = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_GOT_REQUEST_ERROR', 'ERR_GOT_READ_ERROR', 'HTTP_RETRY', 'INCOMPLETE'])

function makeTimeoutOptions(options = {}) {
  const { timeout: _ignored, ...rest } = options || {}
  return { ...rest, timeout: { lookup: 15000, connect: 30000, secureConnect: 30000, response: 30000 } }
}
async function head(url, options = {}) {
  try {
    const res = await got.head(url, { ...makeTimeoutOptions(options), retry: { limit: 0 } })
    return { ok: true, status: res.statusCode, headers: res.headers }
  } catch (error) { return { ok: false, error: String(error?.message || error) } }
}
function getFilenameFromUrl(url) {
  try { return path.basename(new URL(url).pathname) || null } catch { return null }
}
function parseContentRange(value) {
  const match = String(value || '').match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
  if (!match) return null
  const range = { start: Number(match[1]), end: Number(match[2]), total: match[3] === '*' ? null : Number(match[3]) }
  if (![range.start, range.end].every(Number.isSafeInteger) || range.end < range.start
    || (range.total != null && (!Number.isSafeInteger(range.total) || range.total <= range.end))) return null
  return range
}
function readAvailableBytes(directory) {
  try {
    if (typeof fs.statfsSync !== 'function') return null
    const stat = fs.statfsSync(directory)
    return Number(stat.bavail) * Number(stat.bsize)
  } catch { return null }
}
function normalizeHash(value) {
  const hash = String(value || '').trim().toLowerCase().replace(/^sha256:/, '')
  return /^[a-f0-9]{64}$/.test(hash) ? hash : null
}
function failure(code, message, details) { return Object.assign(new Error(message), { code, details }) }
function cancelled(signal) { if (signal?.aborted) throw failure('CANCELLED', 'Download cancelled') }
function local(operation) {
  try { return operation() } catch (error) {
    if (error?.code === 'DISK_SPACE_LOW') throw error
    throw failure('IO', String(error?.message || error), { causeCode: error?.code })
  }
}
async function localAsync(operation) {
  try { return await operation() } catch (error) { throw failure('IO', String(error?.message || error), { causeCode: error?.code }) }
}
function remove(filePath) {
  local(() => { try { fs.unlinkSync(filePath) } catch (error) { if (error.code !== 'ENOENT') throw error } })
}
function readResumeMetadata(filePath) {
  let content
  try { content = fs.readFileSync(filePath, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw failure('IO', `Unable to read download metadata: ${error.message}`, { causeCode: error.code })
  }
  try {
    const metadata = JSON.parse(content)
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : null
  } catch { return null }
}
async function hashFile(filePath, signal, range = {}) {
  const hash = require('crypto').createHash('sha256')
  try {
    for await (const chunk of fs.createReadStream(filePath, range)) { cancelled(signal); hash.update(chunk) }
  } catch (error) {
    cancelled(signal)
    throw failure('IO', String(error?.message || error), { causeCode: error?.code })
  }
  cancelled(signal)
  return hash.digest('hex')
}
function retryLimit(value, fallback) { return Number.isInteger(value) ? Math.max(0, Math.min(value, 5)) : fallback }

async function downloadWithResume({
  url, destPath, onProgress, requestOptions, logger, signal,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, expectedSize, expectedSha256,
  minFreeBytes = 0, diskCheck, diskCheckIntervalMs = 1000,
  maxRetries = 2, maxChecksumRetries = 1, retryDelayMs = 500,
  chunkManifest, allowChecksumMismatch = false,
}) {
  const partPath = `${destPath}.part`
  const metaPath = `${destPath}.meta.json`
  const requestedHash = normalizeHash(expectedSha256)
  const requestedSize = expectedSize != null && Number.isSafeInteger(Number(expectedSize)) && Number(expectedSize) >= 0 ? Number(expectedSize) : null
  // Only callers supplying a catalog size may opt into size-based acceptance.
  const acceptBySize = allowChecksumMismatch === true && requestedSize != null
  const retryBudget = retryLimit(maxRetries, 2)
  const checksumBudget = retryLimit(maxChecksumRetries, 1)
  let metadata
  let total = requestedSize
  let resumed = false
  let retries = 0
  let checksumRetries = 0
  let lastProgressAt = Date.now()
  let lastProgressBytes = 0
  let smoothedBytesPerSecond
  let lastDiskCheckAt = 0
  let blocks
  const emitProgress = (transferred, force = false) => {
    const now = Date.now()
    const elapsed = now - lastProgressAt
    if (!force && elapsed < PROGRESS_INTERVAL_MS) return
    const rate = elapsed > 0 ? Math.max(0, transferred - lastProgressBytes) * 1000 / elapsed : 0
    smoothedBytesPerSecond = smoothedBytesPerSecond == null ? rate : smoothedBytesPerSecond * 0.7 + rate * 0.3
    lastProgressAt = now; lastProgressBytes = transferred
    const remainingBytes = total != null ? Math.max(0, total - (fs.existsSync(partPath) ? local(() => fs.statSync(partPath).size) : transferred)) : undefined
    local(() => onProgress?.({ percent: total ? Math.min(100, transferred / total * 100) : undefined, transferred, total, remainingBytes, bytesPerSecond: smoothedBytesPerSecond }))
  }
  const checkDisk = (remaining = 0) => {
    const availableBytes = readAvailableBytes(path.dirname(destPath))
    const details = { availableBytes, requiredBytes: remaining, minFreeBytes }
    let custom
    try { custom = diskCheck?.(details) } catch (error) {
      if (error?.code === 'DISK_SPACE_LOW') throw error
      throw failure('IO', String(error?.message || error), { causeCode: error?.code })
    }
    if (custom === false || (availableBytes != null && availableBytes < remaining + minFreeBytes)) throw failure('DISK_SPACE_LOW', 'Insufficient disk space', details)
  }
  const partialSize = () => local(() => fs.existsSync(partPath) ? fs.statSync(partPath).size : 0)
  const clearPartial = () => { remove(partPath); remove(metaPath) }
  const persistMeta = () => local(() => fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2), 'utf8'))
  const verify = async (filePath) => {
    const size = local(() => fs.statSync(filePath).size)
    if (total != null && size !== total) throw failure('SIZE_MISMATCH', `File size mismatch: expected ${total}, got ${size}`)
    const actual = requestedHash ? await hashFile(filePath, signal) : undefined
    const checksumMatched = requestedHash ? actual === requestedHash : undefined
    if (checksumMatched === false) {
      if (!acceptBySize) throw failure('CHECKSUM_MISMATCH', `File checksum mismatch: expected ${requestedHash}, got ${actual}`)
      logger?.warn?.('download_checksum_mismatch_accepted', { url, filePath, size, expected: requestedHash, actual })
    }
    return { size, sha256: actual, checksumMatched }
  }
  const finalize = async () => {
    const checked = await verify(partPath)
    cancelled(signal)
    local(() => fs.renameSync(partPath, destPath))
    remove(metaPath)
    emitProgress(checked.size, true)
    return { ok: true, path: destPath, resumed, ...checked, verified: Boolean(total != null || requestedHash) }
  }
  const backoff = async (attempt) => {
    cancelled(signal)
    await delay(Math.max(0, Math.min(retryDelayMs * attempt, 5000)), undefined, { signal })
    cancelled(signal)
  }
  // Each attempt owns one request and one file handle. Both close before retry,
  // hashing or promotion, including when a connection fails after its last byte.
  const transfer = async (offset, blockEnd, verifiedBytes = 0) => {
    const isBlock = blockEnd != null
    const options = makeTimeoutOptions(requestOptions)
    const headers = Object.fromEntries(Object.entries(options.headers || {}).filter(([key]) => !['range', 'if-range', 'accept-encoding'].includes(key.toLowerCase())))
    headers['accept-encoding'] = 'identity'
    if (offset > 0 || isBlock) {
      headers.range = `bytes=${offset}-${isBlock ? blockEnd : ''}`
      if (metadata.etag && !metadata.etag.startsWith('W/')) headers['if-range'] = metadata.etag
      else if (metadata.lastModified) headers['if-range'] = metadata.lastModified
    }
    let request
    let handle
    let idleTimer
    const armIdle = () => {
      clearTimeout(idleTimer)
      if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) idleTimer = setTimeout(() => request.destroy(failure('ETIMEDOUT', `Download stalled: no data received within ${idleTimeoutMs}ms`)), idleTimeoutMs)
    }
    try {
      cancelled(signal)
      request = got.stream(url, { ...options, headers, retry: { limit: 0 }, throwHttpErrors: false, decompress: false, signal })
      request.on('error', () => {})
      armIdle()
      const [response] = await once(request, 'response')
      const status = response.statusCode
      if (isBlock && status === 200) throw failure('RANGE_UNSUPPORTED', 'Server ignored block range')
      if (status === 416) throw failure('RANGE_NOT_SATISFIABLE', 'Server rejected resume range (416)')
      if (status !== 200 && status !== 206) throw failure(status === 408 || status === 429 || status >= 500 ? 'HTTP_RETRY' : 'HTTP', `HTTP ${status}`)
      if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') throw failure('INVALID_RANGE', 'Encoded archive response cannot be resumed safely')
      const range = parseContentRange(response.headers['content-range'])
      const lengthValue = response.headers['content-length']
      const length = lengthValue == null ? null : Number(lengthValue)
      if (status === 206) {
        if (!range || range.start !== offset || range.total == null || (total != null && range.total !== total) || (isBlock && range.end !== blockEnd)
          || (length != null && length !== range.end - range.start + 1)) throw failure('INVALID_RANGE', `Invalid Content-Range for requested offset ${offset}: ${response.headers['content-range'] || '(missing)'}`)
        if (offset > 0 && metadata.etag && response.headers.etag && metadata.etag !== response.headers.etag) throw failure('INVALID_RANGE', 'Remote file validator changed during resume')
        total = total ?? range.total
      } else {
        if (length != null && (!Number.isSafeInteger(length) || length < 0 || (total != null && length !== total))) throw failure('INVALID_RANGE', `Unexpected Content-Length: ${lengthValue}`)
        total = total ?? length
        if (offset > 0) logger?.warn?.('download_restart', { url, destPath, reason: 'range_ignored' })
        offset = 0
      }
      metadata.etag = response.headers.etag || metadata.etag
      metadata.lastModified = response.headers['last-modified'] || metadata.lastModified
      persistMeta()
      handle = await localAsync(() => fs.promises.open(partPath, isBlock ? (fs.existsSync(partPath) ? 'r+' : 'w+') : offset > 0 ? 'r+' : 'w'))
      // A validated 200 response truncates the old partial first. Capacity must
      // include those released bytes before reserving the fresh download.
      checkDisk(total != null ? Math.max(0, total - (isBlock ? partialSize() : offset)) : 0)
      let position = offset
      lastProgressBytes = isBlock ? verifiedBytes : position
      if (!isBlock) resumed = offset > 0
      for await (const chunk of request) {
        cancelled(signal)
        armIdle()
        if ((total != null && position + chunk.length > total) || (range && position + chunk.length > range.end + 1)) throw failure('INVALID_RANGE', 'Response exceeded its declared byte range')
        let written = 0
        while (written < chunk.length) {
          const result = await localAsync(() => handle.write(chunk, written, chunk.length - written, position + written))
          if (!result.bytesWritten) throw failure('IO', 'Unable to write downloaded bytes')
          written += result.bytesWritten
        }
        position += chunk.length
        if (Date.now() - lastDiskCheckAt >= diskCheckIntervalMs) {
          lastDiskCheckAt = Date.now()
          checkDisk(total != null ? Math.max(0, total - (isBlock ? partialSize() : position)) : 0)
        }
        emitProgress(isBlock ? verifiedBytes + position - offset : position)
      }
      if (range && position !== range.end + 1) throw failure('INCOMPLETE', 'Response ended before its declared byte range')
      if (!isBlock && total != null && position !== total) throw failure('INCOMPLETE', `File size mismatch: expected ${total}, got ${position}`)
    } finally {
      clearTimeout(idleTimer)
      request?.destroy()
      if (handle) await localAsync(() => handle.close())
    }
  }
  const repairBlocks = async () => {
    const size = partialSize()
    const missing = []
    let verifiedBytes = 0
    for (let index = 0; index < blocks.hashes.length; index++) {
      cancelled(signal)
      const start = index * blocks.chunkSizeBytes
      const end = Math.min(total, start + blocks.chunkSizeBytes) - 1
      const valid = size > end && await hashFile(partPath, signal, { start, end }) === blocks.hashes[index]
      if (valid) verifiedBytes += end - start + 1
      else missing.push({ index, start, end })
    }
    resumed = verifiedBytes > 0
    for (const { index, start, end } of missing) {
      let attempts = 0
      while (true) {
        try {
          await transfer(start, end, verifiedBytes)
          if (await hashFile(partPath, signal, { start, end }) !== blocks.hashes[index]) throw failure('BLOCK_CHECKSUM_MISMATCH', `Block ${index} checksum mismatch`)
          verifiedBytes += end - start + 1
          break
        } catch (error) {
          cancelled(signal)
          if (TRANSPORT_ERRORS.has(error.code) && partialSize() > end && await hashFile(partPath, signal, { start, end }) === blocks.hashes[index]) {
            verifiedBytes += end - start + 1
            break
          }
          const retryable = TRANSPORT_ERRORS.has(error.code) || ['BLOCK_CHECKSUM_MISMATCH', 'INVALID_RANGE', 'RANGE_NOT_SATISFIABLE'].includes(error.code)
          if (!retryable || attempts++ >= retryBudget) {
            error.blockAttemptExhausted = true
            throw error
          }
          logger?.warn?.('download_block_retry', { url, destPath, index, attempt: attempts, code: error.code })
          await backoff(attempts)
        }
      }
    }
  }
  try {
    cancelled(signal)
    if (expectedSha256 && !requestedHash) throw failure('VALIDATION', 'Invalid expected SHA-256')
    // Block hashes would reject files that the size-based policy accepts.
    if (chunkManifest != null && !acceptBySize) {
      if (!requestedHash || requestedSize == null) throw failure('VALIDATION', 'Block downloads require expected archive size and SHA-256')
      blocks = validateChunkManifest(chunkManifest, { sizeBytes: requestedSize, sha256: requestedHash })
    }
    local(() => fs.mkdirSync(path.dirname(destPath), { recursive: true }))
    const headResult = await head(url, { ...requestOptions, signal })
    cancelled(signal)
    const remote = headResult.headers || {}
    const headSize = Number(remote['content-length'])
    total = total ?? (Number.isSafeInteger(headSize) && headSize >= 0 ? headSize : null)
    if (fs.existsSync(destPath)) {
      try {
        if (total == null && !requestedHash) throw failure('SIZE_MISMATCH', 'Cannot verify existing file')
        const checked = await verify(destPath)
        return { ok: true, path: destPath, resumed: false, ...checked, verified: true }
      } catch (error) {
        if (!['SIZE_MISMATCH', 'CHECKSUM_MISMATCH'].includes(error.code)) throw error
        if (blocks && !fs.existsSync(partPath)) local(() => fs.renameSync(destPath, partPath))
        else remove(destPath)
      }
    }
    const previousMeta = readResumeMetadata(metaPath)
    if (previousMeta && fs.existsSync(partPath)) {
      const changed = previousMeta.url !== url || (previousMeta.expectedSha256 && previousMeta.expectedSha256 !== requestedHash)
        || (previousMeta.expectedSize != null && previousMeta.expectedSize !== requestedSize)
        || (previousMeta.etag && remote.etag && previousMeta.etag !== remote.etag)
        || (previousMeta.lastModified && remote['last-modified'] && previousMeta.lastModified !== remote['last-modified'])
      // Complete candidates are checked by verify() under the caller's policy;
      // independently verifiable blocks can also survive mirror changes.
      const canVerifyContents = Boolean(blocks || (requestedHash && total != null && partialSize() === total))
      if (changed && !canVerifyContents) { clearPartial(); logger?.warn?.('download_partial_reset', { url, destPath, reason: 'file_identity_changed' }) }
    }
    metadata = { url, expectedSize: requestedSize, expectedSha256: requestedHash, etag: remote.etag || previousMeta?.etag || null, lastModified: remote['last-modified'] || previousMeta?.lastModified || null }
    while (true) {
      cancelled(signal)
      try {
        let start = partialSize()
        if (total != null && start > total) { clearPartial(); start = 0 }
        if (blocks) {
          persistMeta()
          await repairBlocks()
          return await finalize()
        }
        if (fs.existsSync(partPath) && total != null && start === total) { resumed = true; return await finalize() }
        persistMeta()
        checkDisk(total != null ? Math.max(0, total - start) : 0)
        try { await transfer(start) } catch (error) {
          // The peer can reset a chunked response after its final payload byte.
          // Content verification is still valid when the network retry budget
          // is zero; local I/O and cancellation must remain failures.
          if (TRANSPORT_ERRORS.has(error.code) && requestedHash && total != null && partialSize() === total) return await finalize()
          throw error
        }
        return await finalize()
      } catch (error) {
        cancelled(signal)
        if (error.code === 'RANGE_UNSUPPORTED') {
          blocks = null
          clearPartial()
          logger?.warn?.('download_restart', { url, destPath, reason: 'block_range_ignored' })
          continue
        }
        if (error.code === 'BLOCK_CHECKSUM_MISMATCH') { clearPartial(); throw error }
        if (error.blockAttemptExhausted) throw error
        if (error.code === 'CHECKSUM_MISMATCH') {
          clearPartial()
          if (checksumRetries++ >= checksumBudget) throw error
          logger?.warn?.('download_checksum_retry', { url, destPath, attempt: checksumRetries, error: error.message })
          await backoff(checksumRetries)
          continue
        }
        const protocolError = ['INVALID_RANGE', 'RANGE_NOT_SATISFIABLE'].includes(error.code)
        const transportError = TRANSPORT_ERRORS.has(error.code)
        if ((!protocolError && !transportError) || retries++ >= retryBudget) throw error
        if (protocolError) clearPartial()
        logger?.warn?.('download_retry', { url, destPath, attempt: retries, code: error.code, offset: partialSize() })
        await backoff(retries)
      }
    }
  } catch (error) {
    const code = signal?.aborted || error?.name === 'AbortError' ? 'CANCELLED' : error?.code || 'IO'
    logger?.error?.('download_error', { url, destPath, code, error: String(error?.message || error) })
    return { ok: false, error: String(error?.message || error), code, ...(error?.details ? { details: error.details } : {}) }
  }
}

async function downloadToDirectory({ directory, filename, ...options }) {
  const name = filename || getFilenameFromUrl(options.url) || `download-${Date.now()}`
  const result = await downloadWithResume({ ...options, destPath: path.join(directory, name) })
  return result.ok ? { ...result, filename: name } : result
}
module.exports = { downloadToDirectory, downloadWithResume, head, parseContentRange, readAvailableBytes, normalizeHash, readResumeMetadata }
