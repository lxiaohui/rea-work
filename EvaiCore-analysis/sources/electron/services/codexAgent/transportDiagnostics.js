const fs = require('fs')
const path = require('path')
const { CodexLifecycleDiagnostics, redact } = require('./diagnostics')
const { getDiagnosticsRoot } = require('./paths')

const LOG_NAME = 'codex-model-transport.jsonl'
const TEXT_FIELDS = ['ts', 'event', 'requestId', 'providerId', 'workspaceId', 'threadId', 'turnId', 'phase', 'method', 'networkPolicy', 'proxyMode', 'errorCode', 'errorName', 'errorCategory']
const NUMBER_FIELDS = ['attempt', 'status', 'upstreamStatus', 'durationMs', 'responseHeadMs', 'declaredBytes', 'bufferedBytes', 'sentBytes', 'processGeneration']

function safeOrigin(value) {
  try {
    const url = new URL(value)
    return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}`.slice(0, 300)
  } catch { return '' }
}

function safeMessage(value, secrets = []) {
  let text = String(value || '')
  for (const secret of secrets) if (secret) text = text.split(String(secret)).join('[REDACTED]')
  text = text.replace(/Unsupported protocol for proxy URL:[\s\S]*/gi, 'Unsupported proxy URL protocol.')
  text = text.replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>]+/g, url => safeOrigin(url) || '[URL]')
  return redact(text).slice(0, 600)
}

function transportError(error, secrets = []) {
  const unsupportedProxy = /Unsupported protocol for proxy URL:/i.test(error?.message || '')
  const code = unsupportedProxy ? 'UNSUPPORTED_PROXY_PROTOCOL' : String(error?.code || error?.cause?.code || error?.name || 'UNKNOWN').slice(0, 80)
  const storage = /^(EACCES|EPERM|ENOSPC|ENOTDIR|ENOENT|EROFS|EDQUOT|context_storage_failed)$/.test(code)
  return {
    errorCode: code,
    errorName: String(error?.name || 'Error').slice(0, 80),
    errorCategory: unsupportedProxy ? 'proxy' : storage ? 'storage' : /TIME|ABORT/i.test(code) ? 'timeout-or-cancel' : /^(E(CONN|NET|HOST|PIPE|AI_)|ENOTFOUND|HPE_|CERT_|ERR_TLS|ERR_STREAM_PREMATURE_CLOSE|DEPTH_|UNABLE_)/.test(code) ? 'network' : 'request-processing',
    // JSON parser messages can contain fragments of the original conversation.
    errorMessage: error instanceof SyntaxError ? 'Invalid Responses request JSON.' : safeMessage(error?.message || code, secrets),
  }
}

/** Allowlisted metadata only. Never serialize raw errors, HTTP headers or bodies. */
function compactTransportRecord(record = {}) {
  const result = {}
  for (const key of TEXT_FIELDS) if (typeof record[key] === 'string') result[key] = safeMessage(record[key]).slice(0, 128)
  for (const key of NUMBER_FIELDS) if (record[key] != null && Number.isFinite(Number(record[key]))) result[key] = Math.max(0, Math.round(Number(record[key])))
  for (const key of ['targetOrigin', 'proxyOrigin']) if (record[key]) result[key] = safeOrigin(record[key])
  if (['/responses', '/responses/compact', '/models'].includes(record.endpoint)) result.endpoint = record.endpoint
  if (record.errorMessage) result.errorMessage = safeMessage(record.errorMessage)
  return result
}

class CodexTransportDiagnostics extends CodexLifecycleDiagnostics {
  constructor(options) {
    super(options)
    this.filePath = path.join(getDiagnosticsRoot(options.userDataDir), LOG_NAME)
  }

  append(record) {
    try {
      const line = JSON.stringify({ ts: new Date().toISOString(), ...compactTransportRecord(record) }) + '\n'
      this.rotateIfNeeded(Buffer.byteLength(line))
      fs.appendFileSync(this.filePath, line, 'utf8')
      return true
    } catch { return false }
  }
}

function recentTransportDiagnostics(userDataDir, limit = 100) {
  const records = []
  // Bound export work even if a user replaced a log with a much larger file.
  for (const suffix of ['.2', '.1', '']) {
    let descriptor
    try {
      descriptor = fs.openSync(path.join(getDiagnosticsRoot(userDataDir), LOG_NAME + suffix), 'r')
      const bytes = fs.fstatSync(descriptor).size
      const buffer = Buffer.alloc(Math.min(bytes, 256 * 1024))
      fs.readSync(descriptor, buffer, 0, buffer.length, bytes - buffer.length)
      const lines = buffer.toString('utf8').split('\n')
      if (bytes > buffer.length) lines.shift()
      for (const line of lines) {
        try { if (line) records.push(compactTransportRecord(JSON.parse(line))) } catch { /* Ignore partial or damaged log lines. */ }
      }
    } catch { /* Diagnostics may not exist or may be temporarily unavailable. */ }
    finally { if (descriptor !== undefined) fs.closeSync(descriptor) }
  }
  return records.slice(-limit)
}

module.exports = { CodexTransportDiagnostics, compactTransportRecord, recentTransportDiagnostics, safeOrigin, transportError }
