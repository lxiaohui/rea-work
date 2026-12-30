const http = require('http')
const path = require('path')
const { pipeline } = require('stream/promises')
const { parentPort, workerData } = require('worker_threads')
const got = require('got')
const { ProxyAgent } = require('proxy-agent')
const { createHash, randomUUID } = require('crypto')
const { DEFAULT_IMAGE_HISTORY_BYTES, RequestBodyTooLargeError, prepareResponsesRequest } = require('./requestBodyBudget')
const { reduceCompactionRequest, nativeCompactionMetadata } = require('./compactionRequest')
const { readRequestBody } = require('./requestBodyIngress')
const { compactTransportRecord, safeOrigin, transportError } = require('./transportDiagnostics')
const { evaiClientHeaders } = require('../../../common/evaiClientHeader')
const { createOfficialRouteFallback } = require('../officialRouteFallback')

// Start conservatively; reduce further only after the provider rejects again.
const COMPACT_TEXT_BUDGET_RATIOS = [0.75, 2 / 3, 0.25]
const MAX_COMPACTION_FAILURES = 32

const HOP_HEADERS = new Set(['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'content-encoding'])

function sendError(response, status, code, message) {
  if (response.destroyed) return
  if (response.headersSent) { response.destroy(); return }
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: { type: 'invalid_request_error', code, message } }))
}

async function createRequestBodyProxyServer({
  baseUrl,
  apiKey,
  networkPolicy,
  standbyBaseUrl,
  officialRouteStateDir,
  routeSelector = networkPolicy === 'direct' && standbyBaseUrl ? createOfficialRouteFallback({
    stateDirectory: officialRouteStateDir, primaryBaseUrl: baseUrl, standbyBaseUrl,
  }) : null,
  // Native compaction owns text history; inline images have a separate budget.
  maxRequestBytes = Infinity,
  maxIncomingBytes = 128 * 1024 * 1024,
  maxImageBytes = DEFAULT_IMAGE_HISTORY_BYTES,
  contextFilesDir,
}) {
  const upstreamBase = new URL(baseUrl)
  if (!['https:', 'http:'].includes(upstreamBase.protocol) || upstreamBase.username || upstreamBase.password) throw new Error('Invalid upstream URL')
  // Official traffic follows the application's direct-connect policy. Resolve
  // explicitly so even npm proxy variables cannot override it; custom channels
  // retain their existing environment-based proxy support.
  const agent = new ProxyAgent(networkPolicy === 'direct' ? { getProxyForUrl: () => '' } : undefined)
  const terminalCompactionFailures = new Map()
  const server = http.createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      sendError(response, 401, 'invalid_api_key', 'Unauthorized local model request.')
      return
    }
    let url
    try { url = new URL(request.url, 'http://127.0.0.1') } catch {
      sendError(response, 400, 'invalid_request', 'Invalid model request URL.')
      return
    }
    const allowed = request.method === 'POST' && ['/responses', '/responses/compact'].includes(url.pathname) ||
      request.method === 'GET' && url.pathname === '/models'
    if (!allowed || !request.url.startsWith('/') || request.url.startsWith('//')) {
      sendError(response, 404, 'not_found', 'Unsupported model endpoint.')
      return
    }
    if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') {
      sendError(response, 400, 'unsupported_encoding', 'Compressed model requests are not supported by this transport.')
      return
    }
    const controller = new AbortController()
    const startedAt = performance.now()
    const trace = {
      requestId: randomUUID(), method: request.method, endpoint: url.pathname,
      targetOrigin: safeOrigin(baseUrl), networkPolicy: networkPolicy === 'direct' ? 'direct' : 'environment',
      proxyMode: networkPolicy === 'direct' ? 'direct' : 'unresolved', phase: 'read-body', attempt: 0,
      declaredBytes: request.headers['content-length'] === undefined ? undefined : Number(request.headers['content-length']),
    }
    const correlate = metadata => {
      const threadId = String(metadata?.thread_id || metadata?.conversation_id || '')
      const turnId = String(metadata?.turn_id || '')
      if (/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)) trace.threadId = threadId
      if (/^[a-zA-Z0-9_-]{1,128}$/.test(turnId)) trace.turnId = turnId
    }
    try { correlate(JSON.parse(request.headers['x-codex-turn-metadata'] || '{}')) } catch { /* Optional correlation data. */ }
    let terminalLogged = false
    let upstreamFailure = null
    const report = (event, extra = {}) => {
      try {
        parentPort?.postMessage({ type: 'transport-diagnostic', record: compactTransportRecord({
          ...trace, ts: new Date().toISOString(), durationMs: performance.now() - startedAt, ...extra, event,
        }) })
      } catch { /* Logging must not affect a request or its response stream. */ }
    }
    const finish = (event, extra) => {
      if (terminalLogged) return
      terminalLogged = true
      report(event, extra)
    }
    response.once('close', () => {
      if (!response.writableFinished) {
        if (upstreamFailure && upstreamFailure.name !== 'AbortError') finish('request-failed', transportError(upstreamFailure, [apiKey]))
        else finish('request-cancelled')
      }
      controller.abort()
    })
    report('request-start')
    let compactionFailureKey = ''
    try {
      // Spill large authenticated native requests before parsing. Historical
      // pixels are archived before the retained-data memory guard, allowing
      // existing oversized sessions (including compaction) to recover.
      const rawBody = await readRequestBody(request, { signal: controller.signal, maxIncomingBytes, contextFilesDir })
      trace.bufferedBytes = rawBody.length
      trace.phase = 'prepare-body'
      let metadata = {}
      try {
        const value = request.headers['x-codex-turn-metadata'] ||
          JSON.parse(rawBody.toString('utf8')).client_metadata?.['x-codex-turn-metadata']
        metadata = typeof value === 'string' ? JSON.parse(value) : {}
      } catch { /* Metadata is optional and must not reject normal requests. */ }
      const threadId = String(metadata?.thread_id || metadata?.conversation_id || '')
      correlate(metadata)
      const safeThreadId = /^[a-zA-Z0-9_-]{1,128}$/.test(threadId) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(threadId)
        ? threadId : threadId ? createHash('sha256').update(threadId).digest('hex') : ''
      const imageFilesDir = contextFilesDir ? path.join(contextFilesDir, ...(safeThreadId ? [safeThreadId, 'context'] : ['transport'])) : undefined
      const compactMetadata = nativeCompactionMetadata(rawBody, request.headers)
      const compaction = url.pathname === '/responses/compact' || Boolean(compactMetadata)
      if (compaction && typeof compactMetadata?.turn_id === 'string' && compactMetadata.turn_id) {
        const parsed = JSON.parse(rawBody.toString('utf8'))
        const hash = createHash('sha256').update(JSON.stringify({ model: parsed.model, instructions: parsed.instructions, input: parsed.input })).digest('hex')
        compactionFailureKey = `${compactMetadata.thread_id || ''}:${compactMetadata.turn_id}:${hash}`
        const previousFailure = terminalCompactionFailures.get(compactionFailureKey)
        if (previousFailure) throw previousFailure
      }
      const imageOptions = { signal: controller.signal, maxImageBytes, omitEarlierUserImages: true, preserveLatestImages: true, contextFilesDir: imageFilesDir }
      const prepared = request.method === 'POST' ? await prepareResponsesRequest(rawBody, maxRequestBytes, imageOptions) : null
      let body = prepared?.body
      // Routine archival preserves a usable local reference and needs no
      // warning. Reserve the existing warning for budget-driven omission.
      let omittedUserImages = (prepared?.omittedUserImages || 0) - (prepared?.referencedUserImages || 0)
      let omittedToolImages = (prepared?.omittedToolImages || 0) - (prepared?.referencedToolImages || 0)
      // Read the startup choice before submitting; this performs no network probes.
      trace.phase = 'route-check'
      const selectedBase = new URL(routeSelector ? await routeSelector.select(baseUrl, { signal: controller.signal }) : baseUrl)
      trace.targetOrigin = safeOrigin(selectedBase)
      const target = new URL(selectedBase)
      target.pathname = selectedBase.pathname.replace(/\/$/, '') + url.pathname
      for (const key of new Set(url.searchParams.keys())) {
        target.searchParams.delete(key)
        for (const value of url.searchParams.getAll(key)) target.searchParams.append(key, value)
      }
      const headers = evaiClientHeaders(target, Object.fromEntries(Object.entries(request.headers).filter(([key]) => !HOP_HEADERS.has(key))))
      headers['accept-encoding'] = 'identity'
      let imageFallbackAttempted = false
      let compactTextAttempts = 0
      for (;;) {
        if (controller.signal.aborted) return
        trace.phase = 'connect'
        trace.attempt += 1
        trace.upstreamStatus = undefined
        trace.status = undefined
        trace.sentBytes = body?.length || 0
        upstreamFailure = null
        const proxyUrl = await agent.getProxyForUrl(target.href)
        if (proxyUrl) {
          trace.proxyOrigin = safeOrigin(proxyUrl)
          try { trace.proxyMode = new URL(proxyUrl).protocol.replace(':', '') } catch { trace.proxyMode = 'invalid' }
        } else { trace.proxyMode = 'direct'; trace.proxyOrigin = undefined }
        const attemptStartedAt = performance.now()
        const upstream = got.stream(target, {
          method: request.method, headers, body, signal: controller.signal,
          agent: { http: agent, https: agent }, followRedirect: false,
          retry: { limit: 0 }, throwHttpErrors: false,
        })
        upstream.on('error', error => { upstreamFailure = error })
        const upstreamResponse = await new Promise((resolve, reject) => {
          upstream.once('error', reject)
          upstream.once('response', resolve)
        })
        trace.upstreamStatus = upstreamResponse.statusCode
        trace.status = upstreamResponse.statusCode
        trace.responseHeadMs = performance.now() - attemptStartedAt
        report('upstream-response')
        if (upstreamResponse.statusCode === 413 && body) {
          // Only retry a rejected request when its body can actually shrink.
          // Never forward the 413 headers: app-server would retry it unchanged.
          upstream.destroy()
          trace.phase = 'prepare-retry'
          if (!imageFallbackAttempted) {
            imageFallbackAttempted = true
            // A provider has rejected the original request. Prepare a genuinely
            // smaller request, including user images and the latest screenshot.
            // Preserve the upstream status in any terminal size error.
            try {
              let reduced = await prepareResponsesRequest(body, maxRequestBytes, {
                ...imageOptions, omitAllEarlierToolImages: true,
              })
              let omittedUsers = reduced.omittedUserImages || 0
              let omittedTools = reduced.omittedToolImages || 0
              try {
                reduced = await prepareResponsesRequest(reduced.body, Math.min(maxRequestBytes, Math.floor(body.length / 2)), {
                  ...imageOptions,
                })
                omittedUsers += reduced.omittedUserImages || 0
                omittedTools += reduced.omittedToolImages || 0
              } catch (error) {
                if (!(error instanceof RequestBodyTooLargeError)) throw error
                // If protected non-image content cannot fit the lower budget,
                // an already smaller body can still be tried against upstream.
              }
              if (reduced.body.length < body.length) {
                body = reduced.body
                omittedUserImages += omittedUsers
                omittedToolImages += omittedTools
                continue
              }
            } catch (error) {
              if (!(error instanceof RequestBodyTooLargeError)) throw error
            }
          }
          if (compaction && compactTextAttempts < COMPACT_TEXT_BUDGET_RATIOS.length) {
            const reduced = reduceCompactionRequest(body, Math.floor(body.length * COMPACT_TEXT_BUDGET_RATIOS[compactTextAttempts]), {
              signal: controller.signal,
              // Native Responses compaction appends its own user-role summary
              // prompt after the latest real user request. Preserve both.
              preserveLastUserMessages: url.pathname === '/responses' ? 2 : 1,
            })
            if (reduced.length < body.length) {
              body = reduced
              compactTextAttempts++
              continue
            }
          }
          throw new RequestBodyTooLargeError(body.length, maxRequestBytes, {
            upstreamRejected: true, compaction,
          })
        }
        if (upstreamResponse.statusCode < 400 && omittedUserImages + omittedToolImages > 0) {
          parentPort?.postMessage({ type: 'image-history-reduced', notice: {
            threadId: metadata?.thread_id || metadata?.conversation_id || '', turnId: metadata?.turn_id || '',
            omittedUserImages, omittedToolImages,
          } })
        }
        const responseHeaders = Object.fromEntries(Object.entries(upstreamResponse.headers).filter(([key]) => !HOP_HEADERS.has(key)))
        response.writeHead(upstreamResponse.statusCode, responseHeaders)
        response.flushHeaders()
        trace.phase = 'stream'
        await pipeline(upstream, response)
        if (upstreamResponse.statusCode >= 400) finish('request-failed', { errorCode: `HTTP_${upstreamResponse.statusCode}`, errorCategory: 'upstream-http', errorMessage: `Upstream returned HTTP ${upstreamResponse.statusCode}.` })
        else { trace.phase = 'complete'; finish('request-complete') }
        return
      }
    } catch (error) {
      if (controller.signal.aborted) { finish('request-cancelled'); return }
      // A deterministic oversized input is not a transient stream disconnect.
      // Return a terminal size error; native stream recovery may still replay it.
      const tooLarge = error instanceof RequestBodyTooLargeError
      if (tooLarge && error.upstreamRejected && compactionFailureKey) {
        // Native stream recovery can replay the original compact request even
        // after HTTP 400. Do not spend another fallback budget in the same turn.
        terminalCompactionFailures.set(compactionFailureKey, error)
        while (terminalCompactionFailures.size > MAX_COMPACTION_FAILURES) {
          terminalCompactionFailures.delete(terminalCompactionFailures.keys().next().value)
        }
      }
      const status = tooLarge || error instanceof SyntaxError ? 400 : 502
      trace.status = response.headersSent ? trace.status : status
      finish('request-failed', transportError(error, [apiKey]))
      sendError(response, status,
        tooLarge ? error.code : 'upstream_request_failed',
        tooLarge ? error.message : error instanceof SyntaxError ? 'Invalid Responses request JSON.' : 'Model request transport failed.')
    }
  })
  server.on('close', () => agent.destroy())
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` }
}

if (parentPort) {
  createRequestBodyProxyServer(workerData)
    .then(({ baseUrl }) => parentPort.postMessage({ baseUrl }))
    .catch(error => parentPort.postMessage({ error: 'Could not start model request transport.', diagnostic: compactTransportRecord({
      ts: new Date().toISOString(), event: 'startup-failed', phase: 'startup', targetOrigin: safeOrigin(workerData.baseUrl),
      networkPolicy: workerData.networkPolicy === 'direct' ? 'direct' : 'environment', ...transportError(error, [workerData.apiKey]),
    }) }))
}

module.exports = { createRequestBodyProxyServer }
