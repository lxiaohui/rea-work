const { EventEmitter } = require('events')

const DEFAULT_TIMEOUT_MS = 30000

function jsonCode(value) {
  return JSON.stringify(value === undefined ? null : value)
}

function buildSkyCode(method, args) {
  const serialized = jsonCode(args)
  const invocation = args === undefined
    ? `await globalThis.__evaiSky[${jsonCode(method)}]()`
    : `await globalThis.__evaiSky[${jsonCode(method)}](${serialized})`
  return [
    'globalThis.__evaiSky ??= (await import("@oai/sky")).sky;',
    `const __evaiResult = ${invocation};`,
    'nodeRepl.write(JSON.stringify(__evaiResult, (_key, value) => value instanceof Uint8Array ? { type: "bytes", base64: Buffer.from(value).toString("base64") } : value));',
  ].join('\n')
}

function restoreBinary(value) {
  if (Array.isArray(value)) return value.map(restoreBinary)
  if (!value || typeof value !== 'object') return value
  if (value.type === 'bytes' && typeof value.base64 === 'string') {
    return Uint8Array.from(Buffer.from(value.base64, 'base64'))
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, restoreBinary(entry)]))
}

class SkyClient extends EventEmitter {
  constructor(options = {}) {
    super()
    this.child = options.child
    this.timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS)
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ''
    this.closed = false
    this._onData = (chunk) => this._consume(chunk)
    this._onError = (error) => this._failAll(error)
    this._onClose = () => this._failAll(new Error('Computer Use runtime closed'))
    this.child?.stdout?.on('data', this._onData)
    this.child?.once?.('error', this._onError)
    this.child?.once?.('close', this._onClose)
  }

  _consume(chunk) {
    this.buffer += String(chunk)
    let newline
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (!Object.prototype.hasOwnProperty.call(message, 'id')) continue
      const pending = this.pending.get(message.id)
      if (!pending) continue
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new Error(message.error.message || 'Computer Use RPC error'))
      else pending.resolve(message.result)
    }
  }

  _failAll(error) {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.emit('close', error)
  }

  request(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new Error('Computer Use runtime is closed'))
    const id = this.nextId++
    const message = { jsonrpc: '2.0', id, method, params }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Computer Use request timed out: ${method}`))
      }, Math.max(1, Number(timeoutMs) || this.timeoutMs))
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(`${JSON.stringify(message)}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async initialize() {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'evai-computer-use', version: '1.0.0' },
    })
    this.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  }

  async execute(method, args, timeoutMs) {
    const response = await this.request('tools/call', {
      name: 'js',
      arguments: { code: buildSkyCode(method, args), title: `Computer Use: ${method}` },
    }, timeoutMs)
    if (response?.isError) throw new Error(response.content?.[0]?.text || `Computer Use failed: ${method}`)
    const text = response?.content?.find((item) => item.type === 'text')?.text
    if (typeof text !== 'string') return null
    try { return restoreBinary(JSON.parse(text)) } catch { return text }
  }

  async close() {
    if (this.closed) return
    this._failAll(new Error('Computer Use runtime stopped'))
    try { this.child.stdin.end() } catch {}
    try { this.child.kill() } catch {}
  }
}

module.exports = { SkyClient, buildSkyCode, DEFAULT_TIMEOUT_MS, restoreBinary }
