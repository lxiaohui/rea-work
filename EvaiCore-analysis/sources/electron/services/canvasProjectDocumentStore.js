const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { encodeJsonChunks, createJsonDecoder, createJsonScanner } = require('../../common/canvasJsonStream')
const CHUNK_BYTES = 256 * 1024
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/
const REQUEST = /^media-request:[a-f0-9]{64}$/
function error(code, message) { return Object.assign(new Error(message), { code }) }
function syncDirectory(directory) { let fd; try { fd = fs.openSync(directory, 'r'); fs.fsyncSync(fd) } catch {} finally { if (fd !== undefined) fs.closeSync(fd) } }
function writeAll(fd, value) {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value
  let offset = 0
  while (offset < bytes.length) { const count = fs.writeSync(fd, bytes, offset, bytes.length - offset); if (!count) throw error('IO', 'Unable to write canvas document chunk'); offset += count }
}
function closeField(state, field) {
  if (state[field] === undefined) return
  try { fs.closeSync(state[field]) } catch (failure) { if (failure.code !== 'EBADF') throw failure }
  state[field] = undefined
}

class CanvasProjectDocumentStore {
  constructor(repository) {
    this.repository = repository; this.writes = new Map(); this.reads = new Map(); this.cleaned = new Set()
  }
  watchTransfers() {
    if (this.expiration) return
    this.expiration = setInterval(() => {
      const expired = Date.now() - 15 * 60 * 1000
      for (const [sessionId, state] of this.writes) if (state.touched < expired) try { this.abort({ sessionId }) } catch { /* Retry cleanup on the next idle sweep. */ }
      for (const [sessionId, state] of this.reads) if (state.touched < expired) try { this.endRead({ sessionId }) } catch { /* A locked descriptor must not terminate the repository worker. */ }
    }, 60000)
    this.expiration.unref()
  }
  unwatchTransfers() { if (!this.active && this.expiration) { clearInterval(this.expiration); this.expiration = undefined } }
  get active() { return this.writes.size + this.reads.size }
  file(header) {
    if (!/^[a-f0-9]{64}$/.test(header.documentRef?.hash || '')) throw error('VERIFY', 'Invalid canvas document reference')
    return path.join(this.repository.projectDir(header.projectId), 'documents', `${header.documentRef.hash}.json`)
  }
  isHeader(value) { return value?.version === 2 && value?.format === 'canvas-stream' && value?.documentRef }
  cleanup(projectId, header) {
    const directory = path.join(this.repository.projectDir(projectId), 'documents')
    if (!fs.existsSync(directory)) return
    const keep = new Set([header?.documentRef?.hash])
    for (const state of this.reads.values()) if (state.header.projectId === projectId) keep.add(state.header.documentRef.hash)
    const staging = new Set([...this.writes.values()].map(state => path.basename(state.temporary)))
    // Unresolved legacy transactions may hold snapshot headers in their sidecars.
    // Defer immutable GC until recovery has resolved those references.
    let unresolved = false
    try { const journal = this.repository.assetTransactions || this.repository.readJson(this.repository.assetTransactionsPath); unresolved = Object.keys(journal?.transactions || {}).length > 0 } catch { unresolved = true }
    for (const name of fs.readdirSync(directory)) {
      const match = /^([a-f0-9]{64})\.(json|refs)$/.exec(name)
      const abandoned = name.startsWith('.staging-') && !staging.has(name.replace(/\.refs$/, ''))
      if (abandoned || match && !unresolved && !keep.has(match[1])) try { fs.rmSync(path.join(directory, name), { force: true }) } catch {}
    }
    this.cleaned.add(projectId)
  }
  *references(header) {
    const filename = this.file(header).replace(/\.json$/, '.refs')
    const fd = fs.openSync(filename, 'r'), buffer = Buffer.allocUnsafe(65536)
    let text = ''
    try {
      let count
      while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        text += buffer.toString('utf8', 0, count)
        let end
        while ((end = text.indexOf('\n')) !== -1) { const line = text.slice(0, end); text = text.slice(end + 1); if (line) yield JSON.parse(line) }
        if (text.length > 4096) throw error('VERIFY', 'Invalid canvas reference index')
      }
      if (text) throw error('VERIFY', 'Incomplete canvas reference index')
    } finally { fs.closeSync(fd) }
  }
  createWriter({ projectId, revision, create, name, createdAt, updatedAt, thumbnail, migration = false } = {}) {
    const repository = this.repository, directory = repository.projectDir(projectId)
    if ([...this.writes.values()].some(write => write.projectId === projectId)) throw error('BUSY', 'Canvas project is already being saved')
    let previous
    if (migration) previous = { revision: 0 }
    else if (create) { if (fs.existsSync(repository.projectFile(projectId))) throw error('CONFLICT', 'Project already exists') }
    else {
      previous = repository.readProjectEnvelope(projectId)
      if (revision !== undefined && revision !== null && Number(revision) !== previous.revision) throw error('CONFLICT', 'Project revision conflict')
    }
    if (!this.cleaned.has(projectId)) this.cleanup(projectId, previous)
    fs.mkdirSync(path.join(directory, 'documents'), { recursive: true })
    const sessionId = crypto.randomUUID(), temporary = path.join(directory, 'documents', `.staging-${sessionId}`)
    const state = { sessionId, projectId, previous, create: Boolean(create), sequence: 0, bytes: 0, touched: Date.now(),
      temporary, fd: undefined, refsFd: undefined, digest: crypto.createHash('sha256'),
      name: typeof name === 'string' ? name : previous?.name, createdAt, updatedAt, thumbnail,
      title: undefined, migration, envelope: false, nodeCount: 0, preview: { imageCount: 0, textCount: 0 }, taskIds: new Set(), stringTail: '', rootObject: false }
    try {
      state.fd = fs.openSync(temporary, 'wx')
      state.refsFd = fs.openSync(`${temporary}.refs`, 'wx')
      const addReference = record => writeAll(state.refsFd, `${JSON.stringify(record)}\n`)
      state.scanner = createJsonScanner({
        onStringFragment: text => {
          const combined = state.stringTail + text
          for (const match of combined.matchAll(/media-request:[a-f0-9]{64}/g)) addReference({ kind: 'request', key: match[0] })
          state.stringTail = combined.slice(-78)
        },
        onToken: token => {
          if (token.key) return
          if (migration && token.path.length === 1 && token.path[0] === 'document' && token.start) state.envelope = true
          if (migration && token.path.length === 1 && ['revision', 'name', 'createdAt', 'updatedAt', 'thumbnail'].includes(token.path[0]) && !token.start && !token.end) state[token.path[0] === 'revision' ? 'legacyRevision' : token.path[0]] = token.value
          const p = state.envelope && token.path[0] === 'document' ? token.path.slice(1) : token.path
          state.stringTail = ''
          if (p.length === 0 && token.start) state.rootObject = token.token === 0
          if (p.length === 1 && p[0] === 'title' && typeof token.value === 'string') state.title = token.value.slice(0, 200)
          if (p.length === 2 && p[0] === 'nodes' && token.start) state.nodeCount++
          if (p.length === 3 && p[0] === 'nodes' && p[2] === 'type') {
            if (token.value === 'image') state.preview.imageCount++
            if (token.value === 'text') state.preview.textCount++
          }
          if (typeof token.value !== 'string') return
          const field = p.at(-1), value = token.value
          if (field === 'taskId') {
            for (const owners of repository.pendingMediaRequests.values()) if (owners.has(value) || owners.has(`diagnostic-${value}`)) { state.taskIds.add(value); break }
          }
          if (field === 'storageKey') {
            const key = value.trim()
            if (!key) return
            if (!KEY.test(key)) throw error('VALIDATION', 'Invalid canvas asset reference')
            addReference({ kind: 'asset', key, declared: true })
            if (!state.preview.imageStorageKey && key.startsWith('image:')) state.preview.imageStorageKey = key
          } else if (KEY.test(value) && value.includes(':') && !REQUEST.test(value)) addReference({ kind: 'asset', key: value })
          if ((field === 'requestStorageKey' || field === 'errorStorageKey') && REQUEST.test(value)) addReference({ kind: 'request', key: value })
        },
      })
      this.writes.set(sessionId, state)
      this.watchTransfers()
      return { sessionId, chunkBytes: CHUNK_BYTES }
    } catch (failure) {
      this.writes.set(sessionId, state)
      this.watchTransfers()
      try { this.abort({ sessionId }) } catch {}
      throw failure
    }
  }
  append({ sessionId, sequence, bytes } = {}) {
    const state = this.writes.get(sessionId)
    if (!state) throw error('NOT_FOUND', 'Canvas save session expired; retry saving the project')
    state.touched = Date.now()
    if (sequence !== state.sequence) throw error('CONFLICT', 'Canvas chunk sequence mismatch')
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > CHUNK_BYTES) throw error('VALIDATION', 'Invalid canvas document chunk')
    state.scanner.write(bytes)
    writeAll(state.fd, bytes); state.digest.update(bytes); state.bytes += bytes.byteLength; state.sequence++
    return { sequence: state.sequence }
  }
  commit({ sessionId } = {}) {
    const state = this.writes.get(sessionId), repository = this.repository
    if (!state) throw error('NOT_FOUND', 'Canvas save session expired; retry saving the project')
    state.scanner.end()
    if (!state.rootObject) throw error('VALIDATION', 'Canvas document must be an object')
    if (state.create && fs.existsSync(repository.projectFile(state.projectId))) throw error('CONFLICT', 'Project already exists')
    const current = state.migration ? state.previous : state.create ? null : repository.readProjectEnvelope(state.projectId)
    if (current && current.revision !== state.previous.revision) throw error('CONFLICT', 'Project revision conflict')
    fs.fsyncSync(state.fd); fs.fsyncSync(state.refsFd); closeField(state, 'fd'); closeField(state, 'refsFd')
    const hash = state.digest.digest('hex'), destination = path.join(path.dirname(state.temporary), `${hash}.json`)
    if (!fs.existsSync(destination)) fs.renameSync(state.temporary, destination); else fs.rmSync(state.temporary)
    if (!fs.existsSync(destination.replace(/\.json$/, '.refs'))) fs.renameSync(`${state.temporary}.refs`, destination.replace(/\.json$/, '.refs')); else fs.rmSync(`${state.temporary}.refs`)
    syncDirectory(path.dirname(destination))
    const timestamp = Date.now(), name = (state.title?.trim() || (typeof state.name === 'string' ? state.name.trim() : '') || 'Untitled canvas').slice(0, 200)
    const header = { version: 2, format: 'canvas-stream', projectId: state.projectId, revision: state.migration ? state.legacyRevision || 0 : state.create ? 0 : current.revision + 1,
      name, createdAt: current?.createdAt || state.createdAt || timestamp, updatedAt: state.updatedAt || timestamp,
      thumbnail: state.thumbnail || current?.thumbnail || null, documentRef: { hash, bytes: state.bytes, ...(state.envelope ? { envelope: true } : {}) },
      nodeCount: state.nodeCount, preview: state.preview }
    const assetIndex = repository.loadAssetIndex(), verified = new Set()
    for (const reference of this.references(header)) {
      if (reference.kind !== 'asset' || !reference.declared || verified.has(reference.key)) continue
      const metadata = assetIndex.assets[reference.key]
      if (!metadata) throw error('NOT_FOUND', `Asset not found: ${reference.key}`)
      const stat = fs.statSync(repository.resolveAssetPath(reference.key, metadata))
      if (!stat.isFile() || metadata.size !== undefined && stat.size !== Number(metadata.size)) throw error('VERIFY', `Asset file is incomplete: ${reference.key}`)
      // Verification cache is only a performance hint; never grows with a document.
      if (verified.size >= 512) verified.clear(); verified.add(reference.key)
    }
    if (current && !state.migration) repository.collectProjectAssetKeys(current, new Set(Object.keys(assetIndex.assets)), repository.sessionRetainedAssetKeys)
    const index = repository.loadIndex()
    repository.atomicWrite(repository.projectFile(state.projectId), JSON.stringify(header))
    syncDirectory(repository.projectDir(state.projectId))
    this.writes.delete(sessionId)
    this.unwatchTransfers()
    for (const reference of this.references(header)) {
      if (reference.kind !== 'request') continue
      const owners = repository.pendingMediaRequests.get(reference.key)
      if (!owners) continue
      for (const owner of owners) if (owner === 'canvas-archive-import' || state.taskIds.has(owner) || owner.startsWith('diagnostic-') && state.taskIds.has(owner.slice(11))) owners.delete(owner)
      if (!owners.size) repository.pendingMediaRequests.delete(reference.key)
    }
    const summary = repository.summaryFromEnvelope(header, state.projectId), position = index.projects.findIndex(project => project.projectId === state.projectId)
    if (position === -1) index.projects.push(summary); else index.projects[position] = summary
    const errors = []; try { repository.persistIndex() } catch (failure) { errors.push({ code: 'IO', message: failure.message }) }
    this.cleanup(state.projectId, header)
    return { ...summary, errors }
  }
  abort({ sessionId } = {}) {
    const state = this.writes.get(sessionId)
    if (!state) return
    let failure
    for (const field of ['fd', 'refsFd']) try { closeField(state, field) } catch (error) { failure ||= error }
    for (const file of [state.temporary, `${state.temporary}.refs`]) try { fs.rmSync(file, { force: true }) } catch (error) { failure ||= error }
    if (state.fd === undefined && state.refsFd === undefined) this.writes.delete(sessionId)
    this.unwatchTransfers()
    if (failure) throw failure
  }
  materialize(header) {
    const fd = fs.openSync(this.file(header), 'r'), bytes = Buffer.allocUnsafe(CHUNK_BYTES), parser = createJsonDecoder()
    try { let count; while ((count = fs.readSync(fd, bytes, 0, bytes.length, null)) > 0) parser.write(bytes.subarray(0, count)); const value = parser.end(); const document = header.documentRef.envelope ? value.document || value : value; return header.documentTitleOverride ? { ...document, title: header.documentTitleOverride } : document } finally { fs.closeSync(fd) }
  }
  beginRead({ projectId } = {}) {
    let header
    const source = this.repository.projectFile(projectId)
    let stat
    try { stat = fs.statSync(source) } catch (failure) { if (failure.code === 'ENOENT') throw error('NOT_FOUND', `Project not found: ${projectId}`); throw failure }
    if (stat.size <= 16384) { try { header = this.repository.readProjectEnvelope(projectId) } catch (failure) { if (failure.code !== 'DOCUMENT_TOO_LARGE') throw failure } }
    if (!this.isHeader(header)) header = this.upgradeLegacy(projectId)
    if (!this.cleaned.has(projectId)) this.cleanup(projectId, header)
    const sessionId = crypto.randomUUID(), fd = fs.openSync(this.file(header), 'r')
    this.reads.set(sessionId, { fd, header, position: 0, touched: Date.now(), digest: crypto.createHash('sha256') })
    this.watchTransfers()
    return { sessionId, header, summary: this.repository.summaryFromEnvelope(header, projectId), chunkBytes: CHUNK_BYTES }
  }
  read({ sessionId, offset } = {}) {
    const state = this.reads.get(sessionId)
    if (!state) throw error('NOT_FOUND', 'Canvas read session expired; reopen the project')
    state.touched = Date.now()
    if (offset !== state.position) throw error('CONFLICT', 'Canvas read offset mismatch')
    const bytes = Buffer.allocUnsafe(CHUNK_BYTES), count = fs.readSync(state.fd, bytes, 0, bytes.length, state.position)
    state.position += count; state.digest.update(bytes.subarray(0, count))
    const done = count === 0
    if (done) { if (state.digest.digest('hex') !== state.header.documentRef.hash) { this.endRead({ sessionId }); throw error('VERIFY', 'Canvas document checksum mismatch') } this.endRead({ sessionId }) }
    return { bytes: Uint8Array.from(bytes.subarray(0, count)), offset: state.position, done }
  }
  endRead({ sessionId } = {}) { const state = this.reads.get(sessionId); if (state) { closeField(state, 'fd'); this.reads.delete(sessionId); this.unwatchTransfers() } }
  dispose() {
    clearInterval(this.expiration)
    let failure
    for (const sessionId of this.writes.keys()) try { this.abort({ sessionId }) } catch (error) { failure ||= error }
    for (const sessionId of this.reads.keys()) try { this.endRead({ sessionId }) } catch (error) { failure ||= error }
    if (failure) throw failure
  }

  upgradeLegacy(projectId) {
    const repository = this.repository, sourceFile = repository.projectFile(projectId), original = fs.statSync(sourceFile)
    const { sessionId } = this.createWriter({ projectId, migration: true }), state = this.writes.get(sessionId)
    let fd = fs.openSync(sourceFile, 'r'); const bytes = Buffer.allocUnsafe(65536)
    let chunk, chunkStart = 0, cursor = 0, sequence = 0, capture, requestKey
    const requestOverrides = new Map()
    const appendDocument = data => { if (data.length) this.append({ sessionId, sequence: sequence++, bytes: data }) }
    const appendCaptured = data => {
      if (!data.length) return
      if (!capture) appendDocument(data)
      else if (capture.kind === 'object') {
        const decoded = capture.decoder.decode(data, { stream: true })
        if (decoded) repository.mediaRequests.append(capture.target, JSON.stringify(decoded).slice(1, -1))
      }
    }
    const through = offset => { if (offset > cursor) { appendCaptured(chunk.subarray(cursor - chunkStart, offset - chunkStart)); cursor = offset } }
    const diagnostic = p => {
      const suffix = p.slice(p.indexOf('comfyuiWorkflow') + 1)
      return p.includes('comfyuiWorkflow') && (suffix.length === 2 && suffix[0] === 'runtime' && ['officialHistory', 'officialValidation'].includes(suffix[1]) || suffix.length === 3 && suffix[0] === 'runtime' && suffix[1] === 'error' && suffix[2] === 'details')
    }
    const beginCapture = (kind, token) => {
      through(token.offset)
      const target = repository.mediaRequests.begin(); repository.mediaRequests.append(target, '"')
      capture = { kind, target, path: token.path, decoder: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }), preview: '' }
    }
    const finishCapture = offset => {
      through(offset)
      const target = capture.target
      if (capture.kind === 'object') { const tail = capture.decoder.decode(); if (tail) repository.mediaRequests.append(target, JSON.stringify(tail).slice(1, -1)) }
      repository.mediaRequests.append(target, '"'); const key = repository.mediaRequests.finish(target)
      const replacement = capture.kind === 'request' ? key : { ...(capture.preview ? { exception_message: capture.preview } : {}), errorDetails: `[full diagnostic: ${key}]`, diagnosticReference: { taskId: 'legacy-comfy-diagnostic', errorStorageKey: key } }
      if (capture.kind === 'request') requestOverrides.set(JSON.stringify(capture.path.slice(0, -1)), key)
      capture = undefined
      appendDocument(Buffer.from(JSON.stringify(replacement)))
    }
    const parser = createJsonScanner({
      onStringStart: token => {
        if (capture) return
        if (requestKey && token.path.length === requestKey.length && token.path.every((part, index) => part === requestKey[index])) beginCapture('request', token)
        else if (diagnostic(token.path)) beginCapture('string', token)
      },
      onStringFragment: (text, p) => {
        if (capture && capture.kind !== 'object' && p.length === capture.path.length) repository.mediaRequests.append(capture.target, JSON.stringify(text).slice(1, -1))
      },
      onToken: token => {
        if (token.key) {
          if (!capture && token.value === 'serializedRequest' && token.path.includes('mediaTasks')) {
            through(token.offset); appendDocument(Buffer.from('"requestStorageKey"')); cursor = token.endOffset; requestKey = token.path
          }
          return
        }
        if (requestKey && token.path.length === requestKey.length && token.path.every((part, index) => part === requestKey[index]) && token.token !== 9) throw error('VALIDATION', 'Legacy serialized request must be a string; original project is preserved')
        if (!capture && token.end && token.token === 1) {
          const pathKey = JSON.stringify(token.path), key = requestOverrides.get(pathKey)
          if (key) {
            through(token.offset)
            appendDocument(Buffer.from(`,"requestStorageKey":${JSON.stringify(key)}`))
            requestOverrides.delete(pathKey)
          }
        }
        if (!capture && token.start && diagnostic(token.path)) beginCapture('object', token)
        if (capture?.kind === 'object' && token.path.at(-1) === 'exception_message' && typeof token.value === 'string') capture.preview = token.value.slice(0, 2048)
        if (capture?.kind === 'object' && token.end && token.path.length === capture.path.length) finishCapture(token.offset + 1)
        else if (capture && capture.kind !== 'object' && token.token === 9 && token.path.length === capture.path.length) { finishCapture(token.endOffset); requestKey = undefined }
      },
    })
    try {
      let count
      while ((count = fs.readSync(fd, bytes, 0, bytes.length, null)) > 0) {
        chunk = bytes.subarray(0, count); parser.write(chunk); through(chunkStart + count); chunkStart += count
      }
      parser.end()
      if (capture) throw error('VERIFY', 'Incomplete legacy diagnostic')
      const latest = fs.statSync(sourceFile)
      if (latest.size !== original.size || latest.mtimeMs !== original.mtimeMs) throw error('CONFLICT', 'Legacy canvas changed while restoring')
      // Preserve the exact original until the new small header is durable.
      const backup = `${sourceFile}.legacy-stream-${crypto.randomUUID()}`
      fs.copyFileSync(sourceFile, backup)
      fs.closeSync(fd); fd = undefined
      const summary = this.commit({ sessionId })
      return JSON.parse(fs.readFileSync(repository.projectFile(summary.projectId), 'utf8'))
    } catch (failure) { if (capture?.target) repository.mediaRequests.discard(capture.target); this.abort({ sessionId }); throw failure }
    finally { if (fd !== undefined) fs.closeSync(fd) }
  }
}
module.exports = { CanvasProjectDocumentStore, CHUNK_BYTES }
