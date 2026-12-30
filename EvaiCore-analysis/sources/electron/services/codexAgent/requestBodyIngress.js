const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { setImmediate: yieldToEvents } = require('node:timers/promises')
const { Tokenizer, TokenParser, TokenType } = require('@streamparser/json')
const { storeContextFile } = require('./contextFiles')
const { prepareContextImage, CONTEXT_IMAGE_PREVIEW_BYTES } = require('./contextImage')
const { RequestBodyTooLargeError, archiveLongTextHistory, currentObservationImages, localImageReference, contextContentKey } = require('./requestBodyBudget')

const DEFAULT_INCOMING_BYTES = 128 * 1024 * 1024
const DEFAULT_SPILL_BYTES = 8 * 1024 * 1024
const PARSE_CHUNK_BYTES = 64 * 1024
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))

class IngressStorageError extends Error {
  constructor(error) {
    super(`Unable to persist model request context: ${error.code || error.message}`)
    this.code = 'context_storage_failed'
  }
}

function contextDirectory(root, headers, document) {
  let metadata = {}
  try {
    const value = headers?.['x-codex-turn-metadata'] || document?.client_metadata?.['x-codex-turn-metadata']
    metadata = typeof value === 'string' ? JSON.parse(value) : {}
  } catch { /* Optional metadata never invalidates an otherwise valid body. */ }
  const thread = String(metadata?.thread_id || metadata?.conversation_id || '')
  const safe = /^[a-zA-Z0-9_-]{1,128}$/.test(thread) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(thread)
    ? thread : thread ? createHash('sha256').update(thread).digest('hex') : ''
  return path.join(root, ...(safe ? [safe, 'context'] : ['transport']))
}

function textFields(item) {
  const key = contextContentKey(item)
  if (typeof item?.[key] === 'string') return [[item, key]]
  return Array.isArray(item?.[key]) ? item[key].filter(part => ['input_text', 'output_text', 'text'].includes(part?.type)).map(part => [part, 'text']) : []
}

function persistStagedFile(source, directory) {
  const target = path.join(directory, path.basename(source))
  try {
    fs.mkdirSync(directory, { recursive: true })
    if (!fs.existsSync(target)) {
      const temporary = `${target}.${randomUUID()}.tmp`
      try {
        fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL)
        try { fs.renameSync(temporary, target) } catch (error) { if (!fs.existsSync(target)) throw error }
      } finally { fs.rmSync(temporary, { force: true }) }
    }
    return { path: target, url: pathToFileURL(target).href, bytes: fs.statSync(target).size }
  } catch (error) { throw new IngressStorageError(error) }
}

async function parseSpool(spoolFile, stageDirectory, { contextFilesDir, headers, maxIncomingBytes, signal }) {
  const tokenizer = new Tokenizer({ stringBufferSize: PARSE_CHUNK_BYTES, numberBufferSize: PARSE_CHUNK_BYTES, emitPartialTokens: true })
  const parser = new TokenParser({ keepStack: true })
  const images = new Map()
  const generatedTexts = []
  const imageDirectory = path.join(stageDirectory, 'context')
  let document, pendingImageUrl, retainedBytes = 0, consumedBytes = 0, completedOffset = 0
  const extensions = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp', gif: 'gif', bmp: 'bmp', tiff: 'tiff', 'svg+xml': 'svg' }
  const archiveImage = (part, owner) => {
    if (part?.type !== 'input_image' || images.has(part) || typeof part.image_url !== 'string') return
    const original = part.image_url
    const match = /^data:image\/([a-z+]+);base64,([A-Za-z0-9+/\s]*={0,2})$/i.exec(original)
    const extension = match && extensions[match[1].toLowerCase()]
    if (!extension) return
    let file, originalUrl
    try {
      file = storeContextFile({ directory: imageDirectory, content: Buffer.from(match[2], 'base64'), extension, kind: 'image' })
      // Preserve exact JSON string semantics if a later duplicate owner type or
      // role changes this from a message into an opaque input item.
      originalUrl = storeContextFile({ directory: path.join(stageDirectory, 'original-urls'), content: original, kind: 'url' })
    }
    catch (error) { throw new IngressStorageError(error) }
    const mime = `image/${match[1].toLowerCase()}`
    const placeholder = `data:${mime};base64,`
    retainedBytes -= jsonBytes(original) - jsonBytes(placeholder)
    part.image_url = placeholder
    images.set(part, { file, mime, owner, originalUrl })
  }
  parser.onValue = ({ value, key, parent, stack }) => {
    const location = [...stack.slice(1).map(entry => entry.key), key]
    const imagePath = location[0] === 'input' && typeof location[1] === 'number' && ['content', 'output'].includes(location[2]) && typeof location[3] === 'number'
    // Only complete parts have final duplicate-key values. Never process
    // similarly shaped opaque reasoning, argument, schema or unknown fields.
    const owner = stack[3]?.value
    if (imagePath && location.length === 5 && key === 'image_url') {
      const match = typeof value === 'string' && /^data:image\/([a-z+]+);base64,([A-Za-z0-9+/\s]*={0,2})$/i.exec(value)
      pendingImageUrl = contextContentKey(owner) === location[2] && match && extensions[match[1].toLowerCase()]
        ? { part: parent, owner, field: location[2], bytes: jsonBytes(value) } : undefined
    }
    if (imagePath && location.length === 4 && pendingImageUrl?.part === value) pendingImageUrl = undefined
    if (imagePath && location.length === 4 && contextContentKey(owner) === location[2]) archiveImage(value, owner)
    if (location.length === 2 && location[0] === 'input' && typeof key === 'number' && value && typeof value === 'object') {
      const contentKey = contextContentKey(value)
      const parts = contentKey && Array.isArray(value[contentKey]) ? value[contentKey] : []
      // A late discriminator is valid JSON too. Conversely, undo staged parts
      // if a later duplicate discriminator makes their owner opaque.
      for (const [part, entry] of images) if (entry.owner === value && !parts.includes(part)) {
        const original = fs.readFileSync(entry.originalUrl.path, 'utf8')
        retainedBytes += jsonBytes(original) - jsonBytes(part.image_url)
        part.image_url = original
        images.delete(part)
      }
      for (const part of parts) archiveImage(part, value)
      const fields = textFields(value).map(([owner, field]) => ({ owner, field, original: owner[field] }))
      const before = jsonBytes(value)
      const archived = contentKey ? archiveLongTextHistory({ input: [value] }, imageDirectory, signal) : { changed: false }
      if (archived.changed) {
        retainedBytes -= before - jsonBytes(value)
        for (const entry of fields) if (entry.owner[entry.field] !== entry.original) generatedTexts.push({ owner: entry.owner, field: entry.field })
      }
    }
    if (stack.length === 0) document = value
  }
  tokenizer.onToken = token => {
    if (token.partial) return
    completedOffset = token.offset
    // Count the retained JSON representation, including keys and punctuation.
    // Per-token limits also bound an unfinished opaque string/number; media is
    // reduced immediately after its value/part completes, before this check.
    retainedBytes += [TokenType.STRING, TokenType.NUMBER].includes(token.token) ? jsonBytes(token.value)
      : token.token === TokenType.TRUE ? 4 : token.token === TokenType.FALSE ? 5 : token.token === TokenType.NULL ? 4 : 1
    parser.write(token)
    // A complete, supported image URL is persisted when its part closes. Only
    // its own bytes may cross this token boundary; all other fields continue
    // to count against retained memory, including fields inside the same part.
    const pending = pendingImageUrl
    const imageUrlBytes = pending && contextContentKey(pending.owner) === pending.field &&
      (pending.part.type == null || pending.part.type === 'input_image') &&
      (parser.value === pending.part || parser.stack.some(entry => entry.value === pending.part)) ? pending.bytes : 0
    if (retainedBytes - imageUrlBytes > maxIncomingBytes) throw new RequestBodyTooLargeError(retainedBytes - imageUrlBytes, maxIncomingBytes)
  }
  tokenizer.onEnd = () => { if (!parser.isEnded) parser.end() }
  const descriptor = fs.openSync(spoolFile, 'r')
  try {
    const buffer = Buffer.alloc(PARSE_CHUNK_BYTES)
    let reads = 0
    for (;;) {
      signal?.throwIfAborted()
      const count = fs.readSync(descriptor, buffer)
      if (!count) break
      consumedBytes += count
      tokenizer.write(buffer.subarray(0, count))
      if (consumedBytes - completedOffset > maxIncomingBytes + PARSE_CHUNK_BYTES) throw new RequestBodyTooLargeError(consumedBytes - completedOffset, maxIncomingBytes)
      if (++reads % 8 === 0) await yieldToEvents()
    }
    tokenizer.end()
    if (document === undefined) throw new SyntaxError('Invalid Responses request JSON.')
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError || error instanceof IngressStorageError || error.name === 'AbortError') throw error
    throw new SyntaxError('Invalid Responses request JSON.', { cause: error })
  } finally { fs.closeSync(descriptor) }

  signal?.throwIfAborted()
  const directory = contextDirectory(contextFilesDir, headers, document)
  const migrated = new Map()
  if (fs.existsSync(imageDirectory)) {
    for (const name of fs.readdirSync(imageDirectory)) {
      signal?.throwIfAborted()
      const source = path.join(imageDirectory, name)
      migrated.set(source, persistStagedFile(source, directory))
    }
  }
  for (const { owner, field } of generatedTexts) {
    for (const [source, target] of migrated) {
      owner[field] = owner[field].split(pathToFileURL(source).href).join(target.url).split(source).join(target.path)
    }
  }
  // Staged URLs are tiny placeholders with identical MIME prefixes; distinct
  // source files must keep distinct identities during current-turn selection.
  const current = currentObservationImages(document, part => images.get(part)?.file.path || part.image_url)
  // Budget the entire latest observation batch before restoring Base64. A
  // raw batch may cross the ingress guard while usable previews fit easily.
  let restoredBytes = jsonBytes(document)
  for (const [part, entry] of images) if (current.has(part)) restoredBytes += 4 * Math.ceil(entry.file.bytes / 3)
  const previewCurrent = restoredBytes > maxIncomingBytes
  if (previewCurrent) for (const [part, entry] of images) if (current.has(part)) {
    const file = migrated.get(entry.file.path)
    const parts = entry.owner[contextContentKey(entry.owner)]
    if (!parts.some(value => value?.type === 'input_text' && typeof value.text === 'string' && value.text.includes(file.url))) {
      parts.push(localImageReference(file))
    }
  }
  const currentCount = [...images.keys()].filter(part => current.has(part)).length
  const previewTarget = Math.max(1, Math.min(CONTEXT_IMAGE_PREVIEW_BYTES,
    Math.floor((maxIncomingBytes - jsonBytes(document)) * 0.7 / Math.max(1, currentCount))))
  for (const [part, entry] of images) {
    signal?.throwIfAborted()
    const file = migrated.get(entry.file.path)
    if (current.has(part)) {
      if (previewCurrent) {
        const preview = await prepareContextImage(file.path, { targetBytes: previewTarget })
        signal?.throwIfAborted()
        part.image_url = `data:${preview.mimeType};base64,${preview.data.toString('base64')}`
      } else part.image_url = `data:${entry.mime};base64,${fs.readFileSync(file.path).toString('base64')}`
    }
    else {
      for (const key of Object.keys(part)) delete part[key]
      Object.assign(part, localImageReference(file))
    }
  }
  const serialized = Buffer.from(JSON.stringify(document))
  if (serialized.length > maxIncomingBytes) throw new RequestBodyTooLargeError(serialized.length, maxIncomingBytes)
  return serialized
}

async function readRequestBody(request, {
  signal, maxIncomingBytes = DEFAULT_INCOMING_BYTES, contextFilesDir,
  spillThresholdBytes = DEFAULT_SPILL_BYTES, tempRootDir = os.tmpdir(),
} = {}) {
  signal?.throwIfAborted()
  const spill = Boolean(contextFilesDir) && request.method === 'POST' && maxIncomingBytes >= spillThresholdBytes
  let stageDirectory, descriptor
  const writeAll = chunk => {
    let offset = 0
    while (offset < chunk.length) {
      const written = fs.writeSync(descriptor, chunk, offset, chunk.length - offset)
      if (!written) throw new IngressStorageError(new Error('Request spool write made no progress.'))
      offset += written
    }
  }
  const cleanup = () => {
    if (descriptor != null) { fs.closeSync(descriptor); descriptor = undefined }
    if (stageDirectory) fs.rmSync(stageDirectory, { recursive: true, force: true })
  }
  try {
    const received = await new Promise((resolve, reject) => {
      const chunks = []
      let bytes = 0, settled = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', abort)
        if (error) { chunks.length = 0; reject(error) } else resolve(value)
      }
      const abort = () => finish(signal.reason instanceof Error ? signal.reason : Object.assign(new Error('Request cancelled.'), { name: 'AbortError' }))
      signal?.addEventListener('abort', abort, { once: true })
      request.on('data', chunk => {
        if (settled) return
        try {
          bytes += chunk.length
          if (!spill && bytes > maxIncomingBytes) throw new RequestBodyTooLargeError(bytes, maxIncomingBytes)
          if (spill && !stageDirectory && bytes > spillThresholdBytes) {
            stageDirectory = fs.mkdtempSync(path.join(tempRootDir, 'evai-model-ingress-'))
            descriptor = fs.openSync(path.join(stageDirectory, 'request.json'), 'wx', 0o600)
            for (const previous of chunks) writeAll(previous)
            chunks.length = 0
          }
          if (stageDirectory) writeAll(chunk)
          else chunks.push(chunk)
        } catch (error) { finish(error) }
      })
      request.once('end', () => {
        try {
          if (descriptor != null) { fs.closeSync(descriptor); descriptor = undefined }
          finish(null, stageDirectory ? null : Buffer.concat(chunks, bytes))
        } catch (error) { finish(error) }
      })
      request.once('error', error => finish(error))
      request.once('aborted', () => finish(Object.assign(new Error('Request cancelled.'), { name: 'AbortError' })))
    })
    if (received) return received
    return await parseSpool(path.join(stageDirectory, 'request.json'), stageDirectory, { contextFilesDir, headers: request.headers, maxIncomingBytes, signal })
  } finally { cleanup() }
}

module.exports = { readRequestBody }
