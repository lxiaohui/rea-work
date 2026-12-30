const fs = require('fs')
const path = require('path')
const { getDiagnosticsRoot } = require('./paths')

const MAX_BYTES = 5 * 1024 * 1024
const MAX_METHODS = 40
const instances = new Map()

function finiteNumber(value, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function safeMethodCounts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, MAX_METHODS)
      .map(([method, count]) => [String(method).slice(0, 120), Math.max(0, finiteNumber(count))])
  )
}

function eventContentChars(event) {
  const params = event?.params || {}
  const item = params.item || {}
  return [
    params.delta,
    params.message,
    params.output,
    params.text,
    item.text,
    item.aggregatedOutput,
  ].reduce((total, value) => total + (typeof value === 'string' ? value.length : 0), 0)
}

class CodexTrafficDiagnostics {
  constructor(userDataDir) {
    this.filePath = path.join(getDiagnosticsRoot(userDataDir), 'codex-event-traffic.jsonl')
    this.mainBuckets = new Map()
    this.flushTimers = new Map()
  }

  rotateIfNeeded(incomingBytes) {
    let currentBytes = 0
    try { currentBytes = fs.statSync(this.filePath).size } catch {}
    if (currentBytes + incomingBytes <= MAX_BYTES) return
    const rotated = `${this.filePath}.1`
    try { fs.rmSync(rotated, { force: true }) } catch {}
    try { fs.renameSync(this.filePath, rotated) } catch {}
  }

  append(record) {
    try {
      const line = `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'))
      fs.appendFileSync(this.filePath, line, 'utf8')
      return true
    } catch {
      return false
    }
  }

  recordMainEvent(event, { windowCount = 0, delivered = 0, source = 'main-ipc' } = {}) {
    const now = Date.now()
    const bucketSource = source === 'main-ipc-raw' ? source : 'main-ipc'
    if (!this.mainBuckets.has(bucketSource)) {
      this.mainBuckets.set(bucketSource, {
        startedAt: now,
        events: 0,
        contentChars: 0,
        deliveries: 0,
        windowCountMax: 0,
        methods: {},
      })
    }
    const bucket = this.mainBuckets.get(bucketSource)
    const method = String(event?.method || 'unknown').slice(0, 120)
    bucket.events += 1
    bucket.contentChars += eventContentChars(event)
    bucket.deliveries += Math.max(0, finiteNumber(delivered))
    bucket.windowCountMax = Math.max(
      bucket.windowCountMax,
      Math.max(0, finiteNumber(windowCount))
    )
    bucket.methods[method] = (bucket.methods[method] || 0) + 1
    if (!this.flushTimers.has(bucketSource)) {
      const timer = setTimeout(() => this.flushMainBucket(bucketSource), 1000)
      timer.unref?.()
      this.flushTimers.set(bucketSource, timer)
    }
  }

  recordMainRawEvent(event) {
    this.recordMainEvent(event, { source: 'main-ipc-raw' })
  }

  flushMainBucket(source = 'main-ipc') {
    const timer = this.flushTimers.get(source)
    if (timer) clearTimeout(timer)
    this.flushTimers.delete(source)
    const bucket = this.mainBuckets.get(source)
    this.mainBuckets.delete(source)
    if (!bucket) return false
    return this.append({
      source,
      durationMs: Math.max(0, Date.now() - bucket.startedAt),
      ...bucket,
    })
  }

  flushMainBuckets() {
    let flushed = false
    for (const source of [...this.mainBuckets.keys()]) {
      flushed = this.flushMainBucket(source) || flushed
    }
    return flushed
  }

  recordRendererReport(payload = {}, sender = {}) {
    return this.append({
      source: 'renderer',
      webContentsId: finiteNumber(sender.id, null),
      url: String(sender.url || '').slice(0, 300),
      durationMs: Math.max(0, finiteNumber(payload.durationMs)),
      received: Math.max(0, finiteNumber(payload.received)),
      ingestCalls: Math.max(0, finiteNumber(payload.ingestCalls)),
      ingestErrors: Math.max(0, finiteNumber(payload.ingestErrors)),
      ingestTotalMs: Math.max(0, finiteNumber(payload.ingestTotalMs)),
      ingestMaxMs: Math.max(0, finiteNumber(payload.ingestMaxMs)),
      eventLogSize: Math.max(0, finiteNumber(payload.eventLogSize)),
      threadEventCount: Math.max(0, finiteNumber(payload.threadEventCount)),
      heapUsedBytes: Math.max(0, finiteNumber(payload.heapUsedBytes)),
      heapTotalBytes: Math.max(0, finiteNumber(payload.heapTotalBytes)),
      pendingEvents: Math.max(0, finiteNumber(payload.pendingEvents)),
      methods: safeMethodCounts(payload.methods),
    })
  }

  recordLifecycle(kind, details = {}) {
    return this.append({
      source: 'electron-lifecycle',
      kind: String(kind || 'unknown').slice(0, 120),
      details: {
        reason: details.reason ? String(details.reason).slice(0, 300) : undefined,
        exitCode: Number.isFinite(Number(details.exitCode)) ? Number(details.exitCode) : undefined,
        webContentsId: Number.isFinite(Number(details.webContentsId)) ? Number(details.webContentsId) : undefined,
        processType: details.processType ? String(details.processType).slice(0, 120) : undefined,
        memory: details.memory && typeof details.memory === 'object' ? details.memory : undefined,
      },
    })
  }
}

function getCodexTrafficDiagnostics(userDataDir) {
  const key = path.resolve(String(userDataDir || '.'))
  if (!instances.has(key)) instances.set(key, new CodexTrafficDiagnostics(key))
  return instances.get(key)
}

module.exports = {
  CodexTrafficDiagnostics,
  eventContentChars,
  getCodexTrafficDiagnostics,
  safeMethodCounts,
}
