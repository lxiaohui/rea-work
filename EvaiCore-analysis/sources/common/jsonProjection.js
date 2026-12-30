const { createJsonScanner } = require('./canvasJsonStream')
const { TokenType } = require('@streamparser/json')

/** Validate the whole stream while constructing only selected values. A selector
 * is evaluated for each value; selecting a container does not select children.
 * Missing ancestors are created lazily. Skipped strings/graphs are never built.
 */
function createJsonProjection({ select, maxRetainedBytes = 128 * 1024 * 1024, maxDepth = 128, budgetError } = {}) {
  if (typeof select !== 'function') throw new TypeError('A JSON projection selector is required')
  const frames = []
  let root, retained = 0, string
  const fail = () => { throw budgetError?.() || Object.assign(new Error('JSON retained allocation budget exceeded'), { code: 'TOO_LARGE' }) }
  const reserve = bytes => { retained += bytes; if (retained > maxRetainedBytes) fail() }
  const slotSize = key => 64 + String(key).length * 2
  const valueSize = value => {
    if (typeof value === 'string') return 32 + value.length * 2
    if (!value || typeof value !== 'object') return 8
    let size = 128 + (Array.isArray(value) ? value.length * 8 : 0)
    for (const key in value) if (Object.hasOwn(value, key)) size += slotSize(key) + valueSize(value[key])
    return size
  }
  const drop = (frame, key) => {
    if (frame?.value && Object.hasOwn(frame.value, key)) {
      retained -= slotSize(key) + valueSize(frame.value[key])
      delete frame.value[key]
    }
  }
  const attach = (frame, key, value) => {
    ensure(frame)
    drop(frame, key)
    reserve(slotSize(key))
    if (frame.array && Number.isSafeInteger(key) && key >= frame.value.length) reserve((key + 1 - frame.value.length) * 8)
    Object.defineProperty(frame.value, key, { value, enumerable: true, writable: true, configurable: true })
  }
  function ensure(frame) {
    if (frame.value !== undefined) return
    reserve(128)
    frame.value = frame.array ? [] : {}
    if (frame.parent) attach(frame.parent, frame.key, frame.value)
    else root = frame.value
  }
  const parser = createJsonScanner({
    onStringStart: ({ path }) => {
      string = select(path) ? { parts: [], fragments: [], length: 0, blocks: 0 } : undefined
      if (string) reserve(32)
    },
    onStringFragment: fragment => {
      if (!string || !fragment) return
      reserve(fragment.length * 2)
      string.fragments.push(fragment)
      string.length += fragment.length
      if (string.fragments.length >= 1024 || string.length >= 16384) {
        string.parts.push(string.fragments.join(''))
        string.fragments = []; string.length = 0; string.blocks++
        reserve(32)
      }
    },
    onToken: item => {
      const { path, value, token } = item
      if (item.key) {
        // Scanner keys have a bounded preview. Refuse overlong keys rather
        // than interpreting that preview as a different business field.
        if (String(value).length >= 4096) fail()
        drop(frames[path.length - 1], path.at(-1))
        return
      }
      if (item.end) { frames.length = path.length; return }
      if (item.start) {
        if (path.length >= maxDepth) fail()
        const frame = { parent: path.length ? frames[path.length - 1] : null, key: path.at(-1), array: token === TokenType.LEFT_BRACKET, value: undefined }
        frames[path.length] = frame
        if (!path.length || select(path)) ensure(frame)
        return
      }
      const chosen = select(path)
      if (!chosen) { string = undefined; return }
      if (token === TokenType.NUMBER && item.numberLength > 256) fail()
      let next = value
      if (token === TokenType.STRING) {
        string.parts.push(string.fragments.join(''))
        next = string.parts.join('')
        retained -= string.blocks * 32
        string = undefined
      } else reserve(8)
      if (path.length) attach(frames[path.length - 1], path.at(-1), next)
      else root = next
    },
  })
  return { write: bytes => parser.write(bytes), end() { parser.end(); return root } }
}

module.exports = { createJsonProjection }
