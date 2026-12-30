const fs = require('fs')
const v8 = require('v8')
const JSON_BUDGET_LIMITS = Object.freeze({ maxContainers: 100_000, maxEntries: 500_000, maxDepth: 128 })
const MAX_JSON_BYTES = Math.min(64 * 1024 * 1024, Math.floor(v8.getHeapStatistics().heap_size_limit / 8))
const MAX_BINARY_BYTES = 128 * 1024 * 1024
function budgetError(reason) {
  const error = new Error(`Canvas metadata exceeds the safe allocation budget (${reason}); original data is preserved`)
  error.code = 'DOCUMENT_TOO_LARGE'
  return error
}
// Inspect UTF-8 bytes without creating the document string or its object graph.
// This is an allocation guard, not a replacement for JSON.parse validation.
class JsonBudgetScanner {
  constructor(maxBytes = MAX_JSON_BYTES) { this.maxBytes = maxBytes; this.bytes = 0; this.containers = 0; this.entries = 0; this.depth = 0; this.string = false; this.escape = false; this.scalar = false }
  add(chunk) {
    this.bytes += chunk.length
    if (this.bytes > this.maxBytes) throw budgetError('bytes')
    for (const ch of chunk) {
      if (this.string) {
        if (this.escape) this.escape = false
        else if (ch === 92) this.escape = true
        else if (ch === 34) this.string = false
        continue
      }
      if (ch === 34) { this.string = true; this.scalar = false; this.entry() }
      else if (ch === 123 || ch === 91) {
        this.scalar = false; this.entry()
        if (++this.containers > JSON_BUDGET_LIMITS.maxContainers) throw budgetError('containers')
        if (++this.depth > JSON_BUDGET_LIMITS.maxDepth) throw budgetError('nesting is too deep')
      } else if (ch === 125 || ch === 93) { this.depth--; this.scalar = false }
      else if (ch === 44 || ch === 58 || ch === 32 || ch === 9 || ch === 10 || ch === 13) this.scalar = false
      else if (!this.scalar) { this.scalar = true; this.entry() }
    }
  }
  entry() { if (++this.entries > JSON_BUDGET_LIMITS.maxEntries) throw budgetError('entries') }
}
function assertJsonFileBudget(file, maxBytes = MAX_JSON_BYTES) {
  if (fs.statSync(file).size > maxBytes) throw budgetError('bytes')
  const fd = fs.openSync(file, 'r'); const buffer = Buffer.allocUnsafe(64 * 1024); const scanner = new JsonBudgetScanner(maxBytes)
  try { let count; while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) scanner.add(buffer.subarray(0, count)) } finally { fs.closeSync(fd) }
}
function readBudgetedJsonFile(file, maxBytes = MAX_JSON_BYTES) {
  assertJsonFileBudget(file, maxBytes)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
function assertJsonValueBudget(value, maxBytes = Infinity) {
  let containers = 0, entries = 0, bytes = 0
  function addBytes(count) { if ((bytes += count) > maxBytes) throw budgetError('bytes') }
  const seen = new Set()
  function stringBytes(text) {
    let length = 2
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) length += 2
      else if (code < 32) length += 6
      else if (code < 128) length++
      else if (code < 2048) length += 2
      else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { length += 4; i++ }
      else length += code >= 0xd800 && code <= 0xdfff ? 6 : 3
      if (length > maxBytes - bytes) throw budgetError('bytes')
    }
    return length
  }
  function invalidValue() { const error = new Error('Canvas metadata must contain plain JSON values without accessors or serialization hooks'); error.code = 'VALIDATION'; throw error }
  function visit(item, depth) {
    if (++entries > JSON_BUDGET_LIMITS.maxEntries) throw budgetError('entries')
    addBytes(typeof item === 'string' ? stringBytes(item) : typeof item === 'number' ? Math.max(4, String(item).length) : 8)
    if (typeof item === 'function' || typeof item === 'bigint' || typeof item === 'symbol') invalidValue()
    if (!item || typeof item !== 'object') return
    if (Object.hasOwn(item, 'toJSON')) invalidValue()
    const proto = Object.getPrototypeOf(item)
    const constructor = proto && Object.getOwnPropertyDescriptor(proto, 'constructor')
    const plainObjectPrototype = candidate => candidate === null || Object.getPrototypeOf(candidate) === null
    const jsonPrototype = Array.isArray(item)
      ? constructor?.value?.name === 'Array' && plainObjectPrototype(Object.getPrototypeOf(proto))
      : proto === null || plainObjectPrototype(proto) && constructor?.value?.name === 'Object'
    if (!jsonPrototype || proto && Object.hasOwn(proto, 'toJSON')) invalidValue()
    if (++containers > JSON_BUDGET_LIMITS.maxContainers) throw budgetError('containers')
    if (depth > JSON_BUDGET_LIMITS.maxDepth) throw budgetError('nesting is too deep')
    if (seen.has(item)) { const error = new Error('Circular project document'); error.code = 'VALIDATION'; throw error }
    seen.add(item)
    if (Array.isArray(item)) {
      if (item.length > JSON_BUDGET_LIMITS.maxEntries - entries) throw budgetError('entries')
      for (let i = 0; i < item.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(i))
        if (descriptor && !Object.hasOwn(descriptor, 'value')) invalidValue()
        addBytes(1); visit(descriptor?.value, depth + 1)
      }
    } else for (const key in item) if (Object.hasOwn(item, key)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key)
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalidValue()
      if (!Array.isArray(item)) { if (++entries > JSON_BUDGET_LIMITS.maxEntries) throw budgetError('entries'); addBytes(stringBytes(key) + 1) }
      addBytes(1)
      visit(descriptor.value, depth + 1)
    }
    seen.delete(item)
  }
  visit(value, 1)
}
module.exports = { JSON_BUDGET_LIMITS, MAX_JSON_BYTES, MAX_BINARY_BYTES, JsonBudgetScanner, budgetError, assertJsonFileBudget, assertJsonValueBudget, readBudgetedJsonFile }
