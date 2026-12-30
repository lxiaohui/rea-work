const { JSON_BUDGET_LIMITS } = require('./canvasJsonBudget')
const DEFAULT_ADMISSION_LIMITS = Object.freeze({
  maxMessageBytes: 160 * 1024 * 1024,
  maxPendingBytes: 256 * 1024 * 1024,
  maxPendingCalls: 256,
  maxObjects: JSON_BUDGET_LIMITS.maxContainers,
  maxEntries: JSON_BUDGET_LIMITS.maxEntries,
  maxDepth: JSON_BUDGET_LIMITS.maxDepth,
})

function admissionLimits(overrides = {}) {
  const limits = { ...DEFAULT_ADMISSION_LIMITS, ...overrides }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`Invalid canvas admission limit: ${name}`)
  }
  return limits
}

// postMessage clones its payload before the repository can apply its own JSON
// limits. Count without stringifying, collecting entries, or copying buffers.
// This bounds message memory as well as object amplification in a small JSON.
function measureMessage(value, limits) {
  let bytes = 0, objects = 0, entries = 0
  const seen = new WeakSet()
  const exceed = () => {
    const error = new Error('画布操作数据超过安全内存预算，原数据已保留；请减少单次操作的数据量')
    error.code = 'TOO_LARGE'
    throw error
  }
  const add = size => { bytes += size; if (bytes > limits.maxMessageBytes) exceed() }
  const item = () => { if (++entries > limits.maxEntries) exceed() }
  const visit = (current, depth) => {
    if (depth > limits.maxDepth) exceed()
    if (typeof current === 'bigint') {
      const error = new Error('Canvas metadata must use JSON-compatible values')
      error.code = 'VALIDATION'
      throw error
    }
    if (typeof current === 'string') { add(16 + current.length * 2); return }
    if (!current || typeof current !== 'object') { add(8); return }
    if (seen.has(current)) return
    seen.add(current)
    if (++objects > limits.maxObjects) exceed()
    add(48)
    if (Array.isArray(current)) {
      entries += current.length
      if (entries > limits.maxEntries) exceed()
      add(current.length * 8)
      for (const key in current) {
        if (!Object.hasOwn(current, key)) continue
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= current.length) { item(); add(16 + key.length * 2) }
        visit(current[key], depth + 1)
      }
      return
    }
    if (ArrayBuffer.isView(current)) {
      // A tiny view can clone a much larger backing store. Count that store
      // once, rather than trusting the view's byteLength.
      visit(current.buffer, depth + 1)
      return
    }
    if (current instanceof ArrayBuffer || typeof SharedArrayBuffer !== 'undefined' && current instanceof SharedArrayBuffer) { add(current.byteLength); return }
    if (current instanceof Map) {
      for (const [key, child] of current) { item(); visit(key, depth + 1); visit(child, depth + 1) }
      return
    }
    if (current instanceof Set) {
      for (const child of current) { item(); visit(child, depth + 1) }
      return
    }
    if (current instanceof RegExp) { add(current.source.length * 2); return }
    if (current instanceof Error) {
      visit(current.message, depth + 1)
      visit(current.stack, depth + 1)
      visit(current.cause, depth + 1)
      if (current instanceof AggregateError) visit(current.errors, depth + 1)
    }
    for (const key in current) {
      if (!Object.hasOwn(current, key)) continue
      item()
      add(16 + key.length * 2)
      visit(current[key], depth + 1)
    }
  }
  visit(value, 0)
  return bytes
}

module.exports = { DEFAULT_ADMISSION_LIMITS, admissionLimits, measureMessage }
