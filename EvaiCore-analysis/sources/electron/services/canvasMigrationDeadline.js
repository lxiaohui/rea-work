const { CanvasRepositoryError } = require('./canvasProjectRepository')
const { MAX_JSON_BYTES, JsonBudgetScanner, assertJsonValueBudget, budgetError } = require('./canvasJsonBudget')

const DEFAULT_MIGRATION_TIMEOUT_MS = 60_000

function createMigrationDeadline(shutdownSignal, timeoutMs = DEFAULT_MIGRATION_TIMEOUT_MS) {
  const controller = new AbortController()
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_MIGRATION_TIMEOUT_MS
  const signal = AbortSignal.any([shutdownSignal, controller.signal])
  let disposed = false
  const timer = setTimeout(() => controller.abort(new CanvasRepositoryError('TIMEOUT', '画布迁移等待进展超时，已停止本次迁移；原数据已保留')), duration)
  timer.unref()
  return {
    signal,
    // Only completed work or received bytes count; status polling never calls this.
    touch: () => { if (!disposed && !signal.aborted) timer.refresh() },
    dispose: () => { disposed = true; clearTimeout(timer) },
  }
}

async function readMigrationJson(response, onActivity) {
  onActivity?.()
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
    await response.body?.cancel?.().catch(() => {})
    throw budgetError('response bytes')
  }
  if (!response.body) {
    const value = await response.json()
    assertJsonValueBudget(value)
    return value
  }
  const scanner = new JsonBudgetScanner()
  const chunks = []
  const blockSize = 64 * 1024
  let block = Buffer.allocUnsafe(blockSize), used = 0
  for await (const chunk of response.body) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    scanner.add(bytes)
    for (let offset = 0; offset < bytes.length;) {
      const count = Math.min(blockSize - used, bytes.length - offset)
      block.set(bytes.subarray(offset, offset + count), used)
      used += count; offset += count
      if (used === blockSize) { chunks.push(block); block = Buffer.allocUnsafe(blockSize); used = 0 }
    }
    onActivity?.()
  }
  if (used) chunks.push(block.subarray(0, used))
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''))
}

module.exports = { createMigrationDeadline, readMigrationJson }
