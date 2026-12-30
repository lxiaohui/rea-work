const { EventEmitter } = require('events')
const { spawn } = require('child_process')

class WindowsHelperClient extends EventEmitter {
  constructor({ helperPath, spawnImpl = spawn, approvalHandler, timeoutMs = 15000, env = process.env } = {}) {
    super()
    if (!helperPath) throw new Error('Computer Use native helper path is required.')
    this.helperPath = helperPath
    this.spawnImpl = spawnImpl
    this.approvalHandler = approvalHandler
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 15000)
    this.env = env
    this.child = null
    this.nextId = 1
    this.buffer = ''
    this.pending = new Map()
    this.closed = false
  }

  start() {
    if (this.child) return
    this.child = this.spawnImpl(this.helperPath, ['--parent-pid', String(process.pid)], {
      env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    this.child.stdout.setEncoding?.('utf8')
    this.child.stdout.on('data', (chunk) => this.consume(String(chunk)))
    this.child.stderr?.on('data', (chunk) => this.emit('stderr', String(chunk)))
    this.child.once('error', (error) => this.close(error))
    this.child.once('close', () => this.close(new Error('Computer Use native helper closed.')))
  }

  consume(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch (error) { this.emit('error', error); continue }
      void this.handleMessage(message)
    }
  }

  async handleMessage(message) {
    if (message?.approvalRequest && message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      clearTimeout(pending.timer)
      try {
        const result = this.approvalHandler ? await this.approvalHandler(message.approvalRequest || message.params || {}) : { action: 'decline' }
        if (this.closed || this.pending.get(message.id) !== pending) return
        this.pending.delete(message.id)
        if (result?.action !== 'accept') {
          pending.reject(new Error('Computer Use approval was declined.'))
          return
        }
        const app = message.approvalRequest.app
        const meta = { ...pending.meta, 'x-oai-cua-approved-app': app }
        this.request(pending.method, pending.params, meta).then(pending.resolve, pending.reject)
      } catch (error) {
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        pending.reject(error)
      }
      return
    }
    const pending = this.pending.get(message?.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.ok === false || message.error) pending.reject(new Error(typeof message.error === 'string' ? message.error : String(message.error?.message || 'Computer Use helper request failed.')))
    else pending.resolve(message.result)
  }

  write(message) {
    if (!this.child?.stdin) throw new Error('Computer Use native helper is not running.')
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(method, params = {}, meta = {}, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new Error('Computer Use native helper is closed.'))
    this.start()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Computer Use helper request timed out: ${method}`))
      }, Math.max(1, Number(timeoutMs) || this.timeoutMs))
      this.pending.set(id, { resolve, reject, timer, method, params, meta })
      try { this.write({ id, method, params, ...(meta && Object.keys(meta).length ? { meta } : {}) }) } catch (error) {
        clearTimeout(timer); this.pending.delete(id); reject(error)
      }
    })
  }

  close(error = new Error('Computer Use native helper stopped.')) {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
    try { this.child?.stdin?.end() } catch {}
    try { this.child?.kill() } catch {}
    this.child = null
    this.emit('close', error)
  }
}

module.exports = { WindowsHelperClient }
