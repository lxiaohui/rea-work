const fs = require('node:fs')

// Read only as far as the consumer needs, with memory bounded by one JSONL
// record. A non-child session can be rejected after its session_meta header.
function* sessionLines(filePath) {
  let descriptor
  try { descriptor = fs.openSync(filePath, 'r') } catch { return }
  let parts = []
  let length = 0
  try {
    while (true) {
      const buffer = Buffer.allocUnsafe(64 * 1024)
      let count
      try { count = fs.readSync(descriptor, buffer, 0, buffer.length, null) } catch { return }
      if (!count) break
      const bytes = buffer.subarray(0, count)
      let offset = 0
      while (offset < bytes.length) {
        const newline = bytes.indexOf(0x0a, offset)
        const end = newline < 0 ? bytes.length : newline
        const part = bytes.subarray(offset, end)
        parts.push(part)
        length += part.length
        if (newline < 0) break
        const line = parts.length === 1 ? part : Buffer.concat(parts, length)
        parts = []
        length = 0
        yield line.toString('utf8')
        offset = newline + 1
      }
    }
    if (length) yield Buffer.concat(parts, length).toString('utf8')
  } finally {
    fs.closeSync(descriptor)
  }
}

module.exports = { sessionLines }
