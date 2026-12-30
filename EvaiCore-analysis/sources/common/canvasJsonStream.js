const { Tokenizer, TokenizerError, TokenType } = require('@streamparser/json')

function* encodeJsonChunks(value, { maxChunkBytes = 256 * 1024, signal, transform } = {}) {
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 16) throw new TypeError('Invalid JSON chunk size')
  const encoder = new TextEncoder(), ancestors = new WeakSet()
  function* quoted(text) {
    yield '"'
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 16384, text.length)
      if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
      yield JSON.stringify(text.slice(start, end)).slice(1, -1)
      start = end
    }
    yield '"'
  }
  function* members(object) { for (const key in object) if (Object.hasOwn(object, key)) yield key }
  function* parts() {
    const stack = [{ kind: 'value', value }]
    while (stack.length) {
      if (signal?.aborted) throw signal.reason || new Error('JSON operation cancelled')
      const action = stack.pop()
      if (action.kind === 'raw') { yield action.value; continue }
      if (action.kind === 'members') {
        let key, child
        for (;;) {
          const next = action.array ? { done: action.index >= action.value.length, value: action.index++ } : action.iterator.next()
          if (next.done) { ancestors.delete(action.value); yield action.array ? ']' : '}'; key = undefined; break }
          key = next.value
          const descriptor = Object.getOwnPropertyDescriptor(action.value, String(key))
          if (descriptor && !Object.hasOwn(descriptor, 'value')) throw new TypeError('JSON cannot contain accessors')
          child = descriptor?.value
          if (!action.array && child === undefined) continue
          if (!action.first) yield ','
          action.first = false
          if (!action.array) { yield* quoted(String(key)); yield ':' }
          stack.push(action, { kind: 'value', value: child === undefined ? null : child })
          break
        }
        continue
      }
      const current = transform ? transform(action.value) : action.value
      if (typeof current === 'string') { yield* quoted(current); continue }
      if (!current || typeof current === 'boolean' || typeof current === 'number') { yield JSON.stringify(current); continue }
      if (typeof current !== 'object') throw new TypeError('Canvas JSON requires plain JSON values')
      const proto = Object.getPrototypeOf(current)
      if ((!Array.isArray(current) && proto !== Object.prototype && proto !== null) || Object.hasOwn(current, 'toJSON')) throw new TypeError('Canvas JSON requires plain objects without serializers')
      if (ancestors.has(current)) throw new TypeError('Circular project document')
      ancestors.add(current)
      const array = Array.isArray(current)
      yield array ? '[' : '{'
      stack.push({ kind: 'members', value: current, array, index: 0, iterator: array ? undefined : members(current), first: true })
    }
  }
  let block = new Uint8Array(maxChunkBytes), filled = 0
  for (const part of parts()) {
    if (part === undefined) throw new TypeError('Invalid root JSON value')
    const bytes = encoder.encode(part)
    for (let offset = 0; offset < bytes.length;) {
      const length = Math.min(bytes.length - offset, maxChunkBytes - filled)
      block.set(bytes.subarray(offset, offset + length), filled); filled += length; offset += length
      if (filled === maxChunkBytes) { yield block; block = new Uint8Array(maxChunkBytes); filled = 0 }
    }
  }
  if (filled) yield block.subarray(0, filled)
}

function createParser({ build, onToken, onStringFragment, onStringStart } = {}) {
  const frames = []
  let root, rootStarted = false, complete = false, failure, ended = false
  const tokenizer = new Tokenizer({ stringBufferSize: 65536, numberBufferSize: 256 })
  const keyExpected = () => frames.at(-1)?.kind === 'object' && ['key', 'key-or-end'].includes(frames.at(-1).state)
  const valuePath = () => { const parent = frames.at(-1); return parent ? [...parent.path, parent.kind === 'array' ? parent.index : parent.key] : [] }
  // Scanner mode retains keys, grammar and a small string preview, not full
  // user values. The mature tokenizer still validates every UTF-8/escape byte.
  if (!build) {
    tokenizer.bufferedNumber = {
      byteLength: 0, text: '',
      reset() { this.byteLength = 0; this.text = '' },
      appendChar(ch) { this.byteLength++; if (this.text.length < 256) this.text += String.fromCharCode(ch) },
      toString() { return this.text },
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    tokenizer.bufferedString = {
      byteLength: 0, text: '', keep: false,
      reset() { this.byteLength = 0; this.text = ''; this.keep = keyExpected(); if (!this.keep) onStringStart?.({ path: valuePath(), offset: tokenizer.offset }) },
      add(text) { this.text += text.slice(0, Math.max(0, 4096 - this.text.length)); if (!this.keep) onStringFragment?.(text, valuePath()) },
      appendChar(ch) { this.byteLength++; this.add(String.fromCharCode(ch)) },
      appendCharCode(code) { this.add(String.fromCharCode(code)) },
      appendBuf(bytes, start = 0, end = bytes.length) { this.byteLength += end - start; this.add(decoder.decode(bytes.subarray(start, end))) },
      toString() { return this.text },
    }
  }
  const invalid = () => { throw new SyntaxError('Invalid canvas JSON') }
  function attach(value) {
    const parent = frames.at(-1)
    if (!parent) { if (rootStarted) invalid(); rootStarted = true; if (build) root = value; return }
    if (!['value', 'value-or-end'].includes(parent.state)) invalid()
    if (build) {
      if (parent.kind === 'array') parent.value.push(value)
      else Object.defineProperty(parent.value, parent.key, { value, enumerable: true, writable: true, configurable: true })
    }
    parent.state = 'comma-or-end'
    if (parent.kind === 'array') parent.index++
  }
  tokenizer.onToken = item => {
    const { token, value, offset } = item
    if (complete) invalid()
    const parent = frames.at(-1)
    if (token === TokenType.STRING && keyExpected()) {
      // Match JSON.parse's last-member-wins semantics without retaining a
      // second key index for wide workflow objects. Decoder writes are safe.
      parent.key = value; parent.state = 'colon'
      onToken?.({ ...item, path: [...parent.path, value], key: true, endOffset: offset + tokenizer.escapedCharsByteLength + tokenizer.bufferedString.byteLength + 2 })
      return
    }
    if (token === TokenType.COLON) { if (parent?.state !== 'colon') invalid(); parent.state = 'value'; return }
    if (token === TokenType.COMMA) { if (parent?.state !== 'comma-or-end') invalid(); parent.state = parent.kind === 'object' ? 'key' : 'value'; return }
    if (token === TokenType.RIGHT_BRACE || token === TokenType.RIGHT_BRACKET) {
      const kind = token === TokenType.RIGHT_BRACE ? 'object' : 'array'
      if (!parent || parent.kind !== kind || !['comma-or-end', kind === 'object' ? 'key-or-end' : 'value-or-end'].includes(parent.state)) invalid()
      onToken?.({ ...item, path: parent.path, end: true })
      frames.pop(); if (!frames.length) complete = true
      return
    }
    if (token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET) {
      const path = valuePath(), array = token === TokenType.LEFT_BRACKET, object = build ? array ? [] : {} : undefined
      attach(object)
      frames.push({ kind: array ? 'array' : 'object', state: array ? 'value-or-end' : 'key-or-end', key: undefined, index: 0, value: object, path })
      onToken?.({ ...item, path, start: true }); return
    }
    if (![TokenType.STRING, TokenType.NUMBER, TokenType.TRUE, TokenType.FALSE, TokenType.NULL].includes(token)) invalid()
    const path = valuePath(); attach(value); onToken?.({ ...item, path, ...(token === TokenType.STRING ? { endOffset: offset + tokenizer.escapedCharsByteLength + tokenizer.bufferedString.byteLength + 2 } : {}), ...(token === TokenType.NUMBER ? { numberLength: tokenizer.bufferedNumber.byteLength } : {}) }); if (!frames.length) complete = true
  }
  // Tokenizer syntax failures use a plain Error subclass. Normalize only that
  // class so callers can distinguish malformed JSON from I/O/consumer errors.
  tokenizer.onError = error => { failure = error instanceof TokenizerError ? new SyntaxError('Invalid canvas JSON') : error; throw failure }
  return {
    write(bytes) { if (ended || failure) throw failure || new Error('JSON parser already ended'); try { tokenizer.write(bytes) } catch (error) { failure = error; throw error } },
    end() { if (failure) throw failure; if (!ended) { tokenizer.end(); ended = true } if (!complete || frames.length) invalid(); return root },
  }
}

function createJsonDecoder(options = {}) { return createParser({ ...options, build: true }) }
function createJsonScanner(options = {}) { return createParser({ ...options, build: false }) }
module.exports = { encodeJsonChunks, createJsonDecoder, createJsonScanner }
