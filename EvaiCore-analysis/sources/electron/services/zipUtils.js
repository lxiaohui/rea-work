/**
 * 内容更新 - Zip 解压（防 zip-slip）
 *
 * 目标：安全解压更新包，避免 zip-slip（路径穿越）攻击：
 * - 禁止 `..`、绝对路径、盘符前缀等
 * - 解压输出必须严格落在 outDir 内
 */

const fs = require('fs')
const path = require('path')
const yauzl = require('yauzl')
const { Transform } = require('stream')
const { pipeline } = require('stream/promises')
const { createExtractionDiagnostics } = require('./extractionDiagnostics')

function isZipSlipPath(zipEntryName) {
  // Zip entry 一律使用 `/`（posix 风格）分隔
  const normalized = path.posix.normalize(zipEntryName)
  if (normalized.startsWith('..')) return true
  if (normalized.includes('/..')) return true
  if (normalized.startsWith('/')) return true
  if (/^[a-zA-Z]:/.test(normalized)) return true
  return false
}

function resolveSafeOutPath(outDir, zipEntryName) {
  const normalized = path.posix.normalize(zipEntryName)
  const outRoot = path.resolve(outDir)
  const outPath = path.resolve(outDir, normalized)
  if (outPath === outRoot) return outPath
  if (!outPath.startsWith(outRoot + path.sep)) {
    throw new Error(`zip-slip detected: ${zipEntryName}`)
  }
  return outPath
}

async function extractZipSafe(zipPath, outDir, opts = {}) {
  const minFreeBytes = Math.max(0, Number(opts.minFreeBytes || 0))
  const diskCheckIntervalBytes = Math.max(1, Number(opts.diskCheckIntervalBytes || 16 * 1024 * 1024))
  const diskCheckIntervalMs = 500
  let lastDiskCheckAt = -Infinity
  let checkedBytes = 0
  let extractedBytes = 0
  let completedEntries = 0
  let completedWrittenBytes = 0
  let writeStream = null
  let activeReadStream = null
  let entryExtractedBytes = 0
  let availableBytes = null
  const diagnostic = createExtractionDiagnostics({
    logger: opts.logger, prefix: 'zip_extract',
    context: { ...opts.logContext, zipPath, outDir },
    sample: () => ({
      completedEntries, extractedBytes, writtenBytes: completedWrittenBytes + Number(writeStream?.bytesWritten || 0),
      entryExtractedBytes, entryWrittenBytes: Number(writeStream?.bytesWritten || 0), availableBytes, minFreeBytes,
      aborted: Boolean(opts.signal?.aborted),
      outputPendingOpen: Boolean(writeStream?.pending), outputNeedDrain: Boolean(writeStream?.writableNeedDrain),
      outputBufferedBytes: Number(writeStream?.writableLength || 0), outputClosed: Boolean(writeStream?.closed),
      inputEnded: Boolean(activeReadStream?.readableEnded), inputDestroyed: Boolean(activeReadStream?.destroyed),
      inputBufferedBytes: Number(activeReadStream?.readableLength || 0),
    }),
  })
  // The installer samples the same live counters, so its outer watchdog does
  // not mistake a long, healthy extraction for an idle operation.
  try { opts.onDiagnostics?.(diagnostic.snapshot) } catch {}
  const checkDisk = async (force = false) => {
    if (opts.signal?.aborted) throw Object.assign(new Error('Extraction cancelled'), { code: 'CANCELLED' })
    if (!force && checkedBytes < diskCheckIntervalBytes && Date.now() - lastDiskCheckAt < diskCheckIntervalMs) return
    checkedBytes = 0
    lastDiskCheckAt = Date.now()
    if (typeof fs.promises.statfs !== 'function') return
    const previousStage = diagnostic.snapshot().stage
    diagnostic.update({ stage: 'disk_check' })
    const stat = await fs.promises.statfs(outDir)
    availableBytes = Number(stat.bavail || 0) * Number(stat.bsize || stat.frsize || 0)
    if (typeof opts.diskCheck === 'function') {
      diagnostic.update({ stage: 'disk_reservation' })
      await opts.diskCheck({ availableBytes, minFreeBytes, extractedBytes })
    }
    if (opts.signal?.aborted) throw Object.assign(new Error('Extraction cancelled'), { code: 'CANCELLED' })
    if (availableBytes < minFreeBytes) {
      diagnostic.update({ stage: 'disk_check' }, false)
      throw Object.assign(new Error('Insufficient disk space during extraction'), { code: 'DISK_SPACE_LOW', details: { availableBytes, minFreeBytes } })
    }
    diagnostic.update({ stage: previousStage })
  }

  try {
    diagnostic.update({ stage: 'mkdir_output' })
    await fs.promises.mkdir(outDir, { recursive: true })
  } catch (error) {
    const result = { ok: false, error: String(error?.message || error), code: error?.code, stage: 'mkdir_output' }
    diagnostic.finish(result, error)
    return result
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (result, error) => {
      if (settled) return
      settled = true
      const details = diagnostic.snapshot()
      diagnostic.finish({ ...result, stage: details.stage }, error)
      resolve({ ...result, details: { ...details, ...(error?.details || {}), ...(result.details || {}) } })
    }
    diagnostic.update({ stage: 'open' })
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        finish({ ok: false, error: String(err?.message || err || 'open failed'), code: err?.code, stage: 'open' }, err)
        return
      }
      diagnostic.update({ stage: 'next_entry', totalEntries: zipfile.entryCount, archiveBytes: zipfile.fileSize })
      diagnostic.log('info', 'opened')

      let closed = false
      const close = () => {
        if (closed) return
        closed = true
        try {
          zipfile.close()
        } catch {
          // 忽略
        }
      }

      zipfile.on('entry', async (entry) => {
        const fileName = entry.fileName
        entryExtractedBytes = 0
        writeStream = null
        activeReadStream = null
        diagnostic.update({ stage: 'validate_entry', entry: fileName, entryCompressedBytes: entry.compressedSize,
          entryUncompressedBytes: entry.uncompressedSize, compressionMethod: entry.compressionMethod })
        try {
          await checkDisk()
          if (isZipSlipPath(fileName)) {
            throw new Error(`zip-slip detected: ${fileName}`)
          }

          const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff
          const fileType = unixMode & 0xf000
          if (fileType && fileType !== 0x8000 && fileType !== 0x4000) throw new Error(`unsupported zip entry type: ${fileName}`)

          const outPath = resolveSafeOutPath(outDir, fileName)
          diagnostic.update({ outputPath: outPath })

          if (/\/$/.test(fileName)) {
            diagnostic.update({ stage: 'mkdir_entry' })
            await fs.promises.mkdir(outPath, { recursive: true })
            completedEntries++
            diagnostic.update({ stage: 'next_entry', lastCompletedEntry: fileName })
            zipfile.readEntry()
            return
          }

          diagnostic.update({ stage: 'mkdir_entry' })
          await fs.promises.mkdir(path.dirname(outPath), { recursive: true })

          diagnostic.update({ stage: 'open_entry_stream' })
          zipfile.openReadStream(entry, async (streamErr, readStream) => {
            if (streamErr || !readStream) {
              close()
              finish({ ok: false, error: String(streamErr?.message || streamErr || 'read stream failed'), code: streamErr?.code, stage: 'read', entry: fileName }, streamErr)
              return
            }
            activeReadStream = readStream

            try {
              let streamErrorStage = null
              // Apply backpressure while checking space. Disk queries are async,
              // and the reservation callback is batched across small files.
              const monitor = new Transform({
                transform(chunk, _encoding, callback) {
                  checkedBytes += chunk.length
                  extractedBytes += chunk.length
                  entryExtractedBytes += chunk.length
                  diagnostic.update({}, true)
                  checkDisk().then(() => callback(null, chunk), callback)
                },
              })
              diagnostic.update({ stage: 'streaming' })
              writeStream = fs.createWriteStream(outPath, { flags: 'wx' })
              // pipeline propagates errors to all streams. The first emitter
              // identifies the originating side rather than its consequences.
              readStream.once('error', () => { streamErrorStage ||= 'read_inflate' })
              monitor.once('error', () => { streamErrorStage ||= diagnostic.snapshot().stage })
              writeStream.once('error', () => { streamErrorStage ||= 'write_output' })
              try { await pipeline(readStream, monitor, writeStream) } catch (error) {
                diagnostic.update({ stage: streamErrorStage || diagnostic.snapshot().stage }, false)
                throw error
              }
              completedWrittenBytes += Number(writeStream.bytesWritten || 0)
              writeStream = null
              completedEntries++
              diagnostic.update({ stage: 'next_entry', lastCompletedEntry: fileName })
              zipfile.readEntry()
            } catch (e) {
              close()
              finish({ ok: false, error: String(e?.message || e), code: e?.code, stage: 'write', entry: fileName }, e)
            }
          })
        } catch (e) {
          close()
          finish({ ok: false, error: String(e?.message || e), code: e?.code, stage: 'validate', entry: fileName }, e)
        }
      })

      zipfile.on('end', async () => {
        close()
        try {
          await checkDisk(true)
          finish({ ok: true, outDir })
        } catch (error) {
          finish({ ok: false, error: String(error?.message || error), code: error?.code, stage: 'disk' }, error)
        }
      })

      zipfile.on('error', (e) => {
        close()
        finish({ ok: false, error: String(e?.message || e), code: e?.code, stage: 'zip' }, e)
      })

      // Attach all listeners before asking yauzl to emit the first entry.
      zipfile.readEntry()
    })
  })
}

module.exports = { extractZipSafe }
