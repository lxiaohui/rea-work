const { CODEX_RETRY_LIMIT } = require('./configWriter')

const CODEX_PROCESS_RECOVERY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000]

function codexErrorMetadata(error = {}) {
  const info = error?.codexErrorInfo
  const message = String(error?.message || error || '')
  const structuredStatus = info && typeof info === 'object'
    ? Number(info[Object.keys(info)[0]]?.httpStatusCode)
    : 0
  const messageStatus = Number(message.match(/\b(?:status(?:[_\s]+code)?|http)\s*[:=]?\s*(\d{3})\b/i)?.[1]) || 0
  const has413 = structuredStatus === 413 || /\b(?:status(?:[_\s]+code)?|http)\s*[:=]?\s*413\b/i.test(message)
  if (has413 || /request_too_large|payload too large|request entity too large/i.test(message)) {
    return { errorKind: 'requestTooLarge', httpStatusCode: has413 ? 413 : structuredStatus || messageStatus || null }
  }
  if (/context_window_exceeded|context_length_exceeded|maximum context length|exceeds? (?:the |your |model.s )?context (?:window|length)/i.test(message)) {
    return { errorKind: 'contextWindowExceeded', httpStatusCode: structuredStatus || messageStatus || null }
  }
  if (typeof info === 'string') {
    return { errorKind: info, httpStatusCode: null }
  }
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    const normalizedMessage = message.toLowerCase()
    if (normalizedMessage.includes('stream disconnected') || normalizedMessage.includes('stream closed before response.completed')) {
      return { errorKind: 'responseStreamDisconnected', httpStatusCode: null }
    }
    return { errorKind: 'other', httpStatusCode: null }
  }

  const errorKind = Object.keys(info)[0] || 'other'
  const status = Number(info?.[errorKind]?.httpStatusCode)
  return {
    errorKind,
    httpStatusCode: Number.isFinite(status) && status > 0 ? status : null,
  }
}

function enrichCodexErrorNotification(params = {}, retryAttempt = 0) {
  const metadata = codexErrorMetadata(params.error)
  return {
    ...params,
    ...(retryAttempt > 0 ? { retryAttempt } : {}),
    retryLimit: CODEX_RETRY_LIMIT,
    ...metadata,
  }
}

module.exports = {
  CODEX_PROCESS_RECOVERY_DELAYS_MS,
  codexErrorMetadata,
  enrichCodexErrorNotification,
}
