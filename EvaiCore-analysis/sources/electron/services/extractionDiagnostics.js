const crypto = require('crypto')

// Keep the watchdog independent of filesystem calls: it must still report a
// stalled mkdir/read/write/statfs/reservation operation while that call awaits.
function createExtractionDiagnostics({ logger, prefix, context = {}, sample = () => ({}) }) {
  const startedAt = Date.now()
  const state = { stage: 'preparing', stageStartedAt: startedAt, lastProgressAt: startedAt }
  const identity = { ...context, extractionId: context.extractionId || crypto.randomUUID(), pid: process.pid }
  let finished = false
  let observedWrittenBytes = 0
  const snapshot = () => {
    const now = Date.now()
    const counters = sample()
    if (Number(counters.writtenBytes) > observedWrittenBytes) {
      observedWrittenBytes = Number(counters.writtenBytes)
      state.lastProgressAt = now
    }
    const lastProgressAt = Math.max(state.lastProgressAt, Number(counters.lastProgressAt) || 0)
    return {
      ...identity, ...state, ...counters,
      timestamp: new Date(now).toISOString(), elapsedMs: now - startedAt, lastProgressAt,
      stageElapsedMs: now - state.stageStartedAt, idleMs: now - lastProgressAt,
      rssBytes: process.memoryUsage().rss,
    }
  }
  const log = (level, event, extra = {}) => {
    // Diagnostic failures must never change the installation outcome.
    try { logger?.[level]?.(`${prefix}_${event}`, { ...snapshot(), ...extra }) } catch {}
  }
  const timer = logger ? setInterval(() => {
    const idleMs = snapshot().idleMs
    log(idleMs >= 60000 ? 'warn' : 'info', idleMs >= 60000 ? 'stalled' : 'progress')
  }, 15000) : null
  timer?.unref?.()
  log('info', 'start')
  return {
    context: identity,
    update(patch, progress = true) {
      if (patch.stage && patch.stage !== state.stage) state.stageStartedAt = Date.now()
      Object.assign(state, patch)
      if (progress) state.lastProgressAt = Date.now()
    },
    log,
    snapshot,
    finish(result, error) {
      if (finished) return
      finished = true
      if (timer) clearInterval(timer)
      log(result.ok ? 'info' : 'error', result.ok ? 'ok' : 'error', {
        ...result,
        ...(error ? { error: String(error.message || error), code: error.code, errno: error.errno,
          syscall: error.syscall, path: error.path, stack: error.stack, ...error.details } : {}),
      })
    },
  }
}

module.exports = { createExtractionDiagnostics }
