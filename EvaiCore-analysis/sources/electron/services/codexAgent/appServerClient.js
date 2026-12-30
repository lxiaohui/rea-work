const { EventEmitter } = require('events')
const { spawn } = require('child_process')
const path = require('path')
const { terminateProcessTree } = require('../processTree')
const { normalizeNotification, normalizeServerRequest } = require('./protocol')
const { supportsRequestBodyProxy, startRequestBodyProxy } = require('./requestBodyProxy')

const PIP_INDEX_URL = 'https://mirrors.aliyun.com/pypi/simple/'
const PIP_EXTRA_INDEX_URL = [
  'https://pypi.tuna.tsinghua.edu.cn/simple/',
  'https://mirrors.cloud.tencent.com/pypi/simple/',
].join(' ')

function prependPathEntries(currentPath, entries) {
  const delimiter = process.platform === 'win32' ? ';' : ':'
  const existing = String(currentPath || '')
    .split(delimiter)
    .filter(Boolean)
  const merged = []
  const seen = new Set()
  for (const entry of [...entries, ...existing]) {
    const normalized = String(entry || '').trim()
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized
    if (!normalized || seen.has(key)) continue
    seen.add(key)
    merged.push(normalized)
  }
  return merged.join(delimiter)
}

function buildAppServerArgs(providerBaseUrl = '') {
  const providerUrls = typeof providerBaseUrl === 'string'
    ? (providerBaseUrl ? { evai_custom: providerBaseUrl } : {})
    : providerBaseUrl || {}
  const overrides = Object.entries(providerUrls)
    .filter(([nativeId, baseUrl]) => /^[A-Za-z0-9_-]+$/.test(nativeId) && baseUrl)
    .flatMap(([nativeId, baseUrl]) => ['-c', `model_providers.${nativeId}.base_url=${JSON.stringify(baseUrl)}`])
  return [
    '-c',
    'features.code_mode_host=true',
    '-c',
    'features.default_mode_request_user_input=true',
    '-c',
    'allow_login_shell=false',
    ...overrides,
    'app-server',
    '--stdio',
    '--strict-config',
  ]
}

function buildInitializeParams() {
  return {
    clientInfo: { name: 'Evai Codex Agent', version: '1.0.0' },
    capabilities: {
      experimentalApi: true,
      requestAttestation: false,
      optOutNotificationMethods: ['fs/changed'],
    },
  }
}

function buildAppServerEnvironment({ runtime, codexHomeDir, apiKey, providerRegistry, extraEnv = {}, baseEnv = process.env, bypassLoopback = false }) {
  const environment = {
    ...baseEnv,
    ...extraEnv,
    ...providerRegistry?.env,
    CODEX_HOME: codexHomeDir,
    EVAI_CODEX_CUSTOM_API_KEY: apiKey ?? providerRegistry?.entries?.[0]?.provider.apiKey,
    PATH: prependPathEntries(extraEnv.PATH || baseEnv.PATH, runtime?.pathEntries || []),
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_EXTRA_INDEX_URL,
    PIP_INDEX_URL,
    PIP_REQUIRE_VIRTUALENV: '1',
    PYTHONNOUSERSITE: '1',
  }
  if (bypassLoopback) {
    const noProxy = [...new Set([
      ...String(environment.NO_PROXY || '').split(','),
      ...String(environment.no_proxy || '').split(','),
      '127.0.0.1', 'localhost', '::1',
    ].map((value) => value.trim()).filter(Boolean))].join(',')
    environment.NO_PROXY = noProxy
    environment.no_proxy = noProxy
  }
  return environment
}

class CodexAppServerRpcError extends Error {
  constructor({ method, code, message, data }) {
    super(message || 'Codex app-server request failed.')
    this.name = 'CodexAppServerRpcError'
    this.method = method
    this.code = code
    this.data = data
  }
}

class CodexAppServerClient extends EventEmitter {
  constructor({ runtime, codexHomeDir, apiKey, providerBaseUrl = '', providerRegistry = null, requestBodyProxyFactory = startRequestBodyProxy, extraEnv = {}, dynamicToolHandler = null, serverRequestHandler = null, serverRequestTimeoutMs = 0 }) {
    super()
    this.runtime = runtime
    this.codexHomeDir = codexHomeDir
    this.apiKey = apiKey
    this.providerBaseUrl = providerBaseUrl
    this.providerRegistry = providerRegistry
    this.requestBodyProxyFactory = requestBodyProxyFactory
    this.requestBodyProxy = null
    this.requestBodyProxies = new Map()
    this.imageHistoryNoticeTurns = new Set()
    this.requestProxyClosing = Promise.resolve()
    this.extraEnv = extraEnv
    this.dynamicToolHandler = dynamicToolHandler
    this.serverRequestHandler = serverRequestHandler
    const normalizedServerRequestTimeoutMs = Number(serverRequestTimeoutMs)
    this.serverRequestTimeoutMs = Number.isFinite(normalizedServerRequestTimeoutMs)
      ? Math.max(0, normalizedServerRequestTimeoutMs)
      : 0
    this.child = null
    this.stdoutChunks = []
    this.stdoutBytes = 0
    this.stderrBuffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.pendingServerRequests = new Map()
    this.respondingServerRequests = new WeakSet()
    this.pendingDynamicTools = new Map()
    this.pendingDynamicToolOwners = new Map()
    this.started = false
    this.stopping = false
    this.transportClosed = false
    this.transportError = null
    this.stderrBuffer = ''
    this.terminationPromise = null
  }

  async start() {
    if (this.started) return
    if (!this.runtime?.available || !this.runtime.cliPath) {
      throw new Error(this.runtime?.reason || 'Codex runtime is unavailable.')
    }
    if (!this.runtime.codeModeHostAvailable || !this.runtime.codeModeHostPath) {
      throw new Error('Codex code-mode host is unavailable.')
    }

    this.stopping = false
    this.transportClosed = false
    this.transportError = null
    try {
      const proxyUrls = {}
      if (this.providerRegistry) {
        for (const entry of this.providerRegistry.entries) {
          if (!supportsRequestBodyProxy(entry.provider)) continue
          const proxy = await this.requestBodyProxyFactory({
            baseUrl: entry.provider.baseUrl,
            apiKey: entry.provider.apiKey,
            networkPolicy: entry.provider.networkPolicy,
            standbyBaseUrl: entry.provider.standbyBaseUrl,
            officialRouteStateDir: path.resolve(this.codexHomeDir, '..', '..', 'official-routes'),
            contextFilesDir: path.resolve(this.codexHomeDir, '..', 'attachments'),
            onFailure: (error) => this.emit('provider-transport-error', { nativeId: entry.nativeId, error }),
            onImageHistoryReduced: (notice) => this.handleImageHistoryReduced(notice),
            onDiagnostic: record => this.emit('model-transport', { ...record, providerId: entry.nativeId }),
          })
          this.requestBodyProxies.set(entry.nativeId, proxy)
          proxyUrls[entry.nativeId] = proxy.baseUrl
          if (this.stopping) {
            await this.closeRequestBodyProxy()
            throw new Error('Codex startup cancelled.')
          }
        }
        const legacyEntry = this.providerRegistry.entries.find(entry => entry.provider.baseUrl === this.providerBaseUrl && entry.provider.apiKey === this.apiKey)
          || this.providerRegistry.entries[0]
        if (legacyEntry && proxyUrls[legacyEntry.nativeId]) proxyUrls.evai_custom = proxyUrls[legacyEntry.nativeId]
      } else if (supportsRequestBodyProxy({ baseUrl: this.providerBaseUrl })) {
        this.requestBodyProxy = await this.requestBodyProxyFactory({
          baseUrl: this.providerBaseUrl,
          apiKey: this.apiKey,
          contextFilesDir: path.resolve(this.codexHomeDir, '..', 'attachments'),
          onFailure: (error) => this.handleTransportError(error),
          onImageHistoryReduced: (notice) => this.handleImageHistoryReduced(notice),
          onDiagnostic: record => this.emit('model-transport', { ...record, providerId: 'evai_custom' }),
        })
        proxyUrls.evai_custom = this.requestBodyProxy.baseUrl
        if (this.stopping) {
          await this.closeRequestBodyProxy()
          throw new Error('Codex startup cancelled.')
        }
      }
      this.child = spawn(this.runtime.cliPath, buildAppServerArgs(proxyUrls), {
        env: buildAppServerEnvironment({
          runtime: this.runtime,
          codexHomeDir: this.codexHomeDir,
          apiKey: this.apiKey,
          providerRegistry: this.providerRegistry,
          extraEnv: this.extraEnv,
          bypassLoopback: Object.keys(proxyUrls).length > 0,
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      this.handleTransportError(error)
      throw error
    }

    this.child.stdout.on('data', (chunk) => this.handleStdout(chunk))
    this.child.stderr.on('data', (chunk) => {
      const text = chunk.toString()
      this.stderrBuffer = `${this.stderrBuffer}${text}`.slice(-8000)
      this.emit('stderr', text)
    })
    this.child.once('error', (error) => this.handleTransportError(error))
    this.child.stdin.once('error', (error) => this.handleTransportError(error))
    this.child.on('exit', (code, signal) => this.handleExit(code, signal))

    await this.request('initialize', buildInitializeParams())
    this.notify('initialized')
    if (this.transportClosed) {
      throw new Error('Codex app-server transport closed during initialization.')
    }
    this.started = true
  }

  notify(method, params) {
    this.write({ method, ...(params === undefined ? {} : { params }) })
  }

  handleImageHistoryReduced(notice) {
    if (this.stopping || this.transportClosed) return
    const key = notice.threadId && notice.turnId ? `${notice.threadId}:${notice.turnId}` : ''
    if (key && this.imageHistoryNoticeTurns.has(key)) return
    if (key) {
      this.imageHistoryNoticeTurns.add(key)
      if (this.imageHistoryNoticeTurns.size > 256) this.imageHistoryNoticeTurns.delete(this.imageHistoryNoticeTurns.values().next().value)
    }
    const count = notice.omittedUserImages + notice.omittedToolImages
    this.emit('notification', { method: 'warning', params: {
      ...notice, source: 'image_history',
      message: `图片较多，已暂时省略较早的 ${count} 张图片。最近参考图已保留，完整图片仍保存在本地会话中。`,
    } })
  }

  request(method, params, timeoutMs = 30000, { signal } = {}) {
    const id = this.nextId++
    const payload = params === undefined ? { method, id, params: undefined } : { method, id, params }

    return new Promise((resolve, reject) => {
      const abortError = () => Object.assign(new Error(String(signal?.reason?.message || signal?.reason || 'Codex app-server request cancelled.')), { name: 'AbortError' })
      if (signal?.aborted) {
        reject(abortError())
        return
      }
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (!this.pending.delete(id)) return
        pending.reject(abortError())
        try {
          this.notify('$/cancelRequest', { id })
        } catch {
          // Local cancellation still settles if the transport is already closing.
        }
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        pending.reject(new Error(`Codex app-server request timed out: ${method}`))
      }, timeoutMs)

      const pending = {
        method,
        resolve: value => { cleanup(); resolve(value) },
        reject: error => { cleanup(); reject(error) },
        timer,
      }
      this.pending.set(id, pending)
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        this.write(payload)
      } catch (error) {
        this.pending.delete(id)
        pending.reject(error)
      }
    })
  }

  write(payload, onWritten) {
    if (this.stopping) throw new Error('Codex app-server is stopping.')
    if (this.transportClosed || this.terminationPromise || !this.child || !this.child.stdin || this.child.killed) {
      throw new Error('Codex app-server is not running.')
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
      onWritten?.(error)
      if (error) this.handleTransportError(error)
    })
  }

  handleStdout(chunk) {
    // History replies can contain tens of MB of inline media. Scan only new
    // bytes and decode each complete line once; rebuilding/searching a growing
    // string per pipe chunk makes receiving those replies quadratic.
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let offset = 0
    while (offset < bytes.length) {
      const newlineIndex = bytes.indexOf(0x0a, offset)
      const end = newlineIndex < 0 ? bytes.length : newlineIndex
      const part = bytes.subarray(offset, end)
      this.stdoutChunks.push(part)
      this.stdoutBytes += part.length
      if (newlineIndex < 0) break
      const lineBytes = this.stdoutChunks.length === 1
        ? part
        : Buffer.concat(this.stdoutChunks, this.stdoutBytes)
      this.stdoutChunks = []
      this.stdoutBytes = 0
      // Decoding after framing also preserves UTF-8 split across pipe chunks.
      const line = lineBytes.toString('utf8').trim()
      if (line) this.handleLine(line)
      offset = newlineIndex + 1
    }
  }

  handleLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.emit('stderr', `Invalid app-server JSON: ${line}`)
      return
    }

    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pending.delete(message.id)
      if (message.error) {
        pending.reject(new CodexAppServerRpcError({
          method: pending.method,
          code: message.error?.code,
          message: message.error?.message || JSON.stringify(message.error),
          data: message.error?.data,
        }))
      } else {
        pending.resolve(message.result)
      }
      return
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message)
      return
    }

    if (message.method) {
      if (message.method === '$/cancelRequest') {
        const requestId = message.params?.id
        this.settleServerRequest(requestId, 'cancelled')
        this.pendingDynamicTools.get(requestId)?.abort()
        this.emit('request-cancelled', { id: requestId })
        return
      }
      if (message.method === 'serverRequest/resolved') {
        const pending = this.pendingServerRequests.get(message.params?.requestId)
        if (pending && (!message.params?.threadId || pending.params?.threadId === message.params.threadId)) {
          this.settleServerRequest(message.params.requestId, 'resolved')
        }
      }
      if (message.method === 'turn/completed') {
        this.clearServerRequestsForTurn(message.params?.threadId, message.params?.turn?.id || message.params?.turnId)
      }
      this.emit('notification', normalizeNotification(message))
    }
  }

  handleServerRequest(message) {
    const method = String(message.method || '')
    if (method === 'item/tool/call') {
      this.handleDynamicToolRequest(message)
      return
    }
    const request = normalizeServerRequest(message)
    if (this.pendingServerRequests.has(message.id)) return
    const timer = this.serverRequestTimeoutMs > 0
      ? setTimeout(() => {
        if (!this.pendingServerRequests.has(message.id)) return
        try {
          this.respondError(message.id, 'Server request timed out waiting for user input.', -32800)
        } finally {
          this.settleServerRequest(message.id, 'expired')
        }
        this.emit('server-request-timeout', request)
      }, this.serverRequestTimeoutMs)
      : null
    const pendingRequest = { ...request, timer }
    this.pendingServerRequests.set(message.id, pendingRequest)
    this.emit('server-request', request)
    if (typeof this.serverRequestHandler === 'function') {
      Promise.resolve()
        .then(() => {
          if (this.pendingServerRequests.get(message.id) !== pendingRequest) return undefined
          return this.serverRequestHandler(request)
        })
        .then((result) => {
          if (result === undefined || this.pendingServerRequests.get(message.id) !== pendingRequest) return
          return this.respondServerRequest(message.id, result)
        })
        .catch((error) => {
          if (this.pendingServerRequests.get(message.id) !== pendingRequest) return
          return this.respondServerRequestError(message.id, String(error?.message || error))
        })
        .catch((error) => this.handleTransportError(error))
    }
  }

  respondServerRequest(id, result) {
    return this.writeServerRequestResponse(id, { id, result })
  }

  respondServerRequestError(id, message) {
    return this.writeServerRequestResponse(id, { id, error: { code: -32000, message } })
  }

  async writeServerRequestResponse(id, payload) {
    const request = this.pendingServerRequests.get(id)
    if (!request) return false
    if (this.respondingServerRequests.has(request)) throw new Error('这个回答正在提交，请稍候。')
    this.respondingServerRequests.add(request)
    try {
      await new Promise((resolve, reject) => {
        this.write(payload, (error) => error ? reject(error) : resolve())
      })
      if (this.pendingServerRequests.get(id) !== request) return false
      this.pendingServerRequests.delete(id)
      if (request.timer) clearTimeout(request.timer)
      return true
    } finally {
      this.respondingServerRequests.delete(request)
    }
  }

  settleServerRequest(id, reason) {
    const request = this.pendingServerRequests.get(id)
    if (!request) return false
    this.pendingServerRequests.delete(id)
    if (request.timer) clearTimeout(request.timer)
    this.emit('server-request-settled', { request, reason })
    return true
  }

  clearServerRequestsForTurn(threadId, turnId) {
    if (!threadId || !turnId) return
    for (const request of this.pendingServerRequests.values()) {
      if (request.params?.threadId === threadId && request.params?.turnId === turnId) {
        this.settleServerRequest(request.id, 'expired')
      }
    }
  }

  handleDynamicToolRequest(message) {
    if (typeof this.dynamicToolHandler !== 'function') {
      this.respondError(message.id, 'Dynamic tool calls are not configured.')
      return
    }
    const controller = new AbortController()
    this.pendingDynamicTools.set(message.id, controller)
    this.pendingDynamicToolOwners.set(message.id, { threadId: message.params?.threadId, turnId: message.params?.turnId })
    let rejectCancellation
    const cancelled = new Promise((_, reject) => { rejectCancellation = reject })
    const onAbort = () => rejectCancellation(new Error('Dynamic tool call cancelled.'))
    controller.signal.addEventListener('abort', onAbort, { once: true })
    const execution = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted()
        return this.dynamicToolHandler({ ...(message.params || {}), signal: controller.signal })
      })
    // Release the protocol call even when the handler ignores cancellation.
    // The race consumes late results and rejections without replying twice.
    Promise.race([execution, cancelled])
      .then((result) => {
        controller.signal.throwIfAborted()
        this.respond(message.id, result)
      })
      .catch((error) => this.respondError(message.id, String(error?.message || error), controller.signal.aborted ? -32800 : -32000))
      .finally(() => {
        controller.signal.removeEventListener('abort', onAbort)
        if (this.pendingDynamicTools.get(message.id) !== controller) return
        this.pendingDynamicTools.delete(message.id)
        this.pendingDynamicToolOwners.delete(message.id)
      })
  }

  cancelAllDynamicTools() {
    for (const controller of this.pendingDynamicTools.values()) controller.abort()
    this.pendingDynamicTools.clear()
    this.pendingDynamicToolOwners.clear()
  }

  cancelDynamicToolsForTurn(threadId, turnId) {
    if (!threadId) return 0
    let cancelled = 0
    for (const [id, owner] of this.pendingDynamicToolOwners) {
      if (owner.threadId !== threadId || (turnId && owner.turnId !== turnId)) continue
      const controller = this.pendingDynamicTools.get(id)
      if (!controller || controller.signal.aborted) continue
      controller.abort()
      cancelled += 1
    }
    return cancelled
  }

  respond(id, result) {
    // Async tool/approval handlers may settle after shutdown has begun.
    if (this.stopping || this.transportClosed || this.terminationPromise) return
    this.write({ id, result })
  }

  respondError(id, message, code = -32000, data) {
    if (this.stopping || this.transportClosed || this.terminationPromise) return
    this.write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } })
  }

  handleExit(code, signal) {
    this.closeTransport({ code, signal, error: this.transportError })
  }

  handleTransportError(error) {
    if (this.transportClosed || this.terminationPromise) return
    const message = String(error?.message || error || 'Unknown transport error')
    this.transportError = message
    const child = this.child
    if (!child || child.killed || typeof child.kill !== 'function') {
      this.closeTransport({ code: null, signal: null, error: message })
      return
    }

    this.started = false
    if (Number(child.pid || 0) <= 0) {
      try {
        child.kill()
      } catch {
        // A spawn failure may leave no process to terminate.
      }
      this.closeTransport({ code: null, signal: null, error: message })
      return
    }

    const termination = terminateProcessTree(child)
    this.terminationPromise = termination
    termination
      .then(() => this.closeTransport({ code: null, signal: null, error: message }))
      .catch((terminationError) => {
        const detail = String(terminationError?.message || terminationError)
        this.emit('stderr', `Failed to stop Codex app-server after transport error: ${detail}`)
      })
      .finally(() => {
        if (this.terminationPromise === termination) this.terminationPromise = null
      })
  }

  closeTransport({ code = null, signal = null, error = null }) {
    if (this.transportClosed) return
    this.transportClosed = true
    this.cancelAllDynamicTools()
    this.started = false
    this.stdoutChunks = []
    this.stdoutBytes = 0
    this.child = null
    void this.closeRequestBodyProxy()
    const stderr = this.stderrBuffer.trim()
    const reason = error
      ? `Codex app-server transport failed: ${error}`
      : stderr
        ? `Codex app-server exited: ${code ?? signal}: ${stderr}`
        : `Codex app-server exited: ${code ?? signal}`
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    this.pending.clear()
    for (const id of this.pendingServerRequests.keys()) this.settleServerRequest(id, 'disconnected')
    this.emit('exit', { code, signal, error, expected: this.stopping })
  }

  async stop() {
    this.cancelAllDynamicTools()
    this.stopping = true
    this.started = false
    try {
      if (this.terminationPromise) {
        await this.terminationPromise.catch(() => null)
      }
      if (!this.child) return
      const child = this.child
      await terminateProcessTree(child)
      this.closeTransport({ code: null, signal: null, error: null })
    } finally {
      await this.closeRequestBodyProxy()
    }
  }

  closeRequestBodyProxy() {
    const proxies = new Set([this.requestBodyProxy, ...this.requestBodyProxies.values()].filter(Boolean))
    this.requestBodyProxy = null
    this.requestBodyProxies.clear()
    if (proxies.size > 0) {
      const closing = [...proxies].map(proxy => Promise.resolve().then(() => proxy.close()).catch(() => undefined))
      this.requestProxyClosing = Promise.all([this.requestProxyClosing, ...closing]).then(() => undefined)
    }
    return this.requestProxyClosing
  }
}

module.exports = {
  CodexAppServerClient,
  CodexAppServerRpcError,
  buildAppServerEnvironment,
  buildInitializeParams,
  buildAppServerArgs,
  prependPathEntries,
}
