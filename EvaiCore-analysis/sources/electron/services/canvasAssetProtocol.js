const fs = require('fs')
const { Readable } = require('stream')
const PREVIEW_SIZES = new Set(['256', '512', '1536', '3072'])

const STORAGE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/
function canvasAssetUrl(storageKey, size = 'original', identity) {
  if (!STORAGE_KEY_RE.test(storageKey) || (size !== 'original' && !PREVIEW_SIZES.has(String(size)))) throw new Error('Invalid canvas asset URL')
  if (identity !== undefined && !/^[a-f0-9]{64}$/.test(identity)) throw new Error('Invalid canvas asset identity')
  return `evai-asset://media/${encodeURIComponent(storageKey)}?size=${size}${identity ? `&v=${identity}` : ''}`
}
function parseAssetUrl(value) {
  const url = new URL(value)
  const storageKey = decodeURIComponent(url.pathname.slice(1))
  const size = url.searchParams.get('size') || 'original'
  if (url.protocol !== 'evai-asset:' || url.hostname !== 'media' || url.username || url.password || url.port || url.hash
    || !STORAGE_KEY_RE.test(storageKey) || (size !== 'original' && !PREVIEW_SIZES.has(size))
    || [...url.searchParams.keys()].some((key) => key !== 'size' && key !== 'v') || url.searchParams.getAll('size').length > 1
    || url.searchParams.getAll('v').length > 1 || url.searchParams.has('v') && !/^[a-f0-9]{64}$/.test(url.searchParams.get('v'))) throw new Error('Invalid canvas asset URL')
  return { storageKey, size }
}
function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value || '')
  if (!match || (!match[1] && !match[2]) || !size) return null
  let start, end
  if (!match[1]) { start = Math.max(0, size - Number(match[2])); end = size - 1 }
  else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1 }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return null
  return { start, end }
}
function createCanvasAssetProtocolHandler(repository) {
  return async function handle(request, retry = false) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, ETag' }
    let parsed
    try { parsed = parseAssetUrl(request.url) } catch { return new Response(null, { status: 400, headers: cors }) }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: cors })
    try {
      if (request.signal.aborted) return new Response(null, { status: 499, headers: cors })
      const worker = typeof repository === 'function' ? repository() : repository
      const media = await worker.resolveAssetMedia(parsed.storageKey, parsed.size, { signal: request.signal })
      if (request.signal.aborted) return new Response(null, { status: 499, headers: cors })
      const headers = { ...cors, 'Content-Type': /^[\w.+-]+\/[\w.+-]+$/.test(media.mimeType) ? media.mimeType : 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: `"${media.identity}"`, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' }
      const rangeValue = request.headers.get('range')
      if (!rangeValue && request.headers.get('if-none-match') === headers.ETag) return new Response(null, { status: 304, headers })
      const range = rangeValue ? parseRange(rangeValue, media.size) : undefined
      if (range === null) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${media.size}` } })
      if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${media.size}`
      headers['Content-Length'] = String(range ? range.end - range.start + 1 : media.size)
      const status = range ? 206 : 200
      if (request.method === 'HEAD' || !media.size) return new Response(null, { status, headers })
      const file = await fs.promises.open(media.path, 'r')
      if (request.signal.aborted) { await file.close(); return new Response(null, { status: 499, headers: cors }) }
      const stream = file.createReadStream({ ...(range || {}), autoClose: true })
      const abort = () => stream.destroy()
      request.signal.addEventListener('abort', abort, { once: true })
      stream.once('close', () => request.signal.removeEventListener('abort', abort))
      return new Response(Readable.toWeb(stream), { status, headers })
    } catch (error) {
      // A switch may finish between resolving the stable storage key and opening its file.
      if (error.code === 'ENOENT' && !retry && !request.signal.aborted) return handle(request, true)
      const retryable = error.code === 'BUSY' || error.code === 'CLOSED'
      return new Response(null, { status: error.code === 'ABORTED' ? 499 : error.code === 'NOT_FOUND' || error.code === 'ENOENT' ? 404 : error.code === 'VALIDATION' ? 400 : error.code === 'PREVIEW_UNSUPPORTED' ? 415 : error.code === 'PREVIEW_RESOURCE_LIMIT' ? 422 : retryable ? 503 : 500, headers: { ...cors, ...(retryable ? { 'Retry-After': '1' } : {}) } })
    }
  }
}
function registerCanvasAssetScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{ scheme: 'evai-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }])
}
module.exports = { canvasAssetUrl, parseAssetUrl, parseRange, createCanvasAssetProtocolHandler, registerCanvasAssetScheme }
