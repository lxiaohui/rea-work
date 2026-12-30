const path = require('path')
const fs = require('fs').promises
const crypto = require('crypto')
const { ModelScopeClient } = require('../modelscope/modelScopeClient')
const { validateChunkManifest } = require('../services/chunkManifest')

class ComfyUICatalogError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'ComfyUICatalogError'
    this.code = code
    this.details = details
  }
}

function requiredString(value, field) {
  const result = typeof value === 'string' ? value.trim() : ''
  if (!result) throw new ComfyUICatalogError('VALIDATION', `${field} 不能为空`)
  return result
}

function optionalString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requiredBytes(value, field) {
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new ComfyUICatalogError('VALIDATION', `${field} 必须是正整数`)
  }
  return result
}

function optionalBytes(value, field) {
  if (value === undefined || value === null || value === '') return 0
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result < 0) throw new ComfyUICatalogError('VALIDATION', `${field} 必须是非负整数`)
  return result
}

function sha256(value, field) {
  const result = requiredString(value, field).replace(/^sha256:/i, '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(result)) throw new ComfyUICatalogError('VALIDATION', `${field} 不是有效 SHA-256`)
  return result
}

function httpUrl(value, field) {
  const raw = requiredString(value, field)
  let parsed
  try { parsed = new URL(raw) } catch { throw new ComfyUICatalogError('VALIDATION', `${field} 不是有效 URL`) }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new ComfyUICatalogError('VALIDATION', `${field} 只能使用 HTTP 或 HTTPS`)
  return raw
}

function normalizeMirror(raw, index, environmentKey, archiveSizeBytes, archiveSha256) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ComfyUICatalogError('VALIDATION', `${environmentKey}.mirrors[${index}] 格式无效`)
  }
  const sizeBytes = requiredBytes(raw.sizeBytes, `${environmentKey}.mirrors[${index}].sizeBytes`)
  const checksum = sha256(raw.sha256, `${environmentKey}.mirrors[${index}].sha256`)
  if (sizeBytes !== archiveSizeBytes || checksum !== archiveSha256) {
    throw new ComfyUICatalogError('VALIDATION', `${environmentKey} 的镜像元数据与环境包不一致`)
  }
  return {
    id: optionalString(raw.id) || `mirror-${index}`,
    url: httpUrl(raw.url, `${environmentKey}.mirrors[${index}].url`),
    priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : index,
    sizeBytes,
    sha256: checksum,
  }
}

function validateCatalog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ComfyUICatalogError('VALIDATION', '环境目录必须是对象')
  if (Number(raw.schemaVersion) !== 1) throw new ComfyUICatalogError('VALIDATION', '不支持的环境目录版本')
  if (!Array.isArray(raw.environments)) throw new ComfyUICatalogError('VALIDATION', '环境目录缺少 environments 数组')
  const keys = new Set()
  const environments = raw.environments.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ComfyUICatalogError('VALIDATION', `environments[${index}] 格式无效`)
    const environmentId = requiredString(item.environmentId, `environments[${index}].environmentId`)
    const releaseVersion = requiredString(item.releaseVersion, `environments[${index}].releaseVersion`)
    const key = `${environmentId}@${releaseVersion}`
    if (keys.has(key)) throw new ComfyUICatalogError('VALIDATION', `重复的环境版本：${key}`)
    keys.add(key)
    const archiveSizeBytes = requiredBytes(item.archiveSizeBytes, `${key}.archiveSizeBytes`)
    const installedSizeBytes = requiredBytes(item.installedSizeBytes, `${key}.installedSizeBytes`)
    const rollbackReserveBytes = optionalBytes(item.rollbackReserveBytes, `${key}.rollbackReserveBytes`)
    const archiveSha256 = sha256(item.sha256, `${key}.sha256`)
    let chunkManifest
    if (item.chunkManifest != null) {
      try { chunkManifest = validateChunkManifest(item.chunkManifest, { sizeBytes: archiveSizeBytes, sha256: archiveSha256 }) }
      catch (error) { throw new ComfyUICatalogError('VALIDATION', `${key}: ${error.message}`) }
    }
    const mirrors = (Array.isArray(item.mirrors) ? item.mirrors : [])
      .map((mirror, mirrorIndex) => normalizeMirror(mirror, mirrorIndex, key, archiveSizeBytes, archiveSha256))
      .sort((left, right) => left.priority - right.priority)
    if (!mirrors.length) throw new ComfyUICatalogError('VALIDATION', `${key} 至少需要一个下载镜像`)
    const accelerator = optionalString(item.accelerator)
    if (accelerator && !['cuda', 'cpu'].includes(accelerator)) throw new ComfyUICatalogError('VALIDATION', `${key}.accelerator 无效`)
    const channel = optionalString(item.channel) || 'stable'
    if (!['stable', 'preview', 'deprecated'].includes(channel)) throw new ComfyUICatalogError('VALIDATION', `${key}.channel 无效`)
    return {
      environmentId,
      releaseVersion,
      title: requiredString(item.title, `${key}.title`),
      description: optionalString(item.description),
      platform: requiredString(item.platform, `${key}.platform`),
      accelerator: accelerator || undefined,
      plugins: Array.isArray(item.plugins) ? item.plugins.map((plugin, pluginIndex) => requiredString(plugin, `${key}.plugins[${pluginIndex}]`)) : [],
      entrypoint: requiredString(item.entrypoint, `${key}.entrypoint`).replace(/^[/\\]+/, ''),
      archiveSizeBytes,
      installedSizeBytes,
      rollbackReserveBytes,
      sha256: archiveSha256,
      ...(chunkManifest ? { chunkManifest } : {}),
      recommended: Boolean(item.recommended),
      channel,
      mirrors,
    }
  })
  return {
    schemaVersion: 1,
    catalogVersion: requiredString(raw.catalogVersion, 'catalogVersion'),
    generatedAt: requiredString(raw.generatedAt, 'generatedAt'),
    environments,
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

class ComfyUICatalogRepository {
  constructor(options = {}) {
    const root = requiredString(options.root, 'root')
    if (!path.isAbsolute(root)) throw new ComfyUICatalogError('VALIDATION', 'root 必须是绝对路径')
    this.root = path.resolve(root)
    this.modelScope = options.modelScope || new ModelScopeClient(options.modelScopeOptions || {})
    this.manifestUrl = options.manifestUrl || process.env.COMFYUI_CATALOG_URL || null
    this.manifest = options.manifest || { repoType: 'model', repoId: 'lmh2025/ComfyUI_0829', revision: 'master', filePath: 'catalog.json' }
    this.request = options.request || null
    this.cacheTtlMs = options.cacheTtlMs ?? 30 * 60 * 1000
    this.retryDelayMs = options.retryDelayMs ?? 30 * 1000
    this.now = options.now || Date.now
    this.cachePath = path.join(this.root, 'environment-catalog', 'last-verified.json')
    this.cacheIdentity = JSON.stringify({ manifestUrl: this.manifestUrl, manifest: this.manifest })
    this.cached = null
    this.cacheRead = null
    this.remoteRead = null
    this.cacheWrite = Promise.resolve()
    this.invalidation = null
    this.epoch = 0
    this.retryAt = 0
    this.lastError = null
  }

  async _fetchRemote() {
    if (this.request) return this.request(this.manifest)
    const url = this.manifestUrl || await this.modelScope.getDownloadUrl(this.manifest)
    let response
    try { response = await fetch(url) } catch (error) {
      throw new ComfyUICatalogError('NETWORK', '下载 ComfyUI 环境目录失败', { cause: error })
    }
    if (!response.ok) throw new ComfyUICatalogError('NETWORK', `下载 ComfyUI 环境目录失败，HTTP ${response.status}`)
    try { return await response.json() } catch (error) {
      throw new ComfyUICatalogError('NETWORK', 'ComfyUI 环境目录不是有效 JSON', { cause: error })
    }
  }

  async _readCache() {
    if (!this.cacheRead) {
      this.cacheRead = (async () => {
        try {
          const saved = JSON.parse(await fs.readFile(this.cachePath, 'utf8'))
          if (saved.identity !== this.cacheIdentity || !Number.isFinite(saved.checkedAt) || saved.checkedAt < 0) return
          this.cached = { catalog: validateCatalog(saved.catalog), checkedAt: saved.checkedAt, invalidated: saved.invalidated === true }
        } catch {
          // Missing or invalid cache is never used as an offline fallback.
        }
      })()
    }
    return this.cacheRead
  }

  _isFresh() {
    const age = this.cached ? this.now() - this.cached.checkedAt : Infinity
    return !this.cached?.invalidated && age >= 0 && age < this.cacheTtlMs
  }

  _cachedResult() {
    return { catalog: this.cached.catalog, checkedAt: this.cached.checkedAt, source: 'cache', stale: !this._isFresh() }
  }

  _writeCache(snapshot) {
    // Serialize writes so invalidation always lands after any older pending write.
    const bytes = JSON.stringify({ identity: this.cacheIdentity, ...snapshot })
    this.cacheWrite = this.cacheWrite.then(async () => {
      const temporary = `${this.cachePath}.${crypto.randomUUID()}.tmp`
      try {
        await fs.mkdir(path.dirname(this.cachePath), { recursive: true })
        await fs.writeFile(temporary, bytes)
        await fs.rename(temporary, this.cachePath)
      } catch {
        // Directory cache persistence must not turn a successful remote read into an error.
      } finally {
        await fs.unlink(temporary).catch(() => {})
      }
    })
    return this.cacheWrite
  }

  async _refreshRemote(epoch) {
    try {
      const catalog = validateCatalog(await this._fetchRemote())
      if (epoch !== this.epoch) return this.load()
      const snapshot = { catalog, checkedAt: this.now() }
      this.cached = snapshot
      await this._writeCache(snapshot)
      if (epoch !== this.epoch) return this.load()
      this.lastError = null
      this.retryAt = 0
      return { ...snapshot, source: 'remote', stale: false }
    } catch (error) {
      if (epoch !== this.epoch) return this.load()
      this.lastError = error
      this.retryAt = this.now() + this.retryDelayMs
      if (this.cached) return this._cachedResult()
      throw error
    }
  }

  async load(options = {}) {
    await this._readCache()
    while (this.invalidation) await this.invalidation
    if (this.remoteRead) return clone(await this.remoteRead)
    if (!options.refresh) {
      if (this._isFresh()) return clone(this._cachedResult())
      if (this.now() < this.retryAt) {
        if (this.cached) return clone(this._cachedResult())
        if (this.lastError) throw this.lastError
      }
    }
    const pending = this._refreshRemote(this.epoch)
    this.remoteRead = pending
    try {
      return clone(await pending)
    } finally {
      if (this.remoteRead === pending) this.remoteRead = null
    }
  }

  async get(options = {}) { return this.load(options) }

  async refresh() { return this.load({ refresh: true }) }

  async invalidate() {
    this.epoch++
    this.remoteRead = null
    this.retryAt = 0
    this.lastError = null
    const previous = this.invalidation
    const pending = (async () => {
      if (previous) await previous
      await this._readCache()
      if (this.cached) {
        this.cached = { ...this.cached, invalidated: true }
        await this._writeCache(this.cached)
      }
    })()
    this.invalidation = pending
    try {
      await pending
    } finally {
      if (this.invalidation === pending) this.invalidation = null
    }
  }
}

module.exports = { ComfyUICatalogRepository, ComfyUICatalogError, validateCatalog }
