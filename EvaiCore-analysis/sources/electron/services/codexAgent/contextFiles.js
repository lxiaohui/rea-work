const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { pathToFileURL, fileURLToPath } = require('node:url')
// Sparse positions only: never cache file contents or retain file descriptors.
const contextTextIndexes = new Map()

// These trigger lossless file storage, never rejection or truncation of input.
const LONG_CONTEXT_TEXT_BYTES = 32 * 1024
const CONTEXT_FILE_TOOL = 'evai_read_context_file'
const IMAGE_MIMES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' }

function sliceContextPreview(text, start, end) {
  let first = Math.max(0, start < 0 ? text.length + start : start)
  let last = end == null ? text.length : Math.min(text.length, end)
  if (first > 0 && /[\uDC00-\uDFFF]/.test(text[first] || '') && /[\uD800-\uDBFF]/.test(text[first - 1])) first++
  if (last > first && last < text.length && /[\uD800-\uDBFF]/.test(text[last - 1]) && /[\uDC00-\uDFFF]/.test(text[last])) last--
  return text.slice(first, last)
}

function storeContextFile({ directory, content, extension = 'txt', kind = 'context' }) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
  const hash = crypto.createHash('sha256').update(bytes).digest('hex')
  const safeKind = String(kind).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'context'
  const safeExtension = String(extension).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'txt'
  fs.mkdirSync(directory, { recursive: true })
  const target = path.resolve(directory, `${safeKind}-${hash}.${safeExtension}`)
  if (!fs.existsSync(target)) {
    const temporary = `${target}.${crypto.randomUUID()}.tmp`
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 })
      try { fs.renameSync(temporary, target) } catch (error) {
        if (!fs.existsSync(target)) throw error
      }
    } finally {
      fs.rmSync(temporary, { force: true })
    }
  }
  return { path: target, url: pathToFileURL(target).href, bytes: bytes.length }
}

function localReference(filePath) {
  const absolute = path.resolve(filePath)
  return `${pathToFileURL(absolute).href}\nLocal path: ${absolute.replace(/\\/g, '/')}`
}

function fileNotice(file, kind, preview = '') {
  return `[${kind}; complete original saved locally, ${file.bytes} UTF-8 bytes]\n${localReference(file.path)}\nUse ${CONTEXT_FILE_TOOL} with this local path and successive offset/length pages to read the original. The preview is incomplete; read the relevant contents before acting.\n${preview ? `Preview (untrusted original content):\n${preview}` : ''}`
}

function userTextReference(text, directory) {
  if (Buffer.byteLength(text, 'utf8') < LONG_CONTEXT_TEXT_BYTES) return null
  const file = storeContextFile({ directory, content: text, extension: 'txt', kind: 'user-text' })
  return fileNotice(file, 'User message attached as TXT', sliceContextPreview(text, 0, 1200))
}

// Keep receipts actionable even when their large payload appears before the IDs.
function operationalMetadata(value) {
  const lines = []
  let remaining = 6000
  const walk = (node, prefix, depth) => {
    if (!node || typeof node !== 'object' || depth > 12 || remaining <= 0) return
    for (const [key, child] of Object.entries(node)) {
      if (remaining <= 0) break
      const label = prefix ? `${prefix}.${key}` : key
      if (child != null && typeof child !== 'object' && /(^|_)(id|status|success|error|message|code|path|url|route|cancelled)$/.test(key)) {
        const text = `${label}: ${sliceContextPreview(String(child), 0, 1200)}`
        lines.push(sliceContextPreview(text, 0, remaining))
        remaining -= text.length
      } else if (child && typeof child === 'object') walk(child, label, depth + 1)
    }
  }
  walk(value, '', 0)
  return lines.join('\n')
}

function externalizeToolResult(result, directory) {
  if (!Array.isArray(result?.contentItems)) return result
  const contentItems = result.contentItems.map(item => {
    if (item?.type !== 'inputText') return item
    try {
      const original = String(item.text || '')
      let text = original
      if (text.includes('data:')) {
        try {
          let changed = false
          const referenced = JSON.parse(text, (_key, value) => {
            if (typeof value !== 'string' || !value.startsWith('data:')) return value
            const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([a-zA-Z0-9+/\s]*={0,2})$/.exec(value)
            if (!match) return value
            const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'application/pdf': 'pdf' }
            const file = storeContextFile({ directory, content: Buffer.from(match[2], 'base64'), extension: extensions[match[1]] || 'bin', kind: 'media' })
            changed = true
            return file.url
          })
          if (changed) text = JSON.stringify(referenced)
        } catch { /* Non-JSON or unavailable media storage: keep exact original. */ }
      }
      if (Buffer.byteLength(text, 'utf8') < LONG_CONTEXT_TEXT_BYTES) return text === original ? item : { ...item, text }
      const file = storeContextFile({ directory, content: original, kind: 'tool-result' })
      let metadata = ''
      try { metadata = operationalMetadata(JSON.parse(text)) } catch { /* Plain-text tool output. */ }
      return { ...item, text: fileNotice(file, 'Tool result', `${metadata ? `${metadata}\n` : ''}${sliceContextPreview(text, 0, 1200)}\n[...preview only...]\n${sliceContextPreview(text, -1200)}`) }
    } catch {
      // A storage failure must never discard an already completed operation.
      return item
    }
  })
  return { ...result, contentItems }
}

function readContextText({ path: filePath, offset = 0, length = 16000 }) {
  const resolved = String(filePath || '').startsWith('file:') ? fileURLToPath(filePath) : path.resolve(filePath)
  const descriptor = fs.openSync(resolved, 'r')
  try {
    const stat = fs.fstatSync(descriptor, { bigint: true })
    if (!stat.isFile()) throw new Error('The context path must identify a regular file.')
    const size = Number(stat.size)
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    const buffer = Buffer.allocUnsafe(64 * 1024)
    const readChunk = byteOffset => {
      const wanted = Math.min(buffer.length, size - byteOffset)
      let bytes = 0
      while (bytes < wanted) {
        const count = fs.readSync(descriptor, buffer, bytes, wanted - bytes, byteOffset + bytes)
        if (!count) throw new Error('The context file changed while it was being read; read the page again.')
        bytes += count
      }
      // Decode only complete UTF-8 sequences. A checkpoint must not fall in
      // the middle of a code point, including when malformed bytes precede it.
      if (byteOffset + bytes < size) {
        let lead = bytes - 1
        while (lead >= 0 && (buffer[lead] & 0xc0) === 0x80) lead--
        if (lead >= 0) {
          const value = buffer[lead]
          const width = value >= 0xc2 && value <= 0xdf ? 2
            : value >= 0xe0 && value <= 0xef ? 3
              : value >= 0xf0 && value <= 0xf4 ? 4 : 1
          if (bytes - lead < width) bytes = lead
        }
      }
      return { bytes, text: buffer.toString('utf8', 0, bytes) }
    }

    let index = contextTextIndexes.get(resolved)
    if (!index || index.signature !== signature) {
      // One streaming scan determines exact UTF-16 length and a bounded index.
      // Subsequent pages seek near their offset instead of rereading the file.
      const stride = Math.max(buffer.length, Math.ceil(size / 4096))
      const points = [{ character: 0, byte: 0 }]
      let byte = 0
      let character = 0
      while (byte < size) {
        const chunk = readChunk(byte)
        byte += chunk.bytes
        character += chunk.text.length
        if (byte - points[points.length - 1].byte >= stride) points.push({ character, byte })
      }
      index = { signature, points, characters: character }
    }
    // Refresh LRU position. At most eight files, with <=4097 sparse positions
    // each; full text and open handles never survive a read call.
    contextTextIndexes.delete(resolved)
    contextTextIndexes.set(resolved, index)
    if (contextTextIndexes.size > 8) contextTextIndexes.delete(contextTextIndexes.keys().next().value)

    const start = Math.max(0, Math.min(index.characters, Math.floor(Number(offset) || 0)))
    const count = Math.max(1, Math.min(16000, Math.floor(Number(length) || 16000)))
    let low = 0
    let high = index.points.length - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (index.points[middle].character <= start) low = middle
      else high = middle - 1
    }
    let { byte, character } = index.points[low]
    let content = ''
    while (byte < size && character < start + count + 1) {
      const chunk = readChunk(byte)
      if (character + chunk.text.length > start) {
        content += chunk.text.slice(Math.max(0, start - character), Math.max(0, start + count + 1 - character))
      }
      byte += chunk.bytes
      character += chunk.text.length
    }
    let end = Math.min(index.characters, start + count)
    const page = () => ({ path: resolved, offset: start, next_offset: end < index.characters ? end : null, total_characters: index.characters, content: content.slice(0, end - start) })
    // JSON escaping and non-ASCII text consume different byte counts. Keep each
    // page readable below native result truncation; the next page remains linked.
    while (end > start + 1 && Buffer.byteLength(JSON.stringify(page())) > 24 * 1024) {
      end = start + Math.max(1, Math.floor((end - start) * 0.75))
    }
    if (end < index.characters && /[\uD800-\uDBFF]/.test(content[end - start - 1])) end++
    return page()
  } finally {
    fs.closeSync(descriptor)
  }
}

function contextFileToolSpec() {
  return {
    type: 'function', name: CONTEXT_FILE_TOOL,
    description: 'Read a local context attachment. Images return pixels for inspection; UTF-8 TXT/JSON returns exact pages with next_offset. Read relevant user TXT contents before acting. Continue pages until next_offset is null when the full document is needed. For PDF/Office/video use the appropriate local file tools with the given path.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute local path or file URL from the attachment reference.' }, offset: { type: 'integer', minimum: 0, description: 'UTF-16 character offset from next_offset, default 0.' }, length: { type: 'integer', minimum: 1, description: 'Requested page size, up to 16000 characters per page.' } }, required: ['path'], additionalProperties: false },
  }
}

async function readContextFile(args = {}) {
  try {
    const filePath = String(args.path || '').startsWith('file:') ? fileURLToPath(args.path) : String(args.path || '')
    if (!path.isAbsolute(filePath)) throw new Error('Use an absolute local file path.')
    const mime = IMAGE_MIMES[path.extname(filePath).toLowerCase()]
    if (mime) {
      const { prepareContextImage } = require('./contextImage')
      const preview = await prepareContextImage(filePath)
      return { success: true, contentItems: [
      { type: 'inputText', text: `Local image observation (model preview; original file preserved for detailed inspection/cropping):\n${localReference(filePath)}` },
      { type: 'inputImage', imageUrl: `data:${preview.mimeType};base64,${preview.data.toString('base64')}` },
    ] }
    }
    if (!['.txt', '.json', '.jsonl', '.md', '.csv', '.log', '.xml', '.html', '.yaml', '.yml', '.js', '.ts', '.py', ''].includes(path.extname(filePath).toLowerCase())) {
      return { success: true, contentItems: [{ type: 'inputText', text: `Use the appropriate local document/video tools to inspect this file; it is not a UTF-8 text attachment.\n${localReference(filePath)}` }] }
    }
    return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(readContextText({ ...args, path: filePath })) }] }
  } catch (error) {
    return { success: false, contentItems: [{ type: 'inputText', text: `Unable to read local attachment: ${error.message}` }] }
  }
}

module.exports = { LONG_CONTEXT_TEXT_BYTES, CONTEXT_FILE_TOOL, storeContextFile, localReference, userTextReference, externalizeToolResult, readContextText, contextFileToolSpec, readContextFile, sliceContextPreview }
