const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { StringDecoder } = require('string_decoder')
const v8 = require('v8')
const { assertJsonValueBudget, assertJsonFileBudget } = require('./canvasJsonBudget')

// An active document is metadata, not a container for submission bodies. Refuse
// unexpectedly large ordinary documents before allocating their JS strings.
const MAX_DOCUMENT_BYTES = Math.min(64 * 1024 * 1024, Math.floor(v8.getHeapStatistics().heap_size_limit / 8))
const MAX_REQUEST_READ_BYTES = Math.min(256 * 1024 * 1024, Math.floor(v8.getHeapStatistics().heap_size_limit / 8))
const MAX_REQUEST_WRITE_BYTES = Math.min(256 * 1024 * 1024, Math.floor(v8.getHeapStatistics().heap_size_limit / 4))
const MAX_DIAGNOSTIC_CHARS = 8192
const DIAGNOSTIC_FIELDS = new Set(['error', 'errorMessage', 'errorDetails', 'raw_error', 'raw_message', 'exception_message', 'stack', 'trace', 'stderr', 'stdout'])
// Plugin graphs and user input schemas may legitimately name parameters
// "error" or "serializedRequest". Their values are user content.
const USER_CONTENT_FIELDS = new Set(['workflow', 'inputs', 'input', 'parameters', 'params', 'prompt', 'prompts', 'graph', 'schema'])
const REQUEST_KEY = /^media-request:[a-f0-9]{64}$/
const ENVELOPE_KEY = /^canvas-envelope:[a-f0-9]{64}$/

function storageError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function diagnosticPreview(value, key) {
  const marker = `… [full diagnostic: ${key}]`
  let preview = value.slice(0, MAX_DIAGNOSTIC_CHARS - marker.length)
  if (preview.charCodeAt(preview.length - 1) >= 0xd800 && preview.charCodeAt(preview.length - 1) <= 0xdbff) preview = preview.slice(0, -1)
  return preview + marker
}

function syncFile(file) {
  const fd = fs.openSync(file, 'r+')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

function syncDirectory(dir) {
  // Windows does not allow opening directories for fsync. The files themselves
  // are flushed before rename; POSIX also flushes the parent directory.
  let fd
  try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd) } catch (error) {
    if (!['EPERM', 'EACCES', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes(error.code)) throw error
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}

class CanvasMediaRequestStore {
  constructor(root, { maxDocumentBytes = MAX_DOCUMENT_BYTES } = {}) {
    if (!Number.isSafeInteger(maxDocumentBytes) || maxDocumentBytes < 1024) throw storageError('VALIDATION', 'Invalid canvas metadata byte limit')
    this.root = path.join(root, 'media-requests')
    this.envelopesRoot = path.join(root, 'recovery-envelopes')
    this.maxDocumentBytes = maxDocumentBytes
    this.checked = new Map()
  }

  file(key) {
    if (typeof key !== 'string' || !REQUEST_KEY.test(key)) throw storageError('VALIDATION', 'Invalid media request storage key')
    return path.join(this.root, `${key.slice('media-request:'.length)}.json`)
  }

  envelopeFile(key) {
    if (typeof key !== 'string' || !ENVELOPE_KEY.test(key)) throw storageError('VALIDATION', 'Invalid canvas envelope storage key')
    return path.join(this.envelopesRoot, `${key.slice('canvas-envelope:'.length)}.json`)
  }

  begin(kind = 'request') {
    const root = kind === 'envelope' ? this.envelopesRoot : this.root
    fs.mkdirSync(root, { recursive: true })
    const file = path.join(root, `.staging-${process.pid}-${crypto.randomUUID()}`)
    const fd = fs.openSync(file, 'wx')
    return { file, fd, kind, size: 0, digest: crypto.createHash('sha256') }
  }

  append(target, text) {
    const bytes = Buffer.from(text, 'utf8')
    target.size += bytes.length
    if (target.kind === 'envelope' && target.size > this.maxDocumentBytes) throw storageError('DOCUMENT_TOO_LARGE', `Canvas metadata exceeds ${this.maxDocumentBytes} bytes; original data is preserved`)
    fs.writeSync(target.fd, bytes)
    target.digest.update(bytes)
  }

  finish(target) {
    fs.fsyncSync(target.fd)
    fs.closeSync(target.fd)
    target.fd = undefined
    const key = `${target.kind === 'envelope' ? 'canvas-envelope' : 'media-request'}:${target.digest.digest('hex')}`
    const destination = target.kind === 'envelope' ? this.envelopeFile(key) : this.file(key)
    if (fs.existsSync(destination)) fs.unlinkSync(target.file)
    else { fs.renameSync(target.file, destination); syncDirectory(path.dirname(destination)) }
    return key
  }

  discard(target) {
    if (!target) return
    if (target.fd !== undefined) { fs.closeSync(target.fd); target.fd = undefined }
    try { fs.unlinkSync(target.file) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }

  write(taskId, body) {
    if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 256) throw storageError('VALIDATION', 'Media request taskId is required')
    if (typeof body !== 'string') throw storageError('VALIDATION', 'Media serializedRequest must be a string')
    const size = Buffer.byteLength(body, 'utf8')
    if (size > MAX_REQUEST_WRITE_BYTES) {
      const error = storageError('TOO_LARGE', 'Media request exceeds the safe memory budget; existing data is preserved')
      error.details = { taskId, size, maxBytes: MAX_REQUEST_WRITE_BYTES }
      throw error
    }
    const target = this.begin()
    try {
      this.append(target, '"')
      for (let offset = 0; offset < body.length;) {
        let end = Math.min(body.length, offset + 64 * 1024)
        if (end < body.length && body.charCodeAt(end - 1) >= 0xd800 && body.charCodeAt(end - 1) <= 0xdbff) end--
        this.append(target, JSON.stringify(body.slice(offset, end)).slice(1, -1))
        offset = end
      }
      this.append(target, '"')
      return { requestStorageKey: this.finish(target) }
    } catch (error) { this.discard(target); throw error }
  }

  read(key) {
    const file = this.file(key)
    let raw
    try {
      const size = fs.statSync(file).size
      if (size > MAX_REQUEST_READ_BYTES) {
        const error = storageError('TOO_LARGE', 'Saved media request exceeds the safe memory budget; original data is preserved')
        error.details = { requestStorageKey: key, size, maxBytes: MAX_REQUEST_READ_BYTES }
        throw error
      }
      raw = fs.readFileSync(file, 'utf8')
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    const expected = key.slice('media-request:'.length)
    if (crypto.createHash('sha256').update(raw).digest('hex') !== expected) throw storageError('VERIFY', 'Media request checksum mismatch')
    const body = JSON.parse(raw)
    if (typeof body !== 'string') throw storageError('VERIFY', 'Invalid persisted media request')
    return body
  }

  delete(key) {
    fs.rmSync(this.file(key), { force: true })
    return { requestStorageKey: key }
  }

  serialize(value) {
    assertJsonValueBudget(value)
    let bytes = 0
    const add = count => {
      bytes += count
      if (bytes > this.maxDocumentBytes) throw storageError('DOCUMENT_TOO_LARGE', `Canvas metadata exceeds ${this.maxDocumentBytes} bytes; original data is preserved`)
    }
    const measureString = text => {
      // Every UTF-16 code unit needs at least one byte in JSON. Check this
      // without allocating escaped strings, then count escaping exactly.
      if (text.length > this.maxDocumentBytes - bytes) add(text.length)
      add(2)
      for (const character of text) {
        const point = character.codePointAt(0)
        add(point === 34 || point === 92 || [8, 9, 10, 12, 13].includes(point) ? 2
          : point < 32 || (point >= 0xd800 && point <= 0xdfff) ? 6
            : point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4)
      }
    }
    const measure = (item, depth = 0) => {
      if (depth > 256) throw storageError('VALIDATION', 'Canvas metadata nesting is too deep')
      if (typeof item === 'string') measureString(item)
      else if (item && typeof item === 'object') {
        add(2)
        if (Array.isArray(item)) for (const child of item) { add(1); measure(child, depth + 1) }
        else for (const [key, child] of Object.entries(item)) { measureString(key); add(2); measure(child, depth + 1) }
      } else add(item === null ? 4 : typeof item === 'number' ? String(item).length : 5)
    }
    measure(value)
    const serialized = JSON.stringify(value)
    if (Buffer.byteLength(serialized, 'utf8') > this.maxDocumentBytes) throw storageError('DOCUMENT_TOO_LARGE', `Canvas metadata exceeds ${this.maxDocumentBytes} bytes; original data is preserved`)
    return serialized
  }

  writeEnvelope(envelope) {
    const serialized = this.serialize(envelope)
    const target = this.begin('envelope')
    try { this.append(target, serialized); return this.finish(target) } catch (error) { this.discard(target); throw error }
  }

  readEnvelope(key) {
    const file = this.envelopeFile(key)
    assertJsonFileBudget(file, this.maxDocumentBytes)
    const raw = fs.readFileSync(file, 'utf8')
    if (crypto.createHash('sha256').update(raw).digest('hex') !== key.slice('canvas-envelope:'.length)) throw storageError('VERIFY', 'Canvas envelope checksum mismatch')
    return JSON.parse(raw)
  }

  pruneEnvelopes(retained) {
    if (!fs.existsSync(this.envelopesRoot)) return
    for (const name of fs.readdirSync(this.envelopesRoot)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name) || retained.has(`canvas-envelope:${name.slice(0, -5)}`)) continue
      fs.rmSync(path.join(this.envelopesRoot, name), { force: true })
    }
  }

  prepare(value, key = '', seen = new Set(), diagnosticContext = false, scope = { document: true }) {
    if (scope.document) assertJsonValueBudget(value)
    if (!scope.preserve && typeof value === 'string' && (DIAGNOSTIC_FIELDS.has(key) || (key === 'message' && diagnosticContext)) && value.length > MAX_DIAGNOSTIC_CHARS) {
      const { requestStorageKey } = this.write('diagnostic', value)
      return diagnosticPreview(value, requestStorageKey)
    }
    if (!value || typeof value !== 'object') return value
    if (seen.has(value)) throw storageError('VALIDATION', 'Circular project document')
    seen.add(value)
    let result
    if (Array.isArray(value)) result = value.map(item => this.prepare(item, '', seen, diagnosticContext, { ...(scope.nodesArray ? { node: true } : {}), preserve: scope.preserve }))
    else {
      result = {}
      for (const [field, item] of Object.entries(value)) {
        if (scope.mediaTask && !scope.preserve && field === 'serializedRequest' && typeof item === 'string') {
          result.requestStorageKey = this.write(value.taskId || 'legacy-task', item).requestStorageKey
        } else if (!scope.mediaTask || scope.preserve || field !== 'requestStorageKey' || typeof value.serializedRequest !== 'string') {
          const childScope = scope.document && field === 'nodes' ? { nodesArray: true }
            : scope.node && (field === 'metadata' || field === 'data') ? { nodeMetadata: true }
              : scope.nodeMetadata && field === 'mediaTasks' ? { mediaTasks: true }
                : scope.mediaTasks ? { mediaTask: true } : {}
          childScope.preserve = scope.preserve || USER_CONTENT_FIELDS.has(field)
          Object.defineProperty(result, field, { enumerable: true, configurable: true, writable: true,
            value: this.prepare(item, field, seen, diagnosticContext || key === 'error' || key === 'diagnostics', childScope) })
        }
      }
    }
    seen.delete(value)
    return result
  }

  // Scan JSON string tokens with bounded buffers. A legacy request can be much
  // larger than the worker heap: its quoted bytes flow straight to a sidecar.
  // Never parse a request just to move it out of a project or journal.
  migrate(file, { journal = false } = {}) {
    let original
    try { original = fs.statSync(file) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    const signature = `${original.size}:${original.mtimeMs}:${original.ctimeMs}`
    if (this.checked.get(file) === signature) return
    const temporary = `${file}.migration-${crypto.randomUUID()}`
    const input = fs.openSync(file, 'r')
    const output = fs.openSync(temporary, 'wx')
    let inputClosed = false, outputClosed = false
    const decoder = new StringDecoder('utf8')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let outputText = '', outputBytes = 0, changed = false, token = null, scalar = false, capture = null
    const stack = []
    const write = text => {
      if (capture) {
        capture.pending += text
        if (capture.pending.length >= 64 * 1024) { this.append(capture.target, capture.pending); capture.pending = '' }
        return
      }
      outputText += text
      if (outputText.length >= 64 * 1024) flush()
    }
    const flush = () => {
      if (!outputText) return
      const bytes = Buffer.from(outputText, 'utf8')
      outputBytes += bytes.length
      if (outputBytes > this.maxDocumentBytes) throw storageError('DOCUMENT_TOO_LARGE', `Canvas metadata exceeds ${this.maxDocumentBytes} bytes after media extraction; original data is preserved`)
      fs.writeSync(output, bytes)
      outputText = ''
    }
    const complete = () => { const parent = stack[stack.length - 1]; if (parent) { parent.state = 'comma'; parent.key = '' } }
    const appendToken = ch => {
      if (token.target) {
        if (token.preview.length < MAX_DIAGNOSTIC_CHARS * 6 + 16) token.preview += ch
        token.length += ch.length
      } else if (token.isKey) {
        token.raw += ch
        if (token.raw.length > 512) { write(token.raw); token.raw = ''; token.longKey = true }
      } else write(ch)
    }
    const flushDecoded = () => {
      if (!token.decoded) return
      this.append(token.target, JSON.stringify(token.decoded).slice(1, -1))
      token.decoded = ''
    }
    const decodeCharacter = character => {
      if (token.highSurrogate) {
        token.decoded += token.highSurrogate
        token.highSurrogate = ''
        // Keep a decoded surrogate pair in the same canonical encoding chunk.
        if (character.length === 1 && character.charCodeAt(0) >= 0xdc00 && character.charCodeAt(0) <= 0xdfff) {
          token.decoded += character
          if (token.decoded.length >= 64 * 1024) flushDecoded()
          return
        }
      }
      if (character.length === 1 && character.charCodeAt(0) >= 0xd800 && character.charCodeAt(0) <= 0xdbff) token.highSurrogate = character
      else token.decoded += character
      if (token.decoded.length >= 64 * 1024) flushDecoded()
    }
    const consume = text => {
      for (const ch of text) {
        if (token) {
          appendToken(ch)
          if (token.unicodeDigits) {
            if (!/^[a-fA-F0-9]$/.test(ch)) throw new SyntaxError('Invalid Unicode escape in canvas JSON')
            token.unicodeRaw += ch
            token.unicodeDigits--
            if (!token.unicodeDigits && token.target) decodeCharacter(String.fromCharCode(parseInt(token.unicodeRaw, 16)))
            continue
          }
          if (token.escaped) {
            if (ch === 'u') { token.unicodeDigits = 4; token.unicodeRaw = '' }
            else if (!'"\\/bfnrt'.includes(ch)) throw new SyntaxError('Invalid string escape in canvas JSON')
            else if (token.target) decodeCharacter(({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' })[ch] || ch)
            token.escaped = false
            continue
          }
          if (ch === '\\') { token.escaped = true; continue }
          if (ch.charCodeAt(0) < 32) throw new SyntaxError('Invalid control character in canvas JSON')
          if (ch !== '"') { if (token.target) decodeCharacter(ch); continue }
          if (token.isKey) {
            const parent = stack[stack.length - 1]
            let key = ''
            if (!token.longKey) key = JSON.parse(token.raw)
            parent.key = key
            parent.state = 'colon'
            const envelopeKey = journal && stack.length === 3 && (key === 'previousEnvelope' || key === 'nextEnvelope')
            if (key === 'serializedRequest' && parent.mediaTask && !parent.preserve) {
              // Decide the replacement key only after seeing a string value.
              // Whitespace before the value is discarded rather than buffered.
              parent.deferredRequestKey = token.raw
              parent.deferredRequestColon = false
            } else write(envelopeKey ? JSON.stringify(`${key}StorageKey`) : key === 'requestStorageKey' && parent.externalized ? '"legacyRequestStorageKey"' : token.raw)
          } else if (token.target) {
            if (token.highSurrogate) { token.decoded += token.highSurrogate; token.highSurrogate = '' }
            flushDecoded()
            this.append(token.target, '"')
            const boundedDiagnostic = !token.request && token.length === token.preview.length && JSON.parse(token.preview).length <= MAX_DIAGNOSTIC_CHARS
            if (!boundedDiagnostic) {
              const key = this.finish(token.target)
              token.target = null
              if (token.request) { write(JSON.stringify(key)); stack[stack.length - 1].externalized = true }
              else {
                // Preview decoding uses only complete escaped code units. The
                // full raw token remains recoverable in the checked sidecar.
                const rawPreview = token.preview.slice(1, MAX_DIAGNOSTIC_CHARS + 1)
                let preview = '[Diagnostic preview unavailable]'
                for (let trim = 0; trim <= 6; trim++) {
                  try { preview = JSON.parse(`"${rawPreview.slice(0, rawPreview.length - trim)}"`); break } catch {}
                }
                write(JSON.stringify(diagnosticPreview(preview, key)))
              }
              changed = true
            } else {
              write(token.preview)
              this.discard(token.target)
              token.target = null
            }
            complete()
          } else complete()
          token = null
          continue
        }
        const pendingParent = stack[stack.length - 1]
        if (pendingParent?.deferredRequestKey) {
          if (/\s/.test(ch)) continue
          if (!pendingParent.deferredRequestColon) {
            if (ch !== ':') throw new SyntaxError('Missing colon after canvas request field')
            pendingParent.deferredRequestColon = true
            pendingParent.state = 'value'
            continue
          }
          write(ch === '"' ? '"requestStorageKey":' : `${pendingParent.deferredRequestKey}:`)
          delete pendingParent.deferredRequestKey
          delete pendingParent.deferredRequestColon
        }
        if (scalar && /[\s,}\]]/.test(ch)) { scalar = false; complete() }
        if (ch === '"') {
          const parent = stack[stack.length - 1]
          const isKey = parent?.kind === 'object' && parent.state === 'key'
          const request = !isKey && parent?.mediaTask && !parent?.preserve && parent?.key === 'serializedRequest'
          const diagnostic = !isKey && !parent?.preserve && (DIAGNOSTIC_FIELDS.has(parent?.key) || (parent?.key === 'message' && parent?.diagnosticContext))
          token = { isKey, raw: '', escaped: false, longKey: false, request, target: request || diagnostic ? this.begin() : null, decoded: '', highSurrogate: '', preview: '', length: 0 }
          if (token.target) this.append(token.target, '"')
          appendToken(ch)
        } else {
          const parent = stack[stack.length - 1]
          if (journal && !capture && ch === '{' && stack.length === 3 && (parent?.key === 'previousEnvelope' || parent?.key === 'nextEnvelope')) {
            capture = { target: this.begin('envelope'), pending: '', depth: stack.length + 1 }
            changed = true
          }
          write(ch)
          if (ch === '{' || ch === '[') {
            if (stack.length >= 256) throw storageError('VALIDATION', 'Canvas metadata nesting is too deep')
            stack.push({ kind: ch === '{' ? 'object' : 'array', state: ch === '{' ? 'key' : 'value', key: '', diagnosticContext: parent?.diagnosticContext || parent?.key === 'error' || parent?.key === 'diagnostics',
              document: !stack.length || parent?.key === 'document', nodesArray: parent?.document && parent?.key === 'nodes', node: parent?.nodesArray,
              nodeMetadata: parent?.node && (parent?.key === 'metadata' || parent?.key === 'data'), mediaTasks: parent?.nodeMetadata && parent?.key === 'mediaTasks', mediaTask: parent?.mediaTasks,
              preserve: parent?.preserve || USER_CONTENT_FIELDS.has(parent?.key) })
          }
          else if (ch === '}' || ch === ']') {
            if (capture && stack.length === capture.depth) {
              this.append(capture.target, capture.pending)
              const key = this.finish(capture.target)
              capture = null
              write(JSON.stringify(key))
            }
            stack.pop(); complete()
          }
          else if (ch === ':') { if (stack.length) stack[stack.length - 1].state = 'value' }
          else if (ch === ',') { const parent = stack[stack.length - 1]; if (parent) { parent.state = parent.kind === 'object' ? 'key' : 'value'; parent.key = '' } }
          else if (!/\s/.test(ch)) scalar = true
        }
      }
    }
    try {
      let count
      while ((count = fs.readSync(input, buffer, 0, buffer.length, null)) > 0) consume(decoder.write(buffer.subarray(0, count)))
      consume(decoder.end())
      if (token || stack.length) throw new SyntaxError('Incomplete JSON during canvas migration')
      flush()
      fs.fsyncSync(output)
      fs.closeSync(output)
      outputClosed = true
      fs.closeSync(input)
      inputClosed = true
      // Validate the bounded result before replacing any authoritative data.
      assertJsonFileBudget(temporary, this.maxDocumentBytes)
      if (changed) {
        JSON.parse(fs.readFileSync(temporary, 'utf8'))
        const latest = fs.statSync(file)
        if (`${latest.size}:${latest.mtimeMs}:${latest.ctimeMs}` !== signature) throw storageError('CONFLICT', 'Canvas data changed during migration')
        const backup = `${file}.legacy-${crypto.randomUUID()}`
        fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL)
        syncFile(backup)
        fs.renameSync(temporary, file)
        syncDirectory(path.dirname(file))
      } else fs.unlinkSync(temporary)
      const updated = fs.statSync(file)
      this.checked.set(file, `${updated.size}:${updated.mtimeMs}:${updated.ctimeMs}`)
    } catch (error) {
      if (!inputClosed) { try { fs.closeSync(input) } catch {} }
      if (!outputClosed) { try { fs.closeSync(output) } catch {} }
      if (token?.target) { try { this.discard(token.target) } catch {} }
      if (capture?.target) { try { this.discard(capture.target) } catch {} }
      try { fs.unlinkSync(temporary) } catch {}
      throw error
    }
  }
}

module.exports = { CanvasMediaRequestStore, MAX_DOCUMENT_BYTES, MAX_DIAGNOSTIC_CHARS }
