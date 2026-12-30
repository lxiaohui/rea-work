const fs = require('fs')
const path = require('path')
const { performance } = require('node:perf_hooks')
const { getDiagnosticsRoot } = require('./paths')

const SECRET_KEY_PATTERN = /(api[_-]?key|token|secret|authorization|bearer)/i
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_\-]{8,}/g,
  /Bearer\s+[A-Za-z0-9_\-.]+/gi,
  /[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g,
]
const DIAGNOSTIC_TEXT_LIMIT = 1000
const DEFAULT_LIFECYCLE_LOG_MAX_BYTES = 1024 * 1024
const DEFAULT_LIFECYCLE_LOG_MAX_FILES = 3
const LIFECYCLE_METHODS = new Set([
  'turn/started',
  'turn/completed',
  'thread/status/changed',
  'process/exit',
  'error',
  'warning',
  'codex-agent/recovery',
])

function redactValue(value, key = '') {
  if (SECRET_KEY_PATTERN.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map((item) => redactValue(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        redactValue(entryValue, entryKey),
      ])
    )
  }
  if (typeof value !== 'string') return value

  return SECRET_PATTERNS.reduce(
    (text, pattern) => text.replace(pattern, '[REDACTED]'),
    value
  )
}

function redact(value) {
  return typeof value === 'string'
    ? redactValue(value)
    : JSON.stringify(redactValue(value), null, 2)
}

function compactText(value) {
  if (value == null) return null
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (!text) return null
  return text.slice(0, DIAGNOSTIC_TEXT_LIMIT)
}

function compactEvent(event) {
  const method = String(event?.method || event?.type || 'event')
  const params = event?.params && typeof event.params === 'object' ? event.params : {}
  const error = params.error
  const errorMessage = error && typeof error === 'object'
    ? error.message
    : error || params.message
  const errorDetails = error && typeof error === 'object'
    ? error.additionalDetails ?? error.details
    : params.additionalDetails
  return {
    ts: event?.ts || new Date().toISOString(),
    sequence: Number.isFinite(Number(event?.sequence)) ? Number(event.sequence) : null,
    processGeneration: Number.isFinite(Number(event?.processGeneration))
      ? Number(event.processGeneration)
      : null,
    method,
    threadId: params.threadId || params.thread?.id || null,
    turnId: params.turnId || params.turn?.id || null,
    itemType: params.item?.type || null,
    status: params.turn?.status || params.thread?.status || params.item?.status || params.status?.type || null,
    retryAttempt: params.retryAttempt ?? null,
    retryLimit: params.retryLimit ?? null,
    willRetry: typeof params.willRetry === 'boolean' ? params.willRetry : null,
    errorKind: params.errorKind || null,
    httpStatusCode: params.httpStatusCode ?? null,
    errorMessage: compactText(errorMessage),
    errorDetails: compactText(errorDetails),
    incompleteReason: method === 'codex-agent/incomplete-turn' ? params.reason || null : null,
    incompleteCommentaryCount: method === 'codex-agent/incomplete-turn' ? params.commentaryCount ?? null : null,
    incompleteToolCallCount: method === 'codex-agent/incomplete-turn' ? params.toolCallCount ?? null : null,
    incompleteLastItemType: method === 'codex-agent/incomplete-turn' ? params.lastItemType || null : null,
    recoveryPhase: method === 'codex-agent/recovery' ? params.phase || null : null,
    recoveryAttempt: method === 'codex-agent/recovery' ? params.attempt ?? null : null,
    recoveryLimit: method === 'codex-agent/recovery' ? params.limit ?? null : null,
    nextRetryAt: params.nextRetryAt ?? null,
    processExitCode: method === 'process/exit' ? params.code ?? null : null,
    processSignal: method === 'process/exit' ? params.signal ?? null : null,
    processExpected: method === 'process/exit' && typeof params.expected === 'boolean'
      ? params.expected
      : null,
    processStale: method === 'process/exit' && typeof params.stale === 'boolean'
      ? params.stale
      : null,
    terminalSource: method === 'turn/completed' ? params.terminalSource || null : null,
    synthetic: method === 'turn/completed' && typeof params.synthetic === 'boolean'
      ? params.synthetic
      : null,
  }
}

function isLifecycleEvent(event) {
  const method = String(event?.method || '')
  return LIFECYCLE_METHODS.has(method) || method.startsWith('codex-agent/incomplete-turn')
}

class CodexLifecycleDiagnostics {
  constructor({
    userDataDir,
    maxBytes = DEFAULT_LIFECYCLE_LOG_MAX_BYTES,
    maxFiles = DEFAULT_LIFECYCLE_LOG_MAX_FILES,
  }) {
    this.filePath = path.join(getDiagnosticsRoot(userDataDir), 'codex-agent-lifecycle.jsonl')
    this.maxBytes = Math.max(1, Number(maxBytes) || DEFAULT_LIFECYCLE_LOG_MAX_BYTES)
    this.maxFiles = Math.max(1, Math.floor(Number(maxFiles) || DEFAULT_LIFECYCLE_LOG_MAX_FILES))
  }

  append(event) {
    if (!isLifecycleEvent(event)) return false
    try {
      const line = `${JSON.stringify(redactValue(compactEvent(event)))}\n`
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'))
      fs.appendFileSync(this.filePath, line, 'utf8')
      return true
    } catch {
      return false
    }
  }

  rotateIfNeeded(incomingBytes) {
    let currentBytes = 0
    try {
      currentBytes = fs.statSync(this.filePath).size
    } catch {}
    if (currentBytes === 0 || currentBytes + incomingBytes <= this.maxBytes) return

    if (this.maxFiles <= 1) {
      fs.rmSync(this.filePath, { force: true })
      return
    }
    fs.rmSync(`${this.filePath}.${this.maxFiles - 1}`, { force: true })
    for (let index = this.maxFiles - 2; index >= 1; index -= 1) {
      const source = `${this.filePath}.${index}`
      if (fs.existsSync(source)) fs.renameSync(source, `${this.filePath}.${index + 1}`)
    }
    fs.renameSync(this.filePath, `${this.filePath}.1`)
  }
}

class CodexOperationDiagnostics extends CodexLifecycleDiagnostics {
  constructor(options) {
    super(options)
    this.workspaceId = options.workspaceId
    this.filePath = path.join(getDiagnosticsRoot(options.userDataDir), 'codex-agent-operations.jsonl')
  }

  async measure(operation, action) {
    const startedAt = performance.now()
    let ok = false
    try {
      const result = await action()
      ok = true
      return result
    } finally {
      // Timings only: never serialize prompts, credentials, results or errors.
      try {
        const line = `${JSON.stringify({ ts: new Date().toISOString(), workspaceId: this.workspaceId, operation, ok, durationMs: Math.round(performance.now() - startedAt) })}\n`
        this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'))
        fs.appendFileSync(this.filePath, line, 'utf8')
      } catch { /* Diagnostics must not change submission behavior. */ }
    }
  }
}

function exportDiagnostics({ userDataDir, status, events = [], runtime = null, error = null }) {
  const diagnosticsRoot = getDiagnosticsRoot(userDataDir)
  const filePath = path.join(diagnosticsRoot, `codex-agent-${Date.now()}.json`)
  const payload = {
    exportedAt: new Date().toISOString(),
    status,
    runtime: runtime
      ? {
          available: Boolean(runtime.available),
          platform: runtime.platform,
          arch: runtime.arch,
          cliPath: runtime.cliPath || '',
          version: runtime.version || '',
          codeModeHostPath: runtime.codeModeHostPath || '',
          codeModeHostAvailable: Boolean(runtime.codeModeHostAvailable),
          orchestrationMode: runtime.orchestrationMode || '',
          reason: runtime.reason || '',
        }
      : null,
    error: error ? String(error?.message || error) : null,
    recentEvents: events.slice(-200).map(compactEvent),
    modelTransport: require('./transportDiagnostics').recentTransportDiagnostics(userDataDir),
  }
  fs.writeFileSync(filePath, redact(payload), 'utf8')
  return { ok: true, path: filePath }
}

module.exports = {
  CodexLifecycleDiagnostics,
  CodexOperationDiagnostics,
  compactEvent,
  exportDiagnostics,
  redact,
}
