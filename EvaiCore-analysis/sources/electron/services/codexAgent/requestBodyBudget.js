const { createHash } = require('node:crypto')

const DEFAULT_IMAGE_HISTORY_BYTES = 16 * 1024 * 1024

class RequestBodyTooLargeError extends Error {
  constructor(bytes, limit, { upstreamRejected = false, compaction = false } = {}) {
    super(upstreamRejected
      ? compaction
        ? `request_too_large: 上游服务返回 HTTP 413，上下文压缩请求仍超过服务端大小限制。已尝试缩减图片和旧文本历史，并保留首条任务、最新用户请求和本地完整记录。请减少本次输入、提高服务端请求体限制，或将任务摘要带到新会话继续。`
        : `request_too_large: 上游服务返回 HTTP 413，拒绝了 ${(bytes / 1024 / 1024).toFixed(1)}MB 的请求。已保留用户输入和最新图片，并尝试缩减图片和省略较早的图片。完整记录仍保存在本地。请减少附件、压缩会话上下文，或联系服务管理员提高请求体大小限制。`
      : `request_too_large: 模型请求体为 ${(bytes / 1024 / 1024).toFixed(1)}MB，超过安全上限 ${(limit / 1024 / 1024).toFixed(1)}MB。保留用户输入和最新图片后仍无法缩小，请减少本次附件或压缩会话上下文后重试。`)
    this.code = 'request_too_large'
    this.upstreamRejected = upstreamRejected
  }
}

function isInlineToolImage(part) {
  return part?.type === 'input_image' && typeof part.image_url === 'string' &&
    part.image_url.startsWith('data:image/')
}

function historyImageNotice(isTool) {
  return { type: 'input_text', text: `[Earlier ${isTool ? 'tool' : 'user'} image omitted from this request to fit the provider size limit. The original image remains in the local conversation. Do not infer its visual details.]` }
}

function imageHistory(request) {
  const tool = []
  const user = []
  let latestUser = []
  for (const item of Array.isArray(request.input) ? request.input : []) {
    if (item?.type !== 'function_call_output' && item?.role !== 'user') continue
    const { key, parts } = imageParts(item)
    const refs = parts.flatMap((part, index) => isInlineToolImage(part) ? [{ item, key, index, part }] : [])
    if (item.type === 'function_call_output') tool.push(...refs)
    else if (refs.length) { user.push(...refs); latestUser = refs }
  }
  return { tool, user, protectedImages: new Set([...latestUser, ...tool.slice(-1)].map(ref => ref.part)) }
}

function currentObservationImages(request, identityOf = part => createHash('sha256').update(part.image_url).digest('hex')) {
  const input = Array.isArray(request.input) ? request.input : []
  // Keep the full latest batch, plus the most recent occurrence of each other
  // picture seen during this user turn. Sequential reads can be one comparison
  // task; retiring its first picture would force the model to read it forever.
  // A fresh user turn retires all earlier observations to local references.
  let latestUser = -1
  let latestImage = -1
  input.forEach((item, index) => {
    if (item?.role === 'user') latestUser = index
    if (imageParts(item).parts.some(isInlineToolImage)) latestImage = index
  })
  if (latestImage < latestUser || latestImage < 0) return new Set()
  const latest = input[latestImage]
  let first = latestImage
  let last = latestImage
  if (contextContentKey(latest) === 'output') {
    while (first > latestUser + 1 && contextContentKey(input[first - 1]) === 'output') first--
    while (last + 1 < input.length && contextContentKey(input[last + 1]) === 'output') last++
  }
  const current = new Set(input.slice(first, last + 1).flatMap(item => imageParts(item).parts.filter(isInlineToolImage)))
  const seen = new Set([...current].map(identityOf))
  for (let index = first - 1; index >= Math.max(0, latestUser); index--) {
    const parts = imageParts(input[index]).parts
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex--) {
      const part = parts[partIndex]
      if (!isInlineToolImage(part)) continue
      const identity = identityOf(part)
      if (seen.has(identity)) continue
      seen.add(identity)
      current.add(part)
    }
  }
  return current
}

function localImageReference(file) {
  return { type: 'input_text', text: `Local image: ${file.url}\nPath: ${file.path}\nUse evai_read_context_file with this path (or the native image viewing tool) if visual details are needed again; do not infer details from the link.` }
}

function archiveInlineImages(request, directory, signal) {
  const counts = { removedImages: 0, omittedUserImages: 0, omittedToolImages: 0, changed: false }
  if (!directory) return counts
  const { storeContextFile } = require('./contextFiles')
  const current = currentObservationImages(request)
  const stored = new Map()
  const extensions = { png: '.png', jpg: '.jpg', jpeg: '.jpg', webp: '.webp', gif: '.gif', bmp: '.bmp', tiff: '.tiff', 'svg+xml': '.svg' }
  for (const item of Array.isArray(request.input) ? request.input : []) {
    const { key, parts } = imageParts(item)
    if (!key) continue
    // Iterate a copy because current observations gain one local read reference.
    for (const part of [...parts]) {
      if (!isInlineToolImage(part)) continue
      signal?.throwIfAborted()
      let file = stored.get(part.image_url)
      if (!file) {
        const match = /^data:image\/([a-z+]+);base64,([A-Za-z0-9+/\s]*={0,2})$/i.exec(part.image_url)
        const extension = match && extensions[match[1].toLowerCase()]
        if (!extension) continue
        try {
          file = storeContextFile({ directory, content: Buffer.from(match[2], 'base64'), extension, kind: 'image' })
          stored.set(part.image_url, file)
        } catch {
          // Storage is an optimization. Never discard a usable observation if
          // the disk is full, read-only or temporarily unavailable.
          continue
        }
      }
      const reference = localImageReference(file)
      if (!current.has(part)) {
        const index = parts.indexOf(part)
        parts[index] = reference
        counts.removedImages++
        counts[item.type === 'function_call_output' ? 'omittedToolImages' : 'omittedUserImages']++
        counts.changed = true
      } else if (!parts.some(entry => entry?.type === 'input_text' && typeof entry.text === 'string' && entry.text.includes(file.url))) {
        parts.push(reference)
        counts.changed = true
      }
    }
  }
  return counts
}

function archiveLongTextHistory(request, directory, signal) {
  if (!directory) return { changed: false, referencedTextParts: 0 }
  const { storeContextFile, LONG_CONTEXT_TEXT_BYTES, sliceContextPreview } = require('./contextFiles')
  let referencedTextParts = 0
  const archive = (owner, key, label) => {
    const text = owner[key]
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') < LONG_CONTEXT_TEXT_BYTES) return
    signal?.throwIfAborted()
    try {
      const file = storeContextFile({ directory, content: text, extension: 'txt', kind: 'history-text' })
      owner[key] = `[${label}; full supplied text saved locally, ${file.bytes} UTF-8 bytes]\n${file.url}\nLocal path: ${file.path}\nUse evai_read_context_file with this path and successive offset/length pages to read the original. This is an incomplete preview, not a summary; read relevant contents before acting.\nPreview:\n${sliceContextPreview(text, 0, 1200)}\n[...preview only...]\n${sliceContextPreview(text, -1200)}`
      referencedTextParts++
    } catch {
      // Preserve an accepted user message or completed operation if storage
      // fails. A fileization trigger must never become an input rejection.
    }
  }
  for (const item of Array.isArray(request.input) ? request.input : []) {
    const key = contextContentKey(item)
    if (!key) continue
    let label
    if (key === 'output') {
      label = 'Tool result text'
    } else if (item?.role === 'user' || item?.role === 'assistant') {
      label = item.role === 'user' ? 'User message text' : 'Assistant reply text'
    } else continue
    if (typeof item[key] === 'string') archive(item, key, label)
    else if (Array.isArray(item[key])) {
      for (const part of item[key]) {
        if (['input_text', 'output_text', 'text'].includes(part?.type)) archive(part, 'text', label)
      }
    }
  }
  // Context-file reader pages stay below 24 KiB, safely below this 32 KiB
  // trigger; they remain directly readable and cannot form a refile/read loop.
  return { changed: referencedTextParts > 0, referencedTextParts }
}

function fitResponsesRequest(body, limit = Infinity, { omitAllEarlierToolImages = false, omitEarlierUserImages = false, preserveLatestImageBatch = false } = {}) {
  const counts = { removedImages: 0, omittedUserImages: 0, omittedToolImages: 0 }
  if (body.length <= limit && !omitAllEarlierToolImages) return { body, ...counts }
  // This runs in the transport worker, never on Electron's main/UI thread.
  const request = JSON.parse(body.toString('utf8'))
  let serialized = JSON.stringify(request)
  let bytes = Buffer.byteLength(serialized)
  if (bytes <= limit && !omitAllEarlierToolImages) return { body: Buffer.from(serialized), ...counts }

  const { tool, user, protectedImages: historicalProtection } = imageHistory(request)
  const protectedImages = preserveLatestImageBatch ? currentObservationImages(request) : historicalProtection
  const older = [...tool.slice(0, -1), ...(omitEarlierUserImages ? user.filter(ref => !protectedImages.has(ref.part)) : [])]
  // Keep the newest tool image, including when one result contains several images.
  // User text, the latest reference message, and call/result pairs remain intact.
  for (const { item, key, index, part } of older) {
    if (preserveLatestImageBatch && protectedImages.has(part)) continue
    const isTool = item.type === 'function_call_output'
    if (bytes <= limit && !(omitAllEarlierToolImages && isTool)) continue
    const replacement = historyImageNotice(isTool)
    const delta = Buffer.byteLength(JSON.stringify(replacement)) - Buffer.byteLength(JSON.stringify(part))
    if (delta >= 0) continue
    bytes += delta
    item[key][index] = replacement
    counts.removedImages += 1
    counts[isTool ? 'omittedToolImages' : 'omittedUserImages'] += 1
  }
  if (bytes > limit) throw new RequestBodyTooLargeError(bytes, limit)
  if (counts.removedImages === 0 && body.length <= limit) return { body, ...counts }
  serialized = Buffer.from(JSON.stringify(request))
  if (serialized.length > limit) throw new RequestBodyTooLargeError(serialized.length, limit)
  return { body: serialized, ...counts }
}

function imageParts(item) {
  const key = contextContentKey(item)
  return Array.isArray(item?.[key]) ? { key, parts: item[key] } : { parts: [] }
}

function contextContentKey(item) {
  if (['function_call_output', 'custom_tool_call_output'].includes(item?.type)) return 'output'
  if ((item?.type == null || item.type === 'message') && ['user', 'assistant'].includes(item?.role)) return 'content'
  return undefined
}

function omitImageParts(request, omitted) {
  for (const item of Array.isArray(request.input) ? request.input : []) {
    const { key, parts } = imageParts(item)
    if (!parts.some(part => omitted.has(part))) continue
    item[key] = parts.filter(part => !omitted.has(part))
    // Keep image-only messages and tool results valid, without losing call IDs.
    if (!item[key].length) item[key] = [{ type: 'input_text', text: '[Image resource unavailable in this request. Continue with the remaining context.]' }]
  }
}

async function decodeInlineImage(imageUrl, signal) {
  const match = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/\s]*={0,2})$/i.exec(imageUrl)
  if (!match) return null
  const sharp = require('sharp')
  const bytes = Buffer.from(match[2], 'base64')
  const image = sharp(bytes, { failOn: 'warning' })
  const metadata = await image.metadata()
  const format = match[1].toLowerCase().replace('jpg', 'jpeg')
  if (metadata.format !== format || metadata.pages > 1 || !metadata.width || !metadata.height) return null
  // libvips may expose APNG as a single PNG. Inspect the animation control chunk.
  if (format === 'png') {
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(offset)
      if (size > bytes.length - offset - 12) break
      if (bytes.toString('ascii', offset + 4, offset + 8) === 'acTL' && size >= 8 && bytes.readUInt32BE(offset + 8) > 1) return null
      offset += size + 12
    }
  }
  signal?.throwIfAborted()
  // Metadata alone can succeed on truncated pixel data. Decode before sending.
  await image.stats()
  signal?.throwIfAborted()
  return { original: bytes, metadata }
}

async function smallerInlineImage(imageUrl, source, targetBytes, signal) {
  const sharp = require('sharp')
  const { original, metadata } = source
  let best = imageUrl
  const encode = async (options, edge) => {
    signal?.throwIfAborted()
    let image = sharp(original).rotate()
    if (edge) image = image.resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    const bytes = await image.webp(options).toBuffer()
    signal?.throwIfAborted()
    const next = `data:image/webp;base64,${bytes.toString('base64')}`
    if (next.length < best.length) best = next
  }
  // Preserve all pixels when re-encoding alone is enough.
  // WebP cannot encode either dimension above 16383, but wide canvas
  // exports are valid images and can still use the resizing path below.
  if (metadata.width <= 16383 && metadata.height <= 16383) {
    await encode({ lossless: true })
  }
  if (best.length <= targetBytes) return best
  let edge = Math.min(3072, Math.max(metadata.width, metadata.height))
  for (let attempt = 0; attempt < 6; attempt++) {
    await encode({ quality: Math.max(65, 90 - attempt * 5) }, edge)
    if (best.length <= targetBytes) break
    const scale = Math.min(0.85, Math.sqrt(Math.max(1, targetBytes) / best.length) * 0.9)
    edge = Math.max(64, Math.floor(edge * scale))
  }
  return best
}

async function prepareResponsesRequest(body, limit = Infinity, options = {}) {
  // Parse a request copy. Persisted history and local image files are untouched.
  // Native /responses/compact requests use this same preparation, so an image
  // cannot prevent the model from receiving the history it needs to compact.
  options.signal?.throwIfAborted()
  const request = JSON.parse(body.toString('utf8'))
  const archivedText = archiveLongTextHistory(request, options.contextFilesDir, options.signal)
  const archived = archiveInlineImages(request, options.contextFilesDir, options.signal)
  if (options.contextFilesDir) options = { ...options, preserveLatestImageBatch: true }
  if (archived.changed || archivedText.changed) body = Buffer.from(JSON.stringify(request))
  const protectedImages = options.preserveLatestImageBatch
    ? currentObservationImages(request) : imageHistory(request).protectedImages
  if (Number.isFinite(options.maxImageBytes)) {
    // Count the serialized image parts, including Base64. Ordinary text history
    // remains under native token compaction rather than a new fixed byte cap.
    let imageBytes = 0
    for (const item of Array.isArray(request.input) ? request.input : []) {
      for (const part of imageParts(item).parts) {
        if (isInlineToolImage(part)) imageBytes += Buffer.byteLength(JSON.stringify(part))
      }
    }
    limit = Math.min(limit, Buffer.byteLength(JSON.stringify(request)) - imageBytes + options.maxImageBytes)
  }
  const groups = new Map()
  for (const item of Array.isArray(request.input) ? request.input : []) {
    const { parts } = imageParts(item)
    for (const part of parts) {
      if (part?.type !== 'input_image' || typeof part.image_url !== 'string' || !part.image_url.startsWith('data:')) continue
      if (!groups.has(part.image_url)) groups.set(part.image_url, [])
      groups.get(part.image_url).push(part)
    }
  }
  const sources = new Map()
  let removedImages = archived.removedImages
  let omittedUserImages = archived.omittedUserImages
  let omittedToolImages = archived.omittedToolImages
  const finish = result => ({
    ...result, removedImages: removedImages + result.removedImages,
    omittedUserImages: omittedUserImages + result.omittedUserImages,
    omittedToolImages: omittedToolImages + result.omittedToolImages,
    referencedUserImages: archived.omittedUserImages,
    referencedToolImages: archived.omittedToolImages,
    referencedTextParts: archivedText.referencedTextParts,
  })
  const omitResources = parts => {
    const removable = new Set(parts.filter(part => !options.preserveLatestImages || !protectedImages.has(part)))
    if (options.preserveLatestImages) {
      for (const item of Array.isArray(request.input) ? request.input : []) {
        const { key, parts: content } = imageParts(item)
        if (!key) continue
        for (let index = 0; index < content.length; index++) {
          if (!removable.has(content[index])) continue
          const isTool = item.type === 'function_call_output'
          item[key][index] = historyImageNotice(isTool)
          if (isTool) omittedToolImages++
          else omittedUserImages++
        }
      }
    } else omitImageParts(request, removable)
    removedImages += removable.size
    return parts.filter(part => !removable.has(part))
  }
  for (const [url, parts] of groups) {
    options.signal?.throwIfAborted()
    let source
    try { source = await decodeInlineImage(url, options.signal) } catch {
      options.signal?.throwIfAborted()
    }
    if (source) sources.set(url, source)
    else {
      omitImageParts(request, new Set(parts))
      removedImages += parts.length
      groups.delete(url)
    }
  }
  const sanitized = removedImages ? Buffer.from(JSON.stringify(request)) : body
  try {
    const result = fitResponsesRequest(sanitized, limit, options)
    return finish(result)
  } catch (error) {
    if (!(error instanceof RequestBodyTooLargeError)) throw error
  }
  let bytes = Buffer.byteLength(JSON.stringify(request))
  const images = [...groups.entries()].sort(([a], [b]) => b.length - a.length)
  const imageCount = images.reduce((count, [, parts]) => count + parts.length, 0)
  const imageBytes = images.reduce((count, [url, parts]) => count + url.length * parts.length, 0)
  const available = limit - (bytes - imageBytes)
  if (available > 0 && imageCount) {
    const targetBytes = Math.floor(available * 0.95 / imageCount)
    for (const [url, parts] of images) {
      options.signal?.throwIfAborted()
      if (bytes <= limit) break
      if (url.length <= targetBytes) continue
      let next
      try {
        next = await smallerInlineImage(url, sources.get(url), targetBytes, options.signal)
      } catch (error) {
        options.signal?.throwIfAborted()
        const remaining = omitResources(parts)
        bytes = Buffer.byteLength(JSON.stringify(request))
        if (!remaining.length) groups.delete(url)
        else groups.set(url, remaining)
        continue
      }
      if (next.length >= url.length) continue
      for (const part of parts) part.image_url = next
      bytes -= (url.length - next.length) * parts.length
    }
  }
  options.signal?.throwIfAborted()
  let candidate = Buffer.from(JSON.stringify(request))
  // Omit eligible older resources if encoding cannot fit them. Production
  // requests retain usable latest references and fail explicitly if necessary.
  // Sort by the current footprint: a large source may have compressed to a
  // tiny image, while a smaller source that resisted compression stays large.
  const remainingImages = [...groups.values()].sort((a, b) =>
    b[0].image_url.length * b.length - a[0].image_url.length * a.length)
  for (const parts of remainingImages) {
    try {
      const result = fitResponsesRequest(candidate, limit, options)
      return finish(result)
    } catch (error) {
      if (!(error instanceof RequestBodyTooLargeError)) throw error
    }
    omitResources(parts)
    candidate = Buffer.from(JSON.stringify(request))
  }
  const result = fitResponsesRequest(candidate, limit, options)
  return finish(result)
}

module.exports = { DEFAULT_IMAGE_HISTORY_BYTES, RequestBodyTooLargeError, fitResponsesRequest, prepareResponsesRequest, archiveLongTextHistory, currentObservationImages, localImageReference, contextContentKey }
