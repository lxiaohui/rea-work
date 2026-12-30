const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { setTimeout: delay } = require('timers/promises')
const { generateChunkManifest } = require('../services/chunkManifest')

function availableDiskBytes(directory) {
  try {
    if (typeof fs.statfsSync !== 'function') return null
    const stat = fs.statfsSync(directory)
    return Number(stat.bavail || 0) * Number(stat.bsize || stat.frsize || 0)
  } catch {
    return null
  }
}
async function availableDiskBytesAsync(directory) {
  try {
    if (typeof fs.promises.statfs !== 'function') return null
    const stat = await fs.promises.statfs(directory)
    return Number(stat.bavail || 0) * Number(stat.bsize || stat.frsize || 0)
  } catch { return null }
}
const { EventEmitter } = require('events')
const got = require('got')
const { statusForPhase, toTaskSnapshot } = require('../services/taskProtocol')

const DEFAULT_BASE_URL = 'https://www.modelscope.cn'
const API_PREFIX = '/api/v1'
const MODELSCOPE_USER_AGENT = 'evai-modelscope/2.0.7'
const FOLDER_MANIFEST_NAME = '.modelscope-folder-manifest.json'
const FOLDER_RECOVERY_NAME = '.modelscope-recovery.json'
const RESERVED_FOLDER_METADATA_NAMES = new Set([FOLDER_MANIFEST_NAME, FOLDER_RECOVERY_NAME])

function isReservedFolderUploadFile(fileName) {
  const name = String(fileName || '')
  return RESERVED_FOLDER_METADATA_NAMES.has(name)
    || name.endsWith('.part')
    || name.endsWith('.part.meta.json')
    || name.endsWith('.meta.json')
}

class ModelScopeError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'ModelScopeError'
    this.code = code
    this.details = details
  }
}

function isRetryableDownloadError(error) {
  if (error?.name === 'AbortError' || error?.code === 'CANCELLED') return false
  const status = Number(error?.response?.statusCode || error?.response?.status || error?.details?.statusCode)
  if (status >= 400) return status === 408 || status === 429 || (status >= 500 && status <= 599)
  if (error instanceof ModelScopeError) return error.code === 'NETWORK'
  if (error?.code) {
    return ['ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'ENETRESET',
      'ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)
  }
  return error?.name === 'TimeoutError'
    || /server aborted pending request|Download stalled:/.test(String(error?.message || ''))
}

function normalizeRepoType(value) {
  const type = String(value || 'model').trim().toLowerCase()
  if (type === 'model' || type === 'models') return 'model'
  if (type === 'dataset' || type === 'datasets') return 'dataset'
  throw new ModelScopeError('VALIDATION', 'repoType must be model or dataset')
}

function validateRepoId(value) {
  const id = String(value || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(id)) {
    throw new ModelScopeError('VALIDATION', 'Invalid repoId')
  }
  return id
}

function validateRevision(value = 'master') {
  const revision = String(value || 'master').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(revision) || revision.includes('..')) {
    throw new ModelScopeError('VALIDATION', 'Invalid revision')
  }
  return revision
}

function validateRepoPath(value, { allowEmpty = false } = {}) {
  const filePath = String(value || '').trim().replace(/\\/g, '/')
  if (!filePath && allowEmpty) return ''
  if (!filePath || filePath.startsWith('/') || filePath.split('/').some((part) => !part || part === '..')) {
    throw new ModelScopeError('VALIDATION', 'Invalid file path')
  }
  return filePath
}

function pluralResource(type) {
  return type === 'dataset' ? 'datasets' : 'models'
}

function encodeRepoId(id) {
  return id.split('/').map((part) => encodeURIComponent(part)).join('/')
}

function isTrustedModelScopeUrl(rawUrl, baseUrl) {
  try {
    const target = new URL(rawUrl); const base = new URL(baseUrl)
    const trustedHosts = new Set([
      base.hostname.toLowerCase(),
      'modelscope.cn',
      'www.modelscope.cn',
      'api.modelscope.cn',
      'lfs.modelscope.cn',
      'modelscope.com',
      'www.modelscope.com',
      'api.modelscope.com',
      'lfs.modelscope.com',
    ])
    return target.protocol === 'https:' && trustedHosts.has(target.hostname.toLowerCase())
  } catch { return false }
}

function parseModelScopeModelUrl(rawUrl) {
  let url
  try { url = new URL(String(rawUrl || '').trim()) }
  catch { throw new ModelScopeError('VALIDATION', 'Invalid ModelScope URL') }
  const hostname = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || (!hostname.endsWith('.modelscope.cn') && hostname !== 'modelscope.cn' && !hostname.endsWith('.modelscope.com') && hostname !== 'modelscope.com')) {
    throw new ModelScopeError('VALIDATION', 'URL must point to ModelScope')
  }
  const segments = url.pathname.split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part) } catch { throw new ModelScopeError('VALIDATION', 'Invalid ModelScope URL path') }
  })
  if (segments[0] !== 'models' || !segments[1] || !segments[2]) {
    throw new ModelScopeError('VALIDATION', 'URL must point to a ModelScope model repository')
  }
  const repoId = validateRepoId(`${segments[1]}/${segments[2]}`)
  const tail = segments.slice(3)
  if (!tail.length || (tail.length === 1 && ['files', 'summary'].includes(tail[0]))) {
    return { kind: 'repository', repoType: 'model', repoId, revision: validateRevision(url.searchParams.get('Revision') || url.searchParams.get('revision') || 'master') }
  }
  let revision
  let fileParts
  if (tail[0] === 'file' && tail[1] === 'view') {
    revision = tail[2]
    fileParts = tail.slice(3)
  } else if (tail[0] === 'resolve') {
    revision = tail[1]
    fileParts = tail.slice(2)
  } else {
    throw new ModelScopeError('VALIDATION', 'Unsupported ModelScope model URL')
  }
  if (!revision || !fileParts.length) throw new ModelScopeError('VALIDATION', 'ModelScope file URL is incomplete')
  return {
    kind: 'file',
    repoType: 'model',
    repoId,
    revision: validateRevision(revision),
    filePath: validateRepoPath(fileParts.join('/')),
  }
}

function repositoryFileRows(data) {
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.Files)) return data.Files
  if (Array.isArray(data?.files)) return data.files
  return []
}

function sameUploadFile(left, right) {
  return left.size === right.size && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs && left.dev === right.dev && left.ino === right.ino
}

function isRepositoryFileEntry(row) {
  if (!row || typeof row !== 'object') return false
  const type = String(row.Type ?? row.type ?? '').toLowerCase()
  return !type || type === 'blob' || type === 'file'
}

function repositoryEntryPath(row) {
  return String(row?.Path ?? row?.path ?? row?.FilePath ?? row?.filePath ?? '').trim().replace(/\\/g, '/')
}

function isEntryWithinPath(row, sourcePath) {
  const filePath = repositoryEntryPath(row)
  return isRepositoryFileEntry(row) && Boolean(filePath)
    && (!sourcePath || filePath === sourcePath || filePath.startsWith(`${sourcePath}/`))
}

function filterRepositoryResponse(data, sourcePath) {
  const matches = repositoryFileRows(data).filter((row) => {
    const filePath = repositoryEntryPath(row)
    return Boolean(filePath) && (filePath === sourcePath || filePath.startsWith(`${sourcePath}/`))
  })
  if (Array.isArray(data)) return matches
  if (Array.isArray(data?.Files)) return { ...data, Files: matches }
  if (Array.isArray(data?.files)) return { ...data, files: matches }
  return data
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new ModelScopeError('CANCELLED', '任务已取消')
}

function verifiedRepositoryFile(row) {
  if (!isRepositoryFileEntry(row)) return null
  let filePath
  try { filePath = validateRepoPath(repositoryEntryPath(row)) } catch { return null }
  const sizeBytes = Number(row.Size ?? row.size)
  const sha256 = String(row.Sha256 ?? row.sha256 ?? '').trim().toLowerCase()
  if (!filePath || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || !/^[a-f0-9]{64}$/.test(sha256)) return null
  return { filePath, filename: path.posix.basename(filePath), sizeBytes, sha256 }
}

function canonicalFolderFiles(files) {
  return files.map((file) => ({
    path: validateRepoPath(file.path),
    sizeBytes: Number(file.sizeBytes),
    sha256: String(file.sha256 || '').trim().toLowerCase(),
  })).sort((left, right) => left.path.localeCompare(right.path))
}

function folderDirectorySha256(files) {
  const canonical = canonicalFolderFiles(files)
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

function createFolderManifest({ repoType, repoId, revision, sourcePath = '', files }) {
  const canonical = canonicalFolderFiles(files)
  if (canonical.some((file) => !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || !/^[a-f0-9]{64}$/.test(file.sha256))) {
    throw new ModelScopeError('VERIFY', 'Folder manifest contains invalid file metadata')
  }
  return {
    schemaVersion: 1,
    repoType: normalizeRepoType(repoType),
    repoId: validateRepoId(repoId),
    revision: validateRevision(revision || 'master'),
    sourcePath: validateRepoPath(sourcePath, { allowEmpty: true }),
    totalBytes: canonical.reduce((total, file) => total + file.sizeBytes, 0),
    directorySha256: folderDirectorySha256(canonical),
    files: canonical,
  }
}

function validateFolderManifest(raw, expected) {
  if (!raw || typeof raw !== 'object' || Number(raw.schemaVersion) !== 1 || !Array.isArray(raw.files)) {
    throw new ModelScopeError('VERIFY', 'ModelScope folder manifest is invalid')
  }
  const actual = createFolderManifest(raw)
  const expectedManifest = createFolderManifest(expected)
  if (actual.directorySha256 !== String(raw.directorySha256 || '').toLowerCase() || JSON.stringify(actual.files) !== JSON.stringify(expectedManifest.files)) {
    throw new ModelScopeError('VERIFY', 'ModelScope folder manifest does not match repository files', {
      expectedDirectorySha256: expectedManifest.directorySha256,
      actualDirectorySha256: raw.directorySha256 || actual.directorySha256,
    })
  }
  return actual
}

function assertFolderDestination(destinationRoot, destination) {
  const relative = path.relative(destinationRoot, destination)
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new ModelScopeError('VALIDATION', 'Folder destination escapes target directory')
  }
  try {
    const rootStat = fs.lstatSync(destinationRoot)
    if (rootStat.isSymbolicLink()) throw new ModelScopeError('VALIDATION', 'Folder destination contains a symbolic link')
    if (!rootStat.isDirectory()) throw new ModelScopeError('VALIDATION', 'Folder destination must be a directory')
  } catch (error) {
    if (error instanceof ModelScopeError) throw error
    if (error?.code !== 'ENOENT') throw error
  }
  const segments = relative.split(path.sep)
  let current = destinationRoot
  for (const segment of segments) {
    current = path.join(current, segment)
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new ModelScopeError('VALIDATION', 'Folder destination contains a symbolic link')
      }
    } catch (error) {
      if (error instanceof ModelScopeError) throw error
      if (error?.code !== 'ENOENT') throw error
    }
  }
}

async function renameDirectoryWithRetry(source, destination, attempts = 8) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fs.promises.rename(source, destination)
      return
    } catch (error) {
      lastError = error
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(String(error?.code || '')) || attempt === attempts - 1) throw error
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
  throw lastError
}

function parseResponseBody(body) {
  if (body === undefined || body === null || body === '') return null
  if (Buffer.isBuffer(body)) return body
  if (typeof body === 'object') return body
  try { return JSON.parse(String(body)) } catch { return String(body) }
}

function diagnosticUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ''))
    return `${url.origin}${url.pathname}`
  } catch {
    return undefined
  }
}

function tokenFingerprint(token) {
  const value = String(token || '')
  if (!value) return { present: false, length: 0 }
  return {
    present: true,
    length: value.length,
    sha256: crypto.createHash('sha256').update(value).digest('hex').slice(0, 12),
  }
}

function responseDiagnostic(error) {
  const response = parseResponseBody(error?.details?.response ?? error?.response?.body)
  return {
    statusCode: error?.details?.statusCode ?? error?.response?.statusCode ?? error?.response?.status,
    apiCode: response && typeof response === 'object' && !Buffer.isBuffer(response)
      ? response.Code ?? response.code
      : undefined,
    apiMessage: response && typeof response === 'object' && !Buffer.isBuffer(response)
      ? response.Message ?? response.message
      : undefined,
  }
}

function unwrapApiResponse(body) {
  const parsed = parseResponseBody(body)
  if (!parsed || typeof parsed !== 'object' || Buffer.isBuffer(parsed)) return parsed
  const code = parsed.Code ?? parsed.code
  const message = String(parsed.Message ?? parsed.message ?? '').toLowerCase()
  const success = parsed.Success === true || code === undefined || String(code) === '0' || String(code) === '200' || String(code).toLowerCase() === 'success' || message === 'success'
  if (!success) {
    throw new ModelScopeError('API', parsed.Message || parsed.message || `ModelScope API error (${code})`, { response: parsed })
  }
  return parsed.Data ?? parsed.data ?? parsed
}

function sanitizeError(error, fallbackUrl) {
  if (error instanceof ModelScopeError) return error
  const statusCode = error?.response?.statusCode || error?.response?.status
  const body = error?.response?.body
  let message = String(error?.message || error || 'ModelScope request failed')
  if (statusCode) message = `${message} (HTTP ${statusCode})`
  return new ModelScopeError(statusCode === 401 || statusCode === 403 ? 'AUTH' : statusCode === 404 ? 'NOT_FOUND' : 'NETWORK', message, {
    ...(diagnosticUrl(fallbackUrl) ? { url: diagnosticUrl(fallbackUrl) } : {}),
    statusCode,
    response: parseResponseBody(body),
  })
}

function normalizeDiskReservationError(error) {
  if (error instanceof ModelScopeError) return error
  const code = String(error?.code || '')
  if (code === 'DISK_SPACE_LOW' || code === 'VALIDATION' || code === 'IO') {
    return new ModelScopeError(code, String(error?.message || error), error?.details)
  }
  return error
}

class ModelScopeTokenStore {
  constructor({ filePath, safeStorage } = {}) {
    this.filePath = filePath || null
    this.safeStorage = safeStorage || null
    this.memoryToken = null
  }

  get() {
    if (this.memoryToken) return this.memoryToken
    if (!this.filePath || !fs.existsSync(this.filePath)) return null
    try {
      const raw = fs.readFileSync(this.filePath)
      if (this.safeStorage?.isEncryptionAvailable?.()) {
        this.memoryToken = this.safeStorage.decryptString(raw)
      } else {
        // Never persist plaintext when Electron encryption is unavailable.
        return null
      }
      return this.memoryToken || null
    } catch {
      return null
    }
  }

  set(token) {
    const value = String(token || '').trim()
    if (!value) throw new ModelScopeError('VALIDATION', 'Token is required')
    this.memoryToken = value
    if (!this.filePath) return { persisted: false }
    if (!this.safeStorage?.isEncryptionAvailable?.()) {
      return { persisted: false, warning: '系统安全存储不可用，Token 仅保存在当前会话' }
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const encrypted = this.safeStorage.encryptString(value)
    const temp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(temp, encrypted, { mode: 0o600 })
    fs.renameSync(temp, this.filePath)
    return { persisted: true }
  }

  clear() {
    this.memoryToken = null
    if (this.filePath) {
      try { fs.rmSync(this.filePath, { force: true }) } catch {}
    }
  }

  hasToken() { return Boolean(this.get()) }
}

class ModelScopeClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.request = options.request || ((url, requestOptions) => got(url, requestOptions))
    this.streamRequest = options.streamRequest || ((url, requestOptions) => got.stream(url, requestOptions))
    this.hashFile = options.hashFile || (async (filePath, onProgress, signal) => {
      const hash = crypto.createHash('sha256')
      const stat = await fs.promises.stat(filePath)
      let transferred = 0
      for await (const chunk of fs.createReadStream(filePath)) {
        if (signal?.aborted) throw new ModelScopeError('CANCELLED', '任务已取消')
        hash.update(chunk)
        transferred += chunk.length
        onProgress?.({ transferred, total: stat.size, percent: stat.size ? transferred / stat.size * 100 : 100 })
      }
      return hash.digest('hex')
    })
    this.tokenStore = options.tokenStore || new ModelScopeTokenStore(options.tokenStoreOptions)
    this.allowedDownloadRoots = options.allowedDownloadRoots || null
    this.allowedUploadRoots = options.allowedUploadRoots || null
    this.authorizedUploadFiles = new Map()
    this.beforeDownload = options.beforeDownload || null
    this.diskReservations = options.diskReservationLedger || null
    this.jobs = new Map()
    this.jobRetainers = new Map()
    this.jobCleanupTimers = new Map()
    this.maxConcurrentDownloads = Math.max(1, Number.isInteger(options.maxConcurrentDownloads) ? options.maxConcurrentDownloads : 5)
    this.downloadQueue = []
    this.activeDownloadCount = 0
    this.downloadJobsByDestination = new Map()
    this.commitQueues = new Map()
    this.verifiedDownloads = new Map()
    this.emitter = new EventEmitter()
    this.maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 2
    this.downloadRetryDelayMs = Number.isFinite(options.downloadRetryDelayMs)
      ? Math.max(0, options.downloadRetryDelayMs) : 1000
    this.logger = options.logger || console
  }

  _log(event, details = {}) {
    try { this.logger?.log?.('[ModelScope]', event, details) } catch {}
  }

  onProgress(listener) { this.emitter.on('progress', listener); return () => this.emitter.off('progress', listener) }
  getConfig() { return { baseUrl: this.baseUrl, authenticated: this.tokenStore.hasToken() } }
  hasActiveJobs() {
    for (const job of this.jobs.values()) {
      if (!['completed', 'failed', 'cancelled'].includes(String(job.phase || ''))) return true
    }
    return false
  }
  setToken(token) { const result = this.tokenStore.set(token); return { ...this.getConfig(), ...(result || {}) } }
  clearToken() { this.tokenStore.clear(); return this.getConfig() }

  async checkAuthentication() {
    const token = this.tokenStore.get()
    if (!token) {
      this._log('auth.check.missing', { pid: process.pid })
      return { ...this.getConfig(), authenticated: false, credentialStatus: 'missing' }
    }
    this._log('auth.check.start', { pid: process.pid, tokenFingerprint: tokenFingerprint(token) })
    try {
      await this._request(`${API_PREFIX}/login`, {
        method: 'POST',
        json: { AccessToken: token },
        skipAuth: true,
      })
      this._log('auth.check.succeeded', { pid: process.pid, tokenFingerprint: tokenFingerprint(token) })
      return { ...this.getConfig(), authenticated: true, credentialStatus: 'valid' }
    } catch (error) {
      const diagnostic = responseDiagnostic(error)
      const invalid = [400, 401, 403].includes(Number(diagnostic.statusCode)) || diagnostic.apiCode === 10010103009
      this._log('auth.check.failed', {
        pid: process.pid,
        tokenFingerprint: tokenFingerprint(token),
        ...diagnostic,
        credentialStatus: invalid ? 'invalid' : 'unavailable',
      })
      return {
        ...this.getConfig(),
        authenticated: false,
        credentialStatus: invalid ? 'invalid' : 'unavailable',
      }
    }
  }

  async login(payload = {}) {
    const token = typeof payload === 'string' ? payload.trim() : String(payload.token || '').trim()
    if (!token) throw new ModelScopeError('VALIDATION', 'token is required')
    await this._request(`${API_PREFIX}/login`, {
      method: 'POST',
      json: { AccessToken: token },
      skipAuth: true,
    })
    // The login response contains a short-lived website session token. Repository
    // and LFS APIs require the original user Access Token submitted above.
    const stored = this.tokenStore.set(token)
    this._log('login.persisted', {
      pid: process.pid,
      tokenFingerprint: tokenFingerprint(token),
      persisted: stored?.persisted !== false,
    })
    return { ...this.getConfig(), ...(stored || {}) }
  }

  _url(pathname, query) {
    const url = new URL(`${this.baseUrl}${pathname}`)
    for (const [key, value] of Object.entries(query || {})) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
    return url.toString()
  }

  async _request(pathname, options = {}) {
    const url = /^https?:\/\//i.test(pathname) ? pathname : this._url(pathname, options.query)
    const token = this.tokenStore.get()
    const headers = {
      accept: 'application/json',
      'user-agent': MODELSCOPE_USER_AGENT,
      ...(options.headers || {}),
    }
    if (isTrustedModelScopeUrl(url, this.baseUrl)) {
      headers['x-request-id'] ||= crypto.randomBytes(16).toString('hex')
      if (token && !options.skipAuth) {
        headers.authorization = `Bearer ${token}`
        headers.cookie = `m_session_id=${token}`
      }
    }
    const traceAuth = pathname.includes('/login') || pathname.includes('/info/lfs/objects/batch')
    if (traceAuth) {
      const credential = options.skipAuth ? options.json?.AccessToken : token
      this._log('request.start', {
        pid: process.pid,
        method: options.method || 'GET',
        url: diagnosticUrl(url),
        skipAuth: Boolean(options.skipAuth),
        authorizationAttached: Boolean(headers.authorization),
        cookieAttached: Boolean(headers.cookie),
        tokenFingerprint: tokenFingerprint(credential),
      })
    }
    try {
      const response = await this.request(url, {
        method: options.method || 'GET',
        headers,
        json: options.json,
        form: options.form,
        body: options.body,
        responseType: options.responseType || 'json',
        timeout: { request: options.timeout || 30000 },
        retry: { limit: this.maxRetries },
        signal: options.signal,
      })
      if (traceAuth) {
        this._log('request.succeeded', {
          pid: process.pid,
          method: options.method || 'GET',
          url: diagnosticUrl(url),
          statusCode: response?.statusCode,
        })
      }
      return unwrapApiResponse(response?.body ?? response)
    } catch (error) {
      if (options.signal?.aborted) throw new ModelScopeError('CANCELLED', '任务已取消')
      const normalized = sanitizeError(error, url)
      if (traceAuth) {
        this._log('request.failed', {
          pid: process.pid,
          method: options.method || 'GET',
          url: diagnosticUrl(url),
          ...responseDiagnostic(normalized),
        })
      }
      throw normalized
    }
  }

  repoInfo(repoType, repoId, revision) {
    const type = normalizeRepoType(repoType); const id = validateRepoId(repoId)
    return this._request(`${API_PREFIX}/${pluralResource(type)}/${encodeRepoId(id)}`, { query: { Revision: revision && validateRevision(revision) } })
  }

  repoFiles(repoType, repoId, revision = 'master', filePath = '', options = {}) {
    const type = normalizeRepoType(repoType); const id = validateRepoId(repoId)
    const root = validateRepoPath(filePath, { allowEmpty: true })
    const endpoint = type === 'dataset' ? `${API_PREFIX}/datasets/${encodeRepoId(id)}/repo/tree` : `${API_PREFIX}/${pluralResource(type)}/${encodeRepoId(id)}/repo/files`
    const query = type === 'dataset' ? { Revision: validateRevision(revision), Root: root || '/' } : { Revision: validateRevision(revision), Recursive: true, Path: root }
    return this._request(endpoint, { query, signal: options.signal }).catch((error) => {
      if (type !== 'model' || !root || error?.code !== 'NOT_FOUND') throw error
      return this._request(endpoint, {
        query: { Revision: validateRevision(revision), Recursive: true, Path: '' },
        signal: options.signal,
      }).then((data) => filterRepositoryResponse(data, root))
    })
  }

  repoRevisions(repoType, repoId) {
    const type = normalizeRepoType(repoType); const id = validateRepoId(repoId)
    return this._request(`${API_PREFIX}/${pluralResource(type)}/${encodeRepoId(id)}/revisions`)
  }

  createRepo(payload = {}) {
    const type = normalizeRepoType(payload.repoType); const name = validateRepoId(payload.repoId)
    const [owner, repoName] = name.split('/')
    const body = { Path: name, Owner: owner, Name: payload.name || repoName || name, Visibility: payload.visibility || 'public', License: payload.license, Description: payload.description }
    return this._request(`${API_PREFIX}/${pluralResource(type)}`, type === 'dataset' ? { method: 'POST', form: body } : { method: 'POST', json: body })
  }

  deleteRepo(repoType, repoId) {
    const type = normalizeRepoType(repoType); const id = validateRepoId(repoId)
    return this._request(`${API_PREFIX}/${pluralResource(type)}/${encodeRepoId(id)}`, { method: 'DELETE' })
  }

  createTag(payload = {}) {
    const type = normalizeRepoType(payload.repoType); const id = validateRepoId(payload.repoId); const tag = validateRevision(payload.tag)
    return this._request(`${API_PREFIX}/${pluralResource(type)}/${encodeRepoId(id)}/repo/tag`, { method: 'POST', json: { TagName: tag, Ref: validateRevision(payload.revision || 'master') } })
  }

  createCommit(payload = {}) {
    const type = normalizeRepoType(payload.repoType); const id = validateRepoId(payload.repoId)
    if (!payload.message) throw new ModelScopeError('VALIDATION', 'Commit message is required')
    const revision = validateRevision(payload.revision || 'master')
    const queueKey = `${type}:${id}:${revision}`
    const actions = (Array.isArray(payload.actions) ? payload.actions : payload.operations || []).map((item) => ({
      action: item.action === 'add' ? 'create' : item.action,
      path: item.path,
      type: item.type || (item.oid || item.sha256 ? 'lfs' : 'normal'),
      size: item.size,
      sha256: (item.type || (item.oid || item.sha256 ? 'lfs' : 'normal')) === 'normal' ? '' : (item.sha256 || item.oid || ''),
      content: item.content,
      encoding: item.encoding,
    }))
    const previous = this.commitQueues.get(queueKey) || Promise.resolve()
    const operation = previous.catch(() => undefined).then(async () => {
      const expectedFile = payload.expectedFile
      if (payload.expectedRevision) {
        const expectedRevision = String(payload.expectedRevision).trim()
        if (!expectedRevision) throw new ModelScopeError('VALIDATION', 'expectedRevision is invalid')
        const currentInfo = await this.repoInfo(type, id, revision)
        const currentRevision = (() => {
          const value = currentInfo && typeof currentInfo === 'object' ? currentInfo : {}
          for (const key of ['Revision', 'revision', 'CommitId', 'commit_id', 'Sha', 'sha']) {
            const candidate = String(value[key] || '').trim()
            if (candidate) return candidate
          }
          return null
        })()
        if (!currentRevision || currentRevision !== expectedRevision) {
          throw new ModelScopeError('CONFLICT', '远程仓库在提交前发生变化，请重新读取后重试', {
            expectedRevision,
            actualRevision: currentRevision,
          })
        }
      }
      if (expectedFile) {
        const filePath = validateRepoPath(expectedFile.filePath)
        const expectedSha256 = expectedFile.sha256 === null ? null : String(expectedFile.sha256 || '').trim().toLowerCase()
        let actualSha256 = null
        try {
          actualSha256 = (await this.readFile({ repoType: type, repoId: id, revision, filePath, maxBytes: 5 * 1024 * 1024 })).sha256
        } catch (error) {
          if (error?.code !== 'NOT_FOUND' || expectedSha256 !== null) throw new ModelScopeError('CONFLICT', '远程文件在提交前发生变化，请重新读取后重试', { filePath, expectedSha256, actualSha256: null })
        }
        if (actualSha256 !== expectedSha256) throw new ModelScopeError('CONFLICT', '远程文件在提交前发生变化，请重新读取后重试', { filePath, expectedSha256, actualSha256 })
      }
      // ZIP/LFS guards use repository metadata, never download a multi-GB file.
      // Run inside the commit queue, after upload, immediately before publishing.
      const expectedRepoFiles = payload.expectedRepoFiles
      if (expectedRepoFiles) {
        if (!Array.isArray(expectedRepoFiles) || !expectedRepoFiles.length) throw new ModelScopeError('VALIDATION', 'expectedRepoFiles is invalid')
        const guards = expectedRepoFiles.map((item) => {
          const filePath = validateRepoPath(item.filePath)
          if (item.sha256 !== null && !/^[a-f0-9]{64}$/.test(item.sha256 || '')) throw new ModelScopeError('VALIDATION', 'expectedRepoFiles sha256 is invalid')
          return { filePath, sha256: item.sha256 }
        })
        const listing = await this.repoFiles(type, id, revision, '')
        const data = listing?.Data || listing
        const files = data?.Files || data?.files
        if (!Array.isArray(files)) throw new ModelScopeError('VERIFY', '无法读取提交前的文件状态')
        for (const guard of guards) {
          const file = files.find((item) => String(item.Path || item.path || item.Name || '') === guard.filePath)
          const actualSha256 = file ? String(file.Sha256 || file.sha256 || '').replace(/^sha256:/i, '').toLowerCase() : null
          if (actualSha256 !== guard.sha256) throw new ModelScopeError('CONFLICT', '环境包在提交前发生变化，请刷新列表并使用新的文件名重试', { filePath: guard.filePath, expectedSha256: guard.sha256, actualSha256 })
        }
      }
      const commitBody = {
        commit_message: payload.commitMessage || payload.message,
        actions,
        ...(payload.expectedRevision ? { expected_revision: String(payload.expectedRevision).trim() } : {}),
        ...(expectedFile ? { expected_file: { path: validateRepoPath(expectedFile.filePath), sha256: expectedFile.sha256 } } : {}),
        ...(expectedRepoFiles ? { expected_files: expectedRepoFiles.map((item) => ({ path: validateRepoPath(item.filePath), sha256: item.sha256 })) } : {}),
      }
      return this._request(`${API_PREFIX}/repos/${pluralResource(type)}/${encodeRepoId(id)}/commit/${encodeURIComponent(revision)}`, {
        method: 'POST',
        headers: payload.expectedRevision ? { 'if-match': String(payload.expectedRevision).trim() } : undefined,
        json: commitBody,
        signal: payload.signal,
      })
    })
    const queued = operation.finally(() => {
      if (this.commitQueues.get(queueKey) === queued) this.commitQueues.delete(queueKey)
    })
    this.commitQueues.set(queueKey, queued)
    return queued
  }

  validateBlobs(payload = {}) {
    const type = normalizeRepoType(payload.repoType); const id = validateRepoId(payload.repoId); const revision = validateRevision(payload.revision || 'master')
    const objects = Array.isArray(payload.objects) ? payload.objects.map((item) => {
      const oid = String(item?.oid || '').trim().toLowerCase(); const size = Number(item?.size)
      if (!/^[a-f0-9]{40,128}$/.test(oid) || !Number.isSafeInteger(size) || size < 0) throw new ModelScopeError('VALIDATION', 'Invalid LFS object')
      return { oid, size }
    }) : []
    if (!objects.length) throw new ModelScopeError('VALIDATION', 'objects are required')
    return this._request(`${API_PREFIX}/repos/${pluralResource(type)}/${encodeRepoId(id)}/info/lfs/objects/batch`, { method: 'POST', json: { operation: payload.operation || 'upload', transfers: ['basic'], objects, ref: { name: revision } } })
  }

  getDownloadUrl({ repoType = 'model', repoId, revision = 'master', filePath }) {
    const type = normalizeRepoType(repoType); const id = validateRepoId(repoId); const rev = validateRevision(revision); const file = validateRepoPath(filePath)
    return this._url(`/${pluralResource(type)}/${encodeRepoId(id)}/resolve/${encodeURIComponent(rev)}/${file.split('/').map(encodeURIComponent).join('/')}`)
  }

  async resolveModelUrl(rawUrl) {
    const parsed = parseModelScopeModelUrl(rawUrl)
    const parentPath = parsed.kind === 'file' ? path.posix.dirname(parsed.filePath) : ''
    const data = await this.repoFiles('model', parsed.repoId, parsed.revision, parentPath === '.' ? '' : parentPath)
    const rows = repositoryFileRows(data)
    const files = rows.map(verifiedRepositoryFile).filter(Boolean)
    if (parsed.kind === 'repository') {
      return { kind: 'repository', repoType: 'model', repoId: parsed.repoId, revision: parsed.revision, files }
    }
    const file = files.find((item) => item.filePath === parsed.filePath)
    if (!file) {
      const rawMatch = rows.some((row) => String(row?.Path ?? row?.path ?? row?.FilePath ?? row?.filePath ?? '').replace(/\\/g, '/') === parsed.filePath)
      throw new ModelScopeError(rawMatch ? 'VERIFY' : 'NOT_FOUND', rawMatch ? 'ModelScope file metadata is incomplete' : 'ModelScope file was not found')
    }
    return { kind: 'file', repoType: 'model', repoId: parsed.repoId, revision: parsed.revision, file }
  }

  async readFile(payload = {}) {
    const repoType = normalizeRepoType(payload.repoType)
    const repoId = validateRepoId(payload.repoId)
    const revision = validateRevision(payload.revision || 'master')
    const filePath = validateRepoPath(payload.filePath)
    const url = this.getDownloadUrl({ repoType, repoId, revision, filePath })
    const token = this.tokenStore.get()
    const headers = { accept: 'application/json, text/plain, */*' }
    if (token && isTrustedModelScopeUrl(url, this.baseUrl)) headers.authorization = `Bearer ${token}`
    try {
      const response = await this.request(url, {
        method: 'GET',
        headers,
        responseType: 'buffer',
        timeout: { request: payload.timeout || 30000 },
        retry: { limit: this.maxRetries },
        signal: payload.signal,
      })
      throwIfAborted(payload.signal)
      const bytes = Buffer.from(response?.body ?? response ?? '')
      const maxBytes = Number.isSafeInteger(payload.maxBytes) && payload.maxBytes > 0 ? payload.maxBytes : 5 * 1024 * 1024
      if (bytes.length > maxBytes) throw new ModelScopeError('VERIFY', `ModelScope file exceeds the ${maxBytes}-byte read limit`)
      return { repoType, repoId, revision, filePath, content: bytes.toString('utf8'), size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }
    } catch (error) {
      if (payload.signal?.aborted) throw new ModelScopeError('CANCELLED', '任务已取消')
      if (error instanceof ModelScopeError) throw error
      throw sanitizeError(error, url)
    }
  }

  _emit(job, patch = {}) {
    const previousTransferred = Number(job.transferredBytes || 0)
    const previousUpdated = Number(job.updatedAt || Date.now())
    Object.assign(job, patch, { updatedAt: Date.now() })
    job.status = statusForPhase(job.phase)
    if (patch.transferredBytes !== undefined && job.updatedAt > previousUpdated && Number(job.transferredBytes) >= previousTransferred) {
      const deltaMs = job.updatedAt - previousUpdated
      if (deltaMs > 0) job.bytesPerSecond = Math.round((Number(job.transferredBytes) - previousTransferred) * 1000 / deltaMs)
    }
    job.progress = {
      transferredBytes: job.transferredBytes,
      totalBytes: job.totalBytes,
      percent: job.percent,
      bytesPerSecond: job.bytesPerSecond,
    }
    this.emitter.emit('progress', { ...job, ...toTaskSnapshot(job) })
  }

  _createJob(operation, metadata = {}, requestedJobId) {
    const jobId = requestedJobId || `modelscope-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    const controller = new AbortController()
    const job = { taskId: jobId, jobId, operation, kind: `modelscope.${operation}`, phase: 'queued', status: 'queued', transferredBytes: 0, totalBytes: undefined, percent: 0, startedAt: Date.now(), updatedAt: Date.now(), ...metadata, controller }
    job.promise = new Promise((resolve, reject) => {
      job.resolve = resolve
      job.reject = reject
    })
    // IPC callers often only subscribe to progress. Keep a rejected task from
    // surfacing as an unhandled rejection while retaining waitForJob semantics.
    job.promise.catch(() => undefined)
    this.jobs.set(jobId, job)
    this._emit(job)
    return job
  }

  _cleanupJob(job) {
    if (job.cleaned) return
    job.cleaned = true
    this._releaseDiskReservation(job, job.phase === 'completed' ? 'completed' : job.phase === 'cancelled' ? 'cancelled' : 'failed')
    delete job.controller
    delete job.resolve
    delete job.reject
    this._scheduleJobCleanup(job)
  }

  _scheduleJobCleanup(job) {
    if (!job.cleaned || this.jobRetainers.has(job.jobId) || this.jobCleanupTimers.has(job.jobId)) return
    const cleanup = setTimeout(() => {
      this.jobCleanupTimers.delete(job.jobId)
      this.jobs.delete(job.jobId)
      if (this.downloadJobsByDestination.get(job.destinationKey) === job.jobId) this.downloadJobsByDestination.delete(job.destinationKey)
    }, 30 * 60 * 1000)
    this.jobCleanupTimers.set(job.jobId, cleanup)
    cleanup.unref?.()
  }

  // Shared downloads can belong to several installations with different end times.
  retainJob(jobId) {
    const job = this.jobs.get(String(jobId || ''))
    if (!job) throw new ModelScopeError('NOT_FOUND', 'Job not found')
    clearTimeout(this.jobCleanupTimers.get(job.jobId))
    this.jobCleanupTimers.delete(job.jobId)
    this.jobRetainers.set(job.jobId, (this.jobRetainers.get(job.jobId) || 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = this.jobRetainers.get(job.jobId) - 1
      if (remaining > 0) this.jobRetainers.set(job.jobId, remaining)
      else {
        this.jobRetainers.delete(job.jobId)
        this._scheduleJobCleanup(job)
      }
    }
  }

  _releaseDiskReservation(job, status) {
    if (job.reservationReleased || !job.reservationId || !this.diskReservations) return
    try {
      this.diskReservations.release(job.reservationId, status)
      job.reservationReleased = true
    } catch (error) {
        this._log('disk_reservation.release_failed', { jobId: job.jobId, error: String(error?.message || error) })
    }
  }

  _reserveDisk(job, { targetPath, reservedBytes, minFreeBytes = 0, kind = 'modelscope.download' }) {
    const bytes = Math.max(0, Number(reservedBytes || 0))
    if (!this.diskReservations || bytes === 0) return
    try {
      this.diskReservations.reserve({
        reservationId: job.jobId,
        ownerId: job.jobId,
        kind,
        targetPath,
        reservedBytes: bytes,
        minFreeBytes: Math.max(0, Number(minFreeBytes || 0)),
      })
      job.reservationId = job.jobId
      job.reservedBytes = bytes
    } catch (error) {
      throw normalizeDiskReservationError(error)
    }
  }

  _updateDiskReservation(job, reservedBytes) {
    if (!job.reservationId || !this.diskReservations) return
    try {
      this.diskReservations.update(job.reservationId, Math.max(0, Number(reservedBytes || 0)))
    } catch (error) {
      throw normalizeDiskReservationError(error)
    }
  }

  _failJob(job, error) {
    if (job.settled) return
    job.settled = true
    const cancelled = job.controller?.signal.aborted || error?.name === 'AbortError' || error?.code === 'CANCELLED'
    const normalized = cancelled ? new ModelScopeError('CANCELLED', '任务已取消') : sanitizeError(error)
    const failedPhase = job.phase
    this._emit(job, {
      phase: cancelled ? 'cancelled' : 'failed',
      failedPhase,
      errorCode: normalized.code,
      error: normalized.message,
      message: normalized.message,
      ...(normalized.details ? { errorDetails: normalized.details } : {}),
    })
    this._releaseDiskReservation(job, cancelled ? 'cancelled' : 'failed')
    job.reject?.(normalized)
  }

  _runJob(job, task, onFinally) {
    if (job.started) return
    job.started = true
    Promise.resolve().then(async () => {
      if (job.settled) return
      this._emit(job, { phase: 'transferring' })
      const result = await task({ job, signal: job.controller.signal })
      this._emit(job, { phase: 'completed', percent: 100, result })
      job.settled = true
      this._releaseDiskReservation(job, 'completed')
      job.resolve?.(result)
      return result
    }).catch((error) => {
      this._failJob(job, error)
    }).finally(() => {
      this._cleanupJob(job)
      onFinally?.()
    })
  }

  _startJob(operation, task, metadata = {}) {
    const job = this._createJob(operation, metadata)
    this._runJob(job, task)
    return { taskId: job.jobId, jobId: job.jobId }
  }

  _drainDownloadQueue() {
    while (this.activeDownloadCount < this.maxConcurrentDownloads && this.downloadQueue.length) {
      const next = this.downloadQueue.shift()
      const job = next?.job
      if (!job || job.phase !== 'queued') continue
      this.activeDownloadCount += 1
      this._runJob(job, next.task, () => {
        this.activeDownloadCount = Math.max(0, this.activeDownloadCount - 1)
        if (this.downloadJobsByDestination.get(job.destinationKey) === job.jobId) this.downloadJobsByDestination.delete(job.destinationKey)
        this._drainDownloadQueue()
      })
    }
  }

  _startDownloadJob(task, metadata) {
    const destinationKey = path.resolve(metadata.destination)
    const existingId = this.downloadJobsByDestination.get(destinationKey)
    const existing = existingId ? this.jobs.get(existingId) : null
    if (existing && !['completed', 'failed', 'cancelled'].includes(existing.phase)) {
      return { taskId: existing.taskId, jobId: existing.jobId, reused: true }
    }
    if (existingId) this.downloadJobsByDestination.delete(destinationKey)
    const jobId = `modelscope-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    const reservedBytes = Math.max(0, Number(metadata.reservedBytes || 0))
    const job = this._createJob('download', {
      ...metadata,
      destinationKey,
      reservedBytes,
      totalBytes: Math.max(0, Number(metadata.totalBytes || reservedBytes || 0)) || undefined,
    }, jobId)
    try {
      this._reserveDisk(job, {
        targetPath: metadata.destination,
        reservedBytes,
        minFreeBytes: metadata.minFreeBytes,
      })
    } catch (error) {
      job.controller.abort()
      job.settled = true
      this.jobs.delete(job.jobId)
      throw error
    }
    this.downloadJobsByDestination.set(destinationKey, job.jobId)
    const maxRetries = Number.isInteger(metadata.maxRetries) ? Math.max(0, Math.min(3, metadata.maxRetries)) : 0
    this.downloadQueue.push({ job, task: async (context) => {
      for (let attempt = 0; ; attempt++) {
        throwIfAborted(context.signal)
        try {
          return await task(context)
        } catch (error) {
          if (context.signal.aborted || attempt >= maxRetries || !isRetryableDownloadError(error)) throw error
          this._emit(job, {
            phase: 'transferring',
            message: `下载意外中断，正在重试（${attempt + 1}/${maxRetries}）`,
            bytesPerSecond: undefined,
          })
          await delay(this.downloadRetryDelayMs * (attempt + 1), undefined, { signal: context.signal })
          this._emit(job, { phase: 'transferring', message: undefined })
        }
      }
    } })
    this._drainDownloadQueue()
    return { taskId: job.taskId, jobId: job.jobId }
  }

  getJob(jobId) {
    const job = this.jobs.get(String(jobId || ''))
    if (!job) throw new ModelScopeError('NOT_FOUND', 'Job not found')
    const { controller, promise, ...snapshot } = job
    return toTaskSnapshot(snapshot)
  }

  async waitForJob(jobId) {
    const job = this.jobs.get(String(jobId || ''))
    if (!job) throw new ModelScopeError('NOT_FOUND', 'Job not found')
    return job.promise
  }

  cancelJob(jobId) {
    const job = this.jobs.get(String(jobId || ''))
    if (!job) throw new ModelScopeError('NOT_FOUND', 'Job not found')
    if (job.operation === 'download' && job.phase === 'queued') {
      this.downloadQueue = this.downloadQueue.filter((item) => item.job !== job)
      job.controller.abort()
      this._failJob(job, new ModelScopeError('CANCELLED', '任务已取消'))
      this._cleanupJob(job)
      if (this.downloadJobsByDestination.get(job.destinationKey) === job.jobId) this.downloadJobsByDestination.delete(job.destinationKey)
      this._drainDownloadQueue()
      return this.getJob(jobId)
    }
    job.controller?.abort()
    return this.getJob(jobId)
  }

  getDownloadReservations(root) {
    if (this.diskReservations) {
      const snapshot = this.diskReservations.snapshot(root)
      return {
        totalRemainingBytes: Number(snapshot.totalReservedBytes || 0),
        jobs: (snapshot.reservations || []).filter((item) => item.kind === 'modelscope.download').map((item) => ({
          jobId: item.ownerId,
          destination: item.targetPath,
          phase: this.jobs.get(item.ownerId)?.phase || 'queued',
          remainingBytes: item.reservedBytes,
        })),
      }
    }
    const resolvedRoot = path.resolve(String(root || ''))
    const jobs = []
    let totalRemainingBytes = 0
    for (const job of this.jobs.values()) {
      if (job.operation !== 'download' || ['completed', 'failed', 'cancelled'].includes(job.phase) || !job.destination) continue
      const relative = path.relative(resolvedRoot, job.destination)
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) continue
      const expected = Math.max(Number(job.totalBytes || 0), Number(job.reservedBytes || 0))
      const remainingBytes = Math.max(0, expected - Math.max(0, Number(job.transferredBytes || 0)))
      totalRemainingBytes += remainingBytes
      jobs.push({ jobId: job.jobId, destination: job.destination, phase: job.phase, remainingBytes })
    }
    return { totalRemainingBytes, jobs }
  }

  isFileVerified(destination, { size, sha256 } = {}) {
    const key = path.resolve(String(destination || ''))
    const record = this.verifiedDownloads.get(key)
    if (!record) return false
    try {
      const stat = fs.statSync(key)
      const expected = String(sha256 || '').toLowerCase().replace(/^sha256:/, '')
      return stat.isFile() && stat.size === record.size && stat.mtimeMs === record.mtimeMs
        && stat.size === Number(size) && record.sha256 === expected
    } catch {
      return false
    }
  }

  async _inspectDownloadState(destination, { size, sha256, url } = {}, signal, onHashStart) {
    throwIfAborted(signal)
    const expectedSize = Number(size)
    const hasExpectedSize = Number.isSafeInteger(expectedSize) && expectedSize >= 0
    const expectedHash = String(sha256 || '').trim().toLowerCase().replace(/^sha256:/, '')
    const hasExpectedHash = Boolean(expectedHash)
    let existingSize
    try {
      const stat = await fs.promises.stat(destination)
      if (stat.isFile()) existingSize = stat.size
    } catch {}

    const completeCandidate = existingSize !== undefined
      && (hasExpectedSize || hasExpectedHash)
      && (!hasExpectedSize || existingSize === expectedSize)
    if (completeCandidate) {
      let valid = true
      if (hasExpectedHash) {
        onHashStart?.(existingSize)
        valid = (await this.hashFile(destination, undefined, signal)).toLowerCase() === expectedHash
        throwIfAborted(signal)
      }
      if (valid) {
        const stat = await fs.promises.stat(destination)
        this.verifiedDownloads.set(destination, { size: stat.size, mtimeMs: stat.mtimeMs, sha256: expectedHash })
        return { reusable: true, size: stat.size, partBytes: 0 }
      }
    }

    const partPath = `${destination}.part`
    const partMetadataPath = `${destination}.meta.json`
    let partBytes = 0
    try {
      const stat = await fs.promises.stat(partPath)
      if (stat.isFile()) partBytes = stat.size
    } catch {}
    if (partBytes > 0 && url) {
      let metadata = null
      try { metadata = JSON.parse(await fs.promises.readFile(partMetadataPath, 'utf8')) } catch {}
      const metadataHash = String(sha256 || '').toLowerCase().replace(/^sha256:/, '')
      const metadataMatches = metadata
        && metadata.url === url
        && (sha256 ? String(metadata.sha256 || '') === metadataHash : !metadata.sha256)
        && (size === undefined ? metadata.size == null : Number(metadata.size) === expectedSize)
      if (!metadataMatches) {
        await fs.promises.rm(partPath, { force: true })
        await fs.promises.rm(partMetadataPath, { force: true })
        partBytes = 0
      }
    }
    if (hasExpectedSize && partBytes > expectedSize) {
      await fs.promises.rm(partPath, { force: true })
      partBytes = 0
    }
    return { reusable: false, size: existingSize, partBytes }
  }

  downloadFile(payload = {}) {
    return this._downloadFile(payload)
  }

  _assertDownloadStartAllowed(payload) {
    if (!this.beforeDownload) return
    try {
      this.beforeDownload(payload)
    } catch (error) {
      if (error instanceof ModelScopeError) throw error
      throw new ModelScopeError(String(error?.code || 'IO'), String(error?.message || error), error?.details)
    }
  }

  _downloadFile(payload = {}, { reserveDiskSpace = true } = {}) {
    const repoType = normalizeRepoType(payload.repoType); const repoId = validateRepoId(payload.repoId); const revision = validateRevision(payload.revision || 'master'); const filePath = validateRepoPath(payload.filePath)
    const rawDestination = String(payload.destination || '').trim()
    if (!rawDestination) throw new ModelScopeError('VALIDATION', 'destination is required')
    const destination = path.resolve(rawDestination)
    this._assertDownloadStartAllowed({ destination, repoType, repoId, revision, filePath, kind: 'file' })
    if (this.allowedDownloadRoots) {
      const roots = typeof this.allowedDownloadRoots === 'function' ? this.allowedDownloadRoots() : this.allowedDownloadRoots
      const allowed = (Array.isArray(roots) ? roots : []).map((root) => path.resolve(String(root || ''))).filter(Boolean)
      if (allowed.length && !allowed.some((root) => destination === root || destination.startsWith(`${root}${path.sep}`))) {
        throw new ModelScopeError('VALIDATION', 'Download destination is outside an allowed resource directory')
      }
      try {
        const parent = fs.realpathSync(path.dirname(destination))
        if (!allowed.some((root) => parent === root || parent.startsWith(`${root}${path.sep}`))) throw new ModelScopeError('VALIDATION', 'Download destination symlink escapes allowed directory')
      } catch (error) {
        if (error instanceof ModelScopeError) throw error
      }
    }
    const url = payload.url || this.getDownloadUrl({ repoType, repoId, revision, filePath })
    const expectedSize = Number(payload.size)
    const hasExpectedSize = Number.isSafeInteger(expectedSize) && expectedSize >= 0
    const hasExpectedHash = Boolean(String(payload.sha256 || '').trim())
    const expectedHash = String(payload.sha256 || '').toLowerCase().replace(/^sha256:/, '')
    const partPath = `${destination}.part`
    const partMetadataPath = `${destination}.meta.json`
    let existingCompleteCandidate = false
    try {
      const stat = fs.statSync(destination)
      existingCompleteCandidate = stat.isFile()
        && (hasExpectedSize || hasExpectedHash)
        && (!hasExpectedSize || stat.size === expectedSize)
    } catch {}
    let partialBytes = 0
    let partialMetadataMatches = true
    if (fs.existsSync(partPath)) {
      let metadata = null
      try { metadata = JSON.parse(fs.readFileSync(partMetadataPath, 'utf8')) } catch {}
      const metadataMatches = metadata
        && metadata.url === url
        && Number(metadata.size || 0) === (hasExpectedSize ? expectedSize : Number(metadata.size || 0))
        && String(metadata.sha256 || '') === expectedHash
      if (!metadataMatches) {
        // Cleanup happens asynchronously inside the download job, before streaming.
        partialMetadataMatches = false
      }
    }
    try {
      const stat = fs.statSync(partPath)
      if (partialMetadataMatches && stat.isFile() && (!hasExpectedSize || stat.size <= expectedSize)) partialBytes = stat.size
    } catch {}
    const initialReservationBytes = reserveDiskSpace && hasExpectedSize && !existingCompleteCandidate
      ? Math.max(0, expectedSize - partialBytes)
      : 0
    return this._startDownloadJob(async ({ job, signal }) => {
      throwIfAborted(signal)
      await fs.promises.mkdir(path.dirname(destination), { recursive: true })
      const minFreeBytes = Math.max(0, Number(payload.minFreeBytes || 0))
      let lastDiskCheck = 0
      let pendingDiskCheck = null
      const checkDisk = (remainingBytes) => {
        this._updateDiskReservation(job, remainingBytes)
        // Do not block the main process with statfs on every streamed chunk.
        if (pendingDiskCheck) return pendingDiskCheck
        if (Date.now() - lastDiskCheck < 1000) return Promise.resolve()
        lastDiskCheck = Date.now()
        pendingDiskCheck = (async () => {
          const availableBytes = await availableDiskBytesAsync(path.dirname(destination))
          if (availableBytes != null && availableBytes < Math.max(0, remainingBytes) + minFreeBytes) {
            throw new ModelScopeError('DISK_SPACE_LOW', '磁盘剩余空间不足，下载已停止', { availableBytes, requiredBytes: Math.max(0, remainingBytes), minFreeBytes })
          }
        })().finally(() => { pendingDiskCheck = null })
        return pendingDiskCheck
      }
      const state = await this._inspectDownloadState(destination, { ...payload, url }, signal, (size) => {
        this._emit(job, { phase: 'hashing', transferredBytes: size, totalBytes: size, percent: 100 })
      })
      if (state.reusable) {
        this._emit(job, { transferredBytes: state.size, totalBytes: state.size, percent: 100 })
        return { path: destination, size: state.size, url, reused: true }
      }
      const finishDownload = async () => {
        if (payload.sha256) {
          this._emit(job, { phase: 'hashing' })
          const actual = (await this.hashFile(partPath, undefined, signal)).toLowerCase(); const expected = expectedHash
          if (actual !== expected) {
            await fs.promises.rm(partPath, { force: true })
            await fs.promises.rm(partMetadataPath, { force: true })
            throw new ModelScopeError('VERIFY', 'Downloaded file checksum mismatch', { expected, actual })
          }
        }
        const partStat = await fs.promises.stat(partPath)
        if (payload.size !== undefined && Number(payload.size) !== partStat.size) {
          throw new ModelScopeError('VERIFY', 'Downloaded file size mismatch', { expected: Number(payload.size), actual: partStat.size })
        }
        throwIfAborted(signal)
        await fs.promises.rm(destination, { force: true })
        await fs.promises.rename(partPath, destination)
        await fs.promises.rm(partMetadataPath, { force: true })
        const finalStat = await fs.promises.stat(destination)
        this.verifiedDownloads.set(destination, { size: finalStat.size, mtimeMs: finalStat.mtimeMs, sha256: expectedHash })
        return { path: destination, size: finalStat.size, url }
      }
      // The connection can reset after the final chunk was saved. Validate
      // that complete partial file instead of requesting an out-of-bounds Range.
      if (hasExpectedSize && state.partBytes > 0 && state.partBytes === expectedSize) return finishDownload()
      let start = state.partBytes
      const remainingBytes = hasExpectedSize ? Math.max(0, expectedSize - start) : 0
      if (reserveDiskSpace && !job.reservationId) {
        this._reserveDisk(job, {
          targetPath: destination,
          reservedBytes: remainingBytes,
          minFreeBytes,
        })
      }

      try {
        await fs.promises.writeFile(partMetadataPath, JSON.stringify({
          schemaVersion: 1,
          url,
          size: hasExpectedSize ? expectedSize : null,
          sha256: expectedHash,
          updatedAt: Date.now(),
        }, null, 2), 'utf8')
      } catch (error) {
        this._log('download.partial_metadata_write_failed', { destination, error: String(error?.message || error) })
      }
      if (hasExpectedSize) await checkDisk(remainingBytes)
      const headers = {}
      if (start > 0) headers.range = `bytes=${start}-`
      const token = this.tokenStore.get(); if (token && isTrustedModelScopeUrl(url, this.baseUrl)) headers.authorization = `Bearer ${token}`
      const stream = this.streamRequest(url, {
        headers,
        signal,
        // Resume at the job boundary; a stream-level retry can replay the
        // same Range into the same .part file.
        retry: { limit: 0 },
        // Do not cap the lifetime of a large archive request. The idle guard
        // below handles stalled connections while allowing active transfers
        // to run for hours.
        timeout: { lookup: 15000, connect: 30000, secureConnect: 30000, response: 30000 },
      })
      if (signal.aborted) { try { stream.destroy() } catch {}; throw new ModelScopeError('CANCELLED', '任务已取消') }
      let total = Number(payload.size || 0) || undefined
      const progressIntervalMs = 1000
      stream.on('response', (response) => {
        if (response.statusCode >= 400) {
          try { stream.destroy(new ModelScopeError('API', `ModelScope download failed (HTTP ${response.statusCode})`, { statusCode: response.statusCode })) } catch {}
          return
        }
        if (start > 0 && response.statusCode !== 206) {
          // Keep the append descriptor valid, and hold incoming data until the
          // previous partial contents have been cleared off the main thread.
          stream.pause()
          start = 0
          transferred = 0
          void fs.promises.truncate(partPath, 0).then(() => {
            if (!signal.aborted && !stream.destroyed) stream.resume()
          }).catch((error) => stream.destroy(error))
        }
        const contentLength = Number(response.headers?.['content-length'] || 0)
        if (contentLength) total = start + contentLength
        this._emit(job, { totalBytes: total })
      })
      let transferred = start
      let idleTimer = null
      let lastProgressAt = Date.now()
      let lastProgressBytes = transferred
      let smoothedBytesPerSecond
      let pendingProgress = false
      const emitTransferProgress = (force = false) => {
        const now = Date.now()
        const elapsed = now - lastProgressAt
        if (!force && elapsed < progressIntervalMs) {
          pendingProgress = true
          return
        }
        const instantRate = elapsed > 0 ? ((transferred - lastProgressBytes) * 1000) / elapsed : undefined
        if (Number.isFinite(instantRate) && instantRate >= 0) {
          smoothedBytesPerSecond = smoothedBytesPerSecond == null
            ? instantRate
            : smoothedBytesPerSecond * 0.7 + instantRate * 0.3
        }
        lastProgressAt = now
        lastProgressBytes = transferred
        pendingProgress = false
        this._emit(job, {
          transferredBytes: transferred,
          totalBytes: total,
          percent: total ? transferred / total * 100 : undefined,
          bytesPerSecond: smoothedBytesPerSecond,
        })
      }
      const flushPendingProgress = () => {
        if (pendingProgress) emitTransferProgress(true)
      }
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          try { stream.destroy(new Error('Download stalled: no data received within 120000ms')) } catch {}
        }, 120000)
      }
      armIdle()
      stream.on('data', (chunk) => {
        transferred += chunk.length
        void checkDisk(total ? Math.max(0, total - transferred) : 0).catch((error) => {
          try { stream.destroy(error) } catch {}
        })
        emitTransferProgress()
      })
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(partPath, { flags: start > 0 ? 'a' : 'w' })
        let settled = false
        let terminalError = null
        const abortHandler = () => {
          try { stream.destroy(new Error('AbortError')) } catch {}
          try { out.destroy(new Error('AbortError')) } catch {}
        }
        signal.addEventListener('abort', abortHandler, { once: true })
        const finish = (error) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', abortHandler)
          if (idleTimer) clearTimeout(idleTimer)
          flushPendingProgress()
          error ? reject(error) : resolve()
        }
        stream.on('response', armIdle)
        stream.on('data', armIdle)
        stream.once('error', (error) => {
          terminalError = error
          if (!out.destroyed && !out.writableEnded) out.end()
          else if (out.closed) finish(error)
        })
        out.once('error', (error) => finish(error))
        // On Windows, `finish` can precede the file descriptor being closed.
        // Directory promotion must wait for `close` or rename can fail with EPERM.
        out.once('close', () => finish(terminalError))
        stream.pipe(out)
      })
      if (pendingDiskCheck) await pendingDiskCheck
      return finishDownload()
    }, {
      repoId,
      filePath,
      destination,
      reservedBytes: initialReservationBytes,
      totalBytes: hasExpectedSize ? expectedSize : undefined,
      minFreeBytes: payload.minFreeBytes,
      maxRetries: payload.maxRetries,
    })
  }

  downloadArchive(payload = {}) {
    const repoType = normalizeRepoType(payload.repoType); const repoId = validateRepoId(payload.repoId); const revision = validateRevision(payload.revision || 'master')
    const rawDestination = String(payload.destination || '').trim()
    if (!rawDestination) throw new ModelScopeError('VALIDATION', 'destination is required')
    const destination = path.resolve(rawDestination)
    const url = payload.url || this._url(`${API_PREFIX}/${pluralResource(repoType)}/${encodeRepoId(repoId)}/archive/zip/${encodeURIComponent(revision)}`)
    return this.downloadFile({ ...payload, repoType, repoId, revision, filePath: payload.filePath || 'archive.zip', destination, url })
  }

  downloadFolder(payload = {}) {
    const repoType = normalizeRepoType(payload.repoType)
    const repoId = validateRepoId(payload.repoId)
    const revision = validateRevision(payload.revision || 'master')
    const destinationRoot = path.resolve(String(payload.destination || '').trim())
    if (!String(payload.destination || '').trim()) throw new ModelScopeError('VALIDATION', 'destination is required')
    const sourcePath = validateRepoPath(payload.path || '', { allowEmpty: true })
    this._assertDownloadStartAllowed({ destination: destinationRoot, repoType, repoId, revision, filePath: sourcePath, kind: 'folder' })
    return this._startJob('download-folder', async ({ job, signal }) => {
      const listing = await this.repoFiles(repoType, repoId, revision, sourcePath, { signal })
      throwIfAborted(signal)
      const rows = repositoryFileRows(listing)
      const fileRows = rows.filter((row) => isEntryWithinPath(row, sourcePath))
      if (!fileRows.length) throw new ModelScopeError('NOT_FOUND', 'ModelScope folder contains no files')
      const remoteManifestPath = sourcePath ? `${sourcePath}/${FOLDER_MANIFEST_NAME}` : FOLDER_MANIFEST_NAME
      const remoteManifestRow = fileRows.find((row) => repositoryEntryPath(row) === remoteManifestPath)
      const files = fileRows.filter((row) => row !== remoteManifestRow).map(verifiedRepositoryFile)
      if (files.some((file) => !file)) {
        throw new ModelScopeError('VERIFY', 'ModelScope folder contains files without complete size and SHA-256 metadata')
      }
      if (!files.length) throw new ModelScopeError('NOT_FOUND', 'ModelScope folder contains no downloadable files')
      const filePaths = new Set()
      for (const file of files) {
        if (filePaths.has(file.filePath)) throw new ModelScopeError('VERIFY', 'ModelScope folder contains duplicate file paths')
        filePaths.add(file.filePath)
      }
      const destinationParent = path.dirname(destinationRoot)
      const stagingPrefix = `.${path.basename(destinationRoot)}.modelscope-staging-`
      fs.mkdirSync(destinationParent, { recursive: true })
      let destinationExisted = false
      try {
        const destinationStat = fs.lstatSync(destinationRoot)
        if (!destinationStat.isDirectory()) throw new ModelScopeError('VALIDATION', 'Folder destination must be a directory')
        destinationExisted = true
      } catch (error) {
        if (error instanceof ModelScopeError) throw error
        if (error?.code !== 'ENOENT') throw error
      }
      const existingEntries = destinationExisted ? fs.readdirSync(destinationRoot) : []
      if (existingEntries.length) throw new ModelScopeError('CONFLICT', 'Download destination is not empty')
      const expectedManifest = createFolderManifest({
        repoType,
        repoId,
        revision,
        sourcePath,
        files: files.map((file) => ({ path: sourcePath ? path.posix.relative(sourcePath, file.filePath) : file.filePath, sizeBytes: file.sizeBytes, sha256: file.sha256 })),
      })
      let manifest = expectedManifest
      if (remoteManifestRow) {
        const remote = await this.readFile({ repoType, repoId, revision, filePath: remoteManifestPath, maxBytes: 5 * 1024 * 1024, signal })
        throwIfAborted(signal)
        let parsed
        try { parsed = JSON.parse(remote.content) } catch { throw new ModelScopeError('VERIFY', 'ModelScope folder manifest is not valid JSON') }
        manifest = validateFolderManifest(parsed, expectedManifest)
      }
      const manifestKey = JSON.stringify(manifest)
      let stagingRoot = null
      let manifestPath = null
      for (const name of fs.readdirSync(destinationParent).filter((entry) => entry.startsWith(stagingPrefix))) {
        const candidate = path.join(destinationParent, name)
        try {
          if (!fs.lstatSync(candidate).isDirectory()) continue
          const candidateManifestPath = path.join(candidate, FOLDER_RECOVERY_NAME)
          const candidateManifest = JSON.parse(fs.readFileSync(candidateManifestPath, 'utf8'))
          if (JSON.stringify(candidateManifest) !== manifestKey) continue
          stagingRoot = candidate
          manifestPath = candidateManifestPath
          break
        } catch {}
      }
      if (!stagingRoot) {
        stagingRoot = path.join(destinationParent, `${stagingPrefix}${job.jobId}`)
        manifestPath = path.join(stagingRoot, FOLDER_RECOVERY_NAME)
        fs.mkdirSync(stagingRoot, { recursive: true })
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
      }
      job.recoveryPath = stagingRoot
      this._emit(job, { phase: 'preparing', recoveryPath: stagingRoot })
      const entries = files.map((file) => {
        const relativePath = sourcePath ? path.posix.relative(sourcePath, file.filePath) : file.filePath
        if (!relativePath || relativePath === '..' || relativePath.startsWith('../')) throw new ModelScopeError('VALIDATION', 'Invalid ModelScope folder entry')
        const destination = path.resolve(stagingRoot, ...relativePath.split('/'))
        assertFolderDestination(stagingRoot, destination)
        return { ...file, destination }
      })
      job.totalBytes = entries.reduce((total, entry) => total + entry.sizeBytes, 0)
      job.transferredBytes = 0
      this._emit(job, { phase: 'preparing', totalBytes: job.totalBytes, transferredBytes: 0, percent: 0, recoveryPath: stagingRoot })
      let remainingReservationBytes = 0
      for (const entry of entries) {
        const state = await this._inspectDownloadState(entry.destination, {
          size: entry.sizeBytes,
          sha256: entry.sha256,
          url: this.getDownloadUrl({ repoType, repoId, revision, filePath: entry.filePath }),
        }, signal)
        entry.reservationBytes = state.reusable ? 0 : Math.max(0, entry.sizeBytes - state.partBytes)
        remainingReservationBytes += entry.reservationBytes
      }
      this._reserveDisk(job, {
        targetPath: destinationRoot,
        reservedBytes: remainingReservationBytes,
        minFreeBytes: payload.minFreeBytes,
        kind: 'modelscope.download-folder',
      })
      if (!this.diskReservations) {
        const availableBytes = availableDiskBytes(destinationParent)
        const minFreeBytes = Math.max(0, Number(payload.minFreeBytes || 0))
        if (availableBytes != null && availableBytes < remainingReservationBytes + minFreeBytes) {
          throw new ModelScopeError('DISK_SPACE_LOW', '磁盘剩余空间不足，下载已停止', {
            availableBytes,
            requiredBytes: remainingReservationBytes,
            minFreeBytes,
          })
        }
      }
      const results = []
      let promoted = false
      try {
        for (const entry of entries) {
          if (signal.aborted) throw new ModelScopeError('CANCELLED', '任务已取消')
          assertFolderDestination(stagingRoot, entry.destination)
          const task = this._downloadFile({
            repoType,
            repoId,
            revision,
            filePath: entry.filePath,
            destination: entry.destination,
            size: entry.sizeBytes,
            sha256: entry.sha256,
            minFreeBytes: payload.minFreeBytes,
          }, { reserveDiskSpace: false })
          const abort = () => this.cancelJob(task.jobId)
          signal.addEventListener('abort', abort, { once: true })
          try {
            const result = await this.waitForJob(task.jobId)
            const finalPath = path.resolve(destinationRoot, path.relative(stagingRoot, entry.destination))
            results.push({ ...result, filePath: entry.filePath, path: finalPath, destination: finalPath })
            remainingReservationBytes = Math.max(0, remainingReservationBytes - entry.reservationBytes)
            if (entry.reservationBytes > 0) this._updateDiskReservation(job, remainingReservationBytes)
            const transferredBytes = results.reduce((total, item) => total + Number(item.size || 0), 0)
            this._emit(job, { phase: 'transferring', transferredBytes, totalBytes: job.totalBytes, percent: job.totalBytes ? transferredBytes / job.totalBytes * 100 : 100 })
          } finally {
            signal.removeEventListener('abort', abort)
          }
        }
        this._emit(job, { phase: 'verifying', transferredBytes: job.totalBytes, totalBytes: job.totalBytes, percent: 100 })
        const actualFiles = []
        for (const entry of entries) {
          const relativePath = path.relative(stagingRoot, entry.destination).replace(/\\/g, '/')
          const stat = fs.statSync(entry.destination)
          const sha256 = (await this.hashFile(entry.destination, undefined, signal)).toLowerCase()
          actualFiles.push({ path: relativePath, sizeBytes: stat.size, sha256 })
        }
        const actualManifest = createFolderManifest({ repoType, repoId, revision, sourcePath, files: actualFiles })
        if (actualManifest.directorySha256 !== manifest.directorySha256) {
          throw new ModelScopeError('VERIFY', 'Downloaded folder hash mismatch', { expected: manifest.directorySha256, actual: actualManifest.directorySha256 })
        }
        fs.writeFileSync(path.join(stagingRoot, FOLDER_MANIFEST_NAME), JSON.stringify(actualManifest, null, 2), 'utf8')
        fs.rmSync(manifestPath, { force: true })
        this._emit(job, { phase: 'promoting', transferredBytes: job.totalBytes, totalBytes: job.totalBytes, percent: 100 })
        try {
          if (destinationExisted) fs.rmdirSync(destinationRoot)
          await renameDirectoryWithRetry(stagingRoot, destinationRoot)
          promoted = true
        } catch (error) {
          if (destinationExisted && !fs.existsSync(destinationRoot)) fs.mkdirSync(destinationRoot, { recursive: true })
          throw error
        }
        return { destination: destinationRoot, files: results, size: job.totalBytes, manifest: actualManifest, directorySha256: actualManifest.directorySha256 }
      } finally {
        if (promoted) {
          delete job.recoveryPath
        }
      }
    }, { repoId, filePath: sourcePath, destination: destinationRoot })
  }

  uploadFile(payload = {}) {
    const rawLocalPath = String(payload.localPath || '').trim()
    if (!rawLocalPath) throw new ModelScopeError('VALIDATION', 'localPath is required')
    const localPath = path.resolve(rawLocalPath)
    if (!fs.existsSync(localPath) || !fs.statSync(localPath).isFile()) throw new ModelScopeError('NOT_FOUND', 'localPath does not point to a file')
    this._assertUploadPath(localPath)
    const repoType = normalizeRepoType(payload.repoType); const repoId = validateRepoId(payload.repoId); const revision = validateRevision(payload.revision || 'master'); const filePath = validateRepoPath(payload.filePath || path.basename(localPath))
    return this._startJob('upload', async ({ job, signal }) => {
      const result = await this._uploadFileNow({ ...payload, repoType, repoId, revision, filePath, localPath }, job, signal)
      if (payload.commitMessage) {
        this._emit(job, { phase: 'committing' })
        const operations = [{ action: 'add', path: filePath, oid: result.oid, sha256: result.sha256, size: result.size, type: result.type, content: result.content, encoding: result.encoding }]
        if (result.chunkManifest) {
          const bytes = Buffer.from(`${JSON.stringify(result.chunkManifest)}\n`, 'utf8')
          operations.push({ action: 'add', path: `${filePath}.chunks.json`, type: 'normal', content: bytes.toString('base64'), encoding: 'base64', size: bytes.length })
        }
        await this.createCommit({ repoType, repoId, revision, message: payload.commitMessage, expectedRepoFiles: payload.expectedRepoFiles, operations, signal })
      }
      return result
    }, { repoId, filePath })
  }

  uploadContent(payload = {}) {
    const content = typeof payload.content === 'string' ? payload.content : ''
    if (!content) throw new ModelScopeError('VALIDATION', 'content is required')
    const repoType = normalizeRepoType(payload.repoType)
    const repoId = validateRepoId(payload.repoId)
    const revision = validateRevision(payload.revision || 'master')
    const filePath = validateRepoPath(payload.filePath)
    const bytes = Buffer.from(content, 'utf8')
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
    return this._startJob('upload', async ({ job, signal }) => {
      job.totalBytes = bytes.length
      this._emit(job, { phase: 'hashing', transferredBytes: bytes.length, totalBytes: bytes.length, percent: 100 })
      if (signal.aborted) throw new ModelScopeError('CANCELLED', '任务已取消')
      this._emit(job, { phase: 'committing', transferredBytes: bytes.length, totalBytes: bytes.length, percent: 100 })
      const commit = await this.createCommit({
        repoType,
        repoId,
        revision,
        message: payload.commitMessage || `Upload ${filePath}`,
        operations: [{ action: 'add', path: filePath, type: 'normal', size: bytes.length, content: bytes.toString('base64'), encoding: 'base64' }],
        signal,
      })
      return { repoType, repoId, revision, filePath, size: bytes.length, sha256, commit }
    }, { repoId, filePath, totalBytes: bytes.length })
  }

  async _uploadFileNow(payload, job, signal) {
    if (signal.aborted) throw new ModelScopeError('CANCELLED', '任务已取消')
    const { localPath, repoType, repoId, revision, filePath } = payload
    const offset = Number(job._transferBase || 0)
    this._emit(job, { phase: 'hashing', totalBytes: job.totalBytes || undefined })
    this._assertUploadPath(localPath)
    const initialRealPath = fs.realpathSync(localPath)
    const initialStat = fs.statSync(localPath)
    const assertUnchanged = () => {
      this._assertUploadPath(localPath)
      const current = fs.statSync(localPath)
      if (fs.realpathSync(localPath) !== initialRealPath || !sameUploadFile(initialStat, current)) {
        throw new ModelScopeError('VERIFY', 'Upload source changed during upload')
      }
    }
    const openVerifiedSource = () => {
      assertUnchanged()
      const fd = fs.openSync(localPath, 'r')
      try {
        if (!sameUploadFile(initialStat, fs.fstatSync(fd))) throw new ModelScopeError('VERIFY', 'Upload source changed before reading')
        assertUnchanged()
        return fd
      } catch (error) { fs.closeSync(fd); throw error }
    }
    const size = initialStat.size
    const onHashProgress = (p) => this._emit(job, { transferredBytes: offset + p.transferred, totalBytes: job.totalBytes || p.total, percent: job.totalBytes ? (offset + p.transferred) / job.totalBytes * 100 : p.percent })
    const chunkManifest = payload.generateChunkManifest ? await generateChunkManifest(localPath, { signal, onProgress: onHashProgress }) : null
    const oid = chunkManifest ? chunkManifest.sha256 : (await this.hashFile(localPath, onHashProgress, signal)).toLowerCase()
    assertUnchanged()
    this._emit(job, { phase: 'checking', totalBytes: job.totalBytes || size, transferredBytes: offset, percent: job.totalBytes ? offset / job.totalBytes * 100 : 0 })
    const useLfs = payload.useLfs !== undefined
      ? Boolean(payload.useLfs)
      : size > 5 * 1024 * 1024 || /\.(zip|7z|rar|bin|ckpt|pt|pth|safetensors|onnx|gguf|mp4|mov|wav|mp3)$/i.test(filePath)
    if (!useLfs) {
      const fd = openVerifiedSource()
      try {
        const content = fs.readFileSync(fd).toString('base64')
        assertUnchanged()
        return { repoType, repoId, revision, filePath, oid: '', sha256: oid, size, uploaded: false, type: 'normal', content, encoding: 'base64', ...(chunkManifest ? { chunkManifest } : {}) }
      } finally { fs.closeSync(fd) }
    }
    const batch = await this._request(`${API_PREFIX}/repos/${pluralResource(repoType)}/${encodeRepoId(repoId)}/info/lfs/objects/batch`, { method: 'POST', json: { operation: 'upload', transfers: ['basic'], objects: [{ oid, size }], ref: { name: revision } }, signal })
    const object = batch?.objects?.[0] || batch?.Objects?.[0]
    const action = object?.actions?.upload || object?.Actions?.upload
    if (action?.href) {
      this._emit(job, { phase: 'transferring', transferredBytes: offset, totalBytes: job.totalBytes || size, percent: job.totalBytes ? offset / job.totalBytes * 100 : 0 })
      const headers = {
        'content-length': String(size),
        'x-request-id': crypto.randomBytes(16).toString('hex'),
        'user-agent': MODELSCOPE_USER_AGENT,
      }
      // ModelScope's LFS service requires the same login cookie as the batch API.
      // Keep credentials off third-party storage URLs; their action headers are authoritative.
      const token = this.tokenStore.get()
      if (token && isTrustedModelScopeUrl(action.href, this.baseUrl)) {
        headers.authorization = `Bearer ${token}`
        headers.cookie = `m_session_id=${token}`
      }
      Object.assign(headers, action.upload_header || action.uploadHeader || action.header || action.headers || {})
      this._log('lfs.put.start', {
        pid: process.pid,
        url: diagnosticUrl(action.href),
        repoId,
        filePath,
        size,
        authorizationAttached: Boolean(headers.authorization),
        cookieAttached: Boolean(headers.cookie),
        tokenFingerprint: tokenFingerprint(headers.authorization),
      })
      // Pin the validated file descriptor: a later path/symlink replacement must
      // never switch the upload stream to a different file.
      const source = fs.createReadStream(localPath, { fd: openVerifiedSource(), autoClose: true })
      let upload
      try { upload = this.streamRequest(action.href, { method: 'PUT', headers, body: source, signal, retry: { limit: 0 } }) }
      catch (error) { source.destroy(); throw error }
      let transferred = 0; let responseOk = false; let sourceEnded = false; let settled = false
      const finish = (resolve, reject, error) => {
        if (settled) return
        if (error) { settled = true; reject(error); return }
        if (responseOk && sourceEnded) { settled = true; resolve() }
      }
      const abortSource = () => { try { source.destroy(new Error('AbortError')) } catch {} }
      signal.addEventListener('abort', abortSource, { once: true })
      source.on('data', (chunk) => { transferred += chunk.length; const current = offset + transferred; this._emit(job, { transferredBytes: current, totalBytes: job.totalBytes || size, percent: (job.totalBytes || size) ? current / (job.totalBytes || size) * 100 : 100 }) })
      await new Promise((resolve, reject) => {
        source.on('end', () => { sourceEnded = true; signal.removeEventListener('abort', abortSource); job._transferBase = offset + size; finish(resolve, reject) })
        source.on('error', reject); upload.on('error', reject)
        upload.on('response', (response) => {
          if (response.statusCode >= 400) {
            this._log('lfs.put.failed', {
              pid: process.pid,
              url: diagnosticUrl(action.href),
              repoId,
              filePath,
              statusCode: response.statusCode,
              responseHeaders: {
                requestId: response.headers?.['x-request-id'] || response.headers?.['x-requestid'],
                contentType: response.headers?.['content-type'],
              },
            })
            finish(resolve, reject, new ModelScopeError('API', `LFS upload failed (HTTP ${response.statusCode})`, {
              url: diagnosticUrl(action.href),
              statusCode: response.statusCode,
            }))
          } else {
            this._log('lfs.put.succeeded', {
              pid: process.pid,
              url: diagnosticUrl(action.href),
              repoId,
              filePath,
              statusCode: response.statusCode,
            })
            responseOk = true
            finish(resolve, reject)
          }
        })
      }).finally(() => {
        signal.removeEventListener('abort', abortSource)
        source.destroy()
        if (!responseOk || !sourceEnded) upload.destroy?.()
      })
    }
    assertUnchanged()
    return { repoType, repoId, revision, filePath, oid, sha256: oid, size, uploaded: Boolean(action?.href), type: 'lfs', ...(chunkManifest ? { chunkManifest } : {}) }
  }

  uploadFolder(payload = {}) {
    const rawLocalPath = String(payload.localPath || '').trim()
    if (!rawLocalPath) throw new ModelScopeError('VALIDATION', 'localPath is required')
    const root = path.resolve(rawLocalPath); if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new ModelScopeError('NOT_FOUND', 'localPath does not point to a folder')
    this._assertUploadPath(root)
    const remoteRoot = validateRepoPath(payload.path || '', { allowEmpty: true })
    const files = []
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isSymbolicLink()) throw new ModelScopeError('VALIDATION', `Folder contains a symbolic link: ${entry.name}`)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && !isReservedFolderUploadFile(entry.name)) files.push(full)
      }
    }
    walk(root)
    return this._startJob('upload', async ({ job, signal }) => {
      job.totalBytes = files.reduce((total, file) => total + fs.statSync(file).size, 0)
      job._transferBase = 0
      const results = []
      for (const file of files) {
        const relativePath = path.relative(root, file).replace(/\\/g, '/')
        const filePath = remoteRoot ? `${remoteRoot}/${relativePath}` : relativePath
        const result = await this._uploadFileNow({ ...payload, localPath: file, filePath, revision: validateRevision(payload.revision || 'master'), repoType: normalizeRepoType(payload.repoType), repoId: validateRepoId(payload.repoId) }, job, signal)
        results.push(result)
      }
      const repoType = normalizeRepoType(payload.repoType)
      const repoId = validateRepoId(payload.repoId)
      const revision = validateRevision(payload.revision || 'master')
      const manifest = createFolderManifest({
        repoType,
        repoId,
        revision,
        sourcePath: remoteRoot,
        files: results.map((result) => ({
          path: remoteRoot ? path.posix.relative(remoteRoot, result.filePath) : result.filePath,
          sizeBytes: result.size,
          sha256: result.sha256,
        })),
      })
      if (payload.commitMessage) {
        this._emit(job, { phase: 'committing' })
        const manifestContent = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')
        await this.createCommit({
          repoType,
          repoId,
          revision,
          message: payload.commitMessage,
          expectedRevision: payload.expectedRevision,
          operations: [
            ...results.map((r) => ({ action: 'add', path: r.filePath, oid: r.oid, sha256: r.sha256, size: r.size, type: r.type, content: r.content, encoding: r.encoding })),
            {
              action: 'add',
              path: remoteRoot ? `${remoteRoot}/${FOLDER_MANIFEST_NAME}` : FOLDER_MANIFEST_NAME,
              type: 'normal',
              size: manifestContent.length,
              content: manifestContent.toString('base64'),
              encoding: 'base64',
            },
          ],
          signal,
        })
      }
      return { files: results, manifest, directorySha256: manifest.directorySha256 }
    }, { repoId: payload.repoId, filePath: '' })
  }

  // Main-process capability: never expose this method as a renderer IPC command.
  // Only the native file picker may grant an exception to allowedUploadRoots.
  authorizeUploadFile(localPath) {
    if (typeof localPath !== 'string' || !localPath.trim()) throw new ModelScopeError('VALIDATION', 'localPath is required')
    const resolved = path.resolve(localPath)
    const realPath = fs.realpathSync(resolved)
    const stat = fs.statSync(realPath)
    if (!stat.isFile()) throw new ModelScopeError('VALIDATION', 'localPath does not point to a file')
    this.authorizedUploadFiles.set(resolved, { realPath, stat })
    return { localPath: resolved, name: path.basename(resolved), size: stat.size }
  }

  _assertUploadPath(target) {
    const selectedPath = path.resolve(target)
    const authorization = this.authorizedUploadFiles.get(selectedPath)
    if (authorization) {
      try {
        const realPath = fs.realpathSync(selectedPath)
        const stat = fs.statSync(realPath)
        if (realPath === authorization.realPath && stat.isFile() && sameUploadFile(authorization.stat, stat)) return
      } catch { /* Missing or replaced selections must be selected again. */ }
      this.authorizedUploadFiles.delete(selectedPath)
      throw new ModelScopeError('VERIFY', 'Upload source changed after selection; please select the file again')
    }
    if (!this.allowedUploadRoots) return
    const roots = typeof this.allowedUploadRoots === 'function' ? this.allowedUploadRoots() : this.allowedUploadRoots
    const resolved = path.resolve(target); const allowed = (Array.isArray(roots) ? roots : []).map((root) => path.resolve(String(root || ''))).filter(Boolean)
    if (allowed.length && !allowed.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) throw new ModelScopeError('VALIDATION', 'Upload source is outside an allowed resource directory')
    try {
      const real = fs.realpathSync(resolved)
      if (allowed.length && !allowed.some((root) => real === root || real.startsWith(`${root}${path.sep}`))) throw new ModelScopeError('VALIDATION', 'Upload source symlink escapes allowed directory')
    } catch (error) { if (error instanceof ModelScopeError) throw error }
  }

  deleteFile(payload = {}) {
    const type = normalizeRepoType(payload.repoType); const id = validateRepoId(payload.repoId); const filePath = validateRepoPath(payload.filePath)
    const revision = validateRevision(payload.revision || 'master')
    const endpoint = type === 'dataset' ? `${API_PREFIX}/datasets/${encodeRepoId(id)}/repo` : `${API_PREFIX}/models/${encodeRepoId(id)}/file`
    return this._request(endpoint, { method: 'DELETE', query: { FilePath: filePath, ...(type === 'model' ? { Revision: revision } : {}) } })
  }
}

module.exports = { ModelScopeClient, ModelScopeError, ModelScopeTokenStore, normalizeRepoType, validateRepoId, validateRevision, validateRepoPath, parseModelScopeModelUrl }
