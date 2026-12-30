const { EventEmitter } = require('events')

const MAX_FRAME_BYTES = 8 * 1024 * 1024

function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  if (body.length > MAX_FRAME_BYTES) throw new Error('Computer Use native pipe frame is too large.')
  const frame = Buffer.allocUnsafe(4 + body.length)
  frame.writeUInt32LE(body.length, 0)
  body.copy(frame, 4)
  return frame
}

function decodeFrames(buffer, onMessage) {
  let rest = Buffer.from(buffer || '')
  while (rest.length >= 4) {
    const length = rest.readUInt32LE(0)
    if (length > MAX_FRAME_BYTES) throw new Error('Computer Use native pipe frame exceeds limit.')
    if (rest.length < length + 4) break
    const payload = rest.subarray(4, length + 4).toString('utf8')
    onMessage(JSON.parse(payload))
    rest = rest.subarray(length + 4)
  }
  return rest
}

class NativePipeHost extends EventEmitter {
  constructor({ stream, timeoutMs = 30000 } = {}) {
    super()
    if (!stream) throw new Error('Native pipe stream is required.')
    this.stream = stream
    this.timeoutMs = Math.max(250, Number(timeoutMs) || 30000)
    this.nextId = 1
    this.buffer = Buffer.alloc(0)
    this.pending = new Map()
    this.closed = false
    this.onData = (chunk) => this.consume(chunk)
    this.onClose = () => this.close(new Error('Computer Use native pipe closed.'))
    stream.on?.('data', this.onData)
    stream.once?.('close', this.onClose)
    stream.once?.('error', this.onClose)
  }

  consume(chunk) {
    if (this.closed) return
    try {
      this.buffer = decodeFrames(Buffer.concat([this.buffer, Buffer.from(chunk)]), (message) => this.resolve(message))
    } catch (error) { this.close(error) }
  }

  resolve(message) {
    const pending = this.pending.get(message?.id)
    if (!pending) { this.emit('message', message); return }
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.error) pending.reject(new Error(message.error.message || 'Computer Use native pipe error'))
    else pending.resolve(message.result)
  }

  request(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new Error('Computer Use native pipe is closed.'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Computer Use native pipe request timed out: ${method}`)) }, Math.max(1, Number(timeoutMs) || this.timeoutMs))
      this.pending.set(id, { resolve, reject, timer })
      try { this.stream.write(encodeFrame({ jsonrpc: '2.0', id, method, params })) } catch (error) {
        clearTimeout(timer); this.pending.delete(id); reject(error)
      }
    })
  }

  cancel(id) {
    const pending = this.pending.get(id)
    if (!pending) return false
    this.pending.delete(id); clearTimeout(pending.timer)
    pending.reject(new Error('Computer Use native pipe request cancelled.'))
    try { this.stream.write(encodeFrame({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })) } catch {}
    return true
  }

  close(error = new Error('Computer Use native pipe stopped.')) {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
    this.emit('close', error)
  }
}

module.exports = { MAX_FRAME_BYTES, NativePipeHost, decodeFrames, encodeFrame }
