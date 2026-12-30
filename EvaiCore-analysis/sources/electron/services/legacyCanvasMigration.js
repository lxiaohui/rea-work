const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { fileURLToPath } = require('url')
const { CanvasRepositoryError } = require('./canvasProjectRepository')
const { canvasAssetUrl } = require('./canvasAssetProtocol')
const { readMigrationJson } = require('./canvasMigrationDeadline')

const VERSION = 1
const digest = value => crypto.createHash('sha256').update(value).digest('hex')
const legacyProjectId = id => `legacy-${digest(String(id)).slice(0, 40)}`
const number = (value, fallback = 0) => Number.isFinite(value) ? value : fallback
const dimension = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback
const timestamp = value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : Date.now()
const plain = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const extensionMime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.ogg': 'video/ogg' }

function localMediaReference(url) {
  if (url.startsWith('file:')) return { filePath: fileURLToPath(url) }
  let raw = url
  if (/^https?:/i.test(url)) {
    const parsed = new URL(url)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return null
    // Do not normalize pathname with URL before checking dot segments.
    raw = url.replace(/^https?:\/\/[^/]+/i, '')
  }
  if (!raw.startsWith('/api/file/')) {
    if (raw.startsWith('/') || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(url)) throw new Error('无法识别旧本地媒体地址')
    return null
  }
  const filename = decodeURIComponent(raw.slice('/api/file/'.length).split(/[?#]/)[0])
  if (!filename || filename === '.' || filename === '..' || /[\\/\x00-\x1f]/.test(filename)) throw new Error('旧媒体路径无效')
  return { filename }
}

async function findLocalMedia(reference, roots) {
  for (const root of roots) {
    const candidate = reference.filePath ? path.resolve(reference.filePath) : path.resolve(root, reference.filename)
    try {
      const realRoot = await fs.promises.realpath(root)
      const realFile = await fs.promises.realpath(candidate)
      const relative = path.relative(realRoot, realFile)
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue
      const stat = await fs.promises.stat(realFile)
      if (stat.isFile()) return { path: realFile, stat }
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error }
  }
  throw new Error('旧媒体文件不存在，请检查素材目录后重启重试')
}

async function materializeMedia(repository, url, kind, mimeType, roots, signal, onActivity) {
  signal?.throwIfAborted()
  if (!url || typeof url !== 'string') throw new Error('旧媒体没有有效地址')
  const local = localMediaReference(url)
  const inferredMime = mimeType?.startsWith(`${kind}/`) ? mimeType : extensionMime[path.extname(url.split(/[?#]/)[0]).toLowerCase()] || (kind === 'video' ? 'video/mp4' : 'image/png')
  if (local) {
    const file = await findLocalMedia(local, roots)
    const key = `${kind}:legacy-${digest(JSON.stringify([file.path, file.stat.size, file.stat.mtimeMs]))}`
    const entry = await repository.importLegacyAssetFile(key, file.path, inferredMime, signal, onActivity)
    return { content: canvasAssetUrl(key), storageKey: key, bytes: entry.size, mimeType: entry.mimeType }
  }
  if (/^data:/i.test(url)) {
    const match = /^data:((?:image|video)\/[\w.+-]+)(;base64)?,([\s\S]*)$/i.exec(url)
    if (!match || !match[1].toLowerCase().startsWith(`${kind}/`)) throw new Error('旧媒体内嵌格式无效')
    if (match[2] && !/^[A-Za-z0-9+/]*={0,2}$/.test(match[3])) throw new Error('旧媒体内嵌内容损坏')
    const bytes = match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]))
    if (!bytes.length) throw new Error('旧媒体内嵌内容为空')
    const key = `${kind}:legacy-${digest(bytes)}`
    const existing = repository.loadAssetIndex().assets[key]
    if (!existing) repository.writeAsset({ storageKey: key, bytes, mimeType: match[1] })
    return { content: canvasAssetUrl(key), storageKey: key, bytes: bytes.length, mimeType: match[1] }
  }
  const parsed = new URL(url)
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('旧媒体地址不受支持')
  return { content: url, mimeType: inferredMime }
}

async function convertProject(repository, source, roots, onMedia, signal, onActivity) {
  const data = plain(source.data)
  if (data.elements !== undefined && !Array.isArray(data.elements)) throw new Error('旧画布元素数据损坏')
  const files = plain(data.files)
  const nodes = []
  const ids = new Set()
  let unsupported = 0
  let processed = 0
  for (const element of data.elements || []) {
    if (++processed % 64 === 0) await new Promise(resolve => setImmediate(resolve))
    signal?.throwIfAborted()
    onActivity?.()
    if (!element || typeof element !== 'object' || element.isDeleted) continue
    const custom = plain(element.customData)
    if (custom.aicanvaschatGenerator || custom.aicanvaschatGenerationTask || /^(generator|generation-task):\/\//i.test(element.link || '')) { unsupported++; continue }
    const file = plain(files[element.fileId])
    const customUrl = typeof custom.mediaUrl === 'string' ? custom.mediaUrl.trim() : ''
    const fileUrl = typeof file.dataURL === 'string' ? file.dataURL.trim() : ''
    const link = typeof element.link === 'string' ? element.link.trim() : ''
    const videoUrl = custom.mediaType === 'video' ? customUrl || fileUrl || link : (file.mimeType?.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogg)(?:[?#]|$)/i.test(fileUrl || link)) ? fileUrl || link : ''
    const imageUrl = element.type === 'image' ? fileUrl || customUrl : custom.mediaType === 'image' ? customUrl || fileUrl || link : element.type === 'embeddable' && (/^data:image\//.test(link) || /\.(png|jpe?g|webp|gif|bmp|svg)(?:[?#]|$)/i.test(link)) ? link : ''
    let type, metadata
    if (videoUrl || imageUrl) {
      type = videoUrl ? 'video' : 'image'
      onMedia?.(nodes.length)
      metadata = { ...(await materializeMedia(repository, videoUrl || imageUrl, type, file.mimeType, roots, signal, onActivity)), status: 'success', naturalWidth: number(custom.width || custom.naturalWidth || file.width), naturalHeight: number(custom.height || custom.naturalHeight || file.height) }
    } else if (element.type === 'image' || custom.mediaType === 'video' || element.type === 'video') {
      throw new Error('旧媒体缺少文件或地址')
    } else if (element.type === 'text') {
      type = 'text'; metadata = { content: String(element.text || element.originalText || ''), fontSize: dimension(element.fontSize, 20), status: 'success' }
    } else { unsupported++; continue }
    const rawId = String(element.id || `element-${nodes.length}`)
    if (ids.has(rawId)) continue
    ids.add(rawId)
    const title = String(custom.title || file.name || (type === 'text' ? '文本' : type === 'video' ? '视频' : '图片'))
    const node = { id: `legacy-node-${digest(rawId).slice(0, 32)}`, type, title, position: { x: number(element.x), y: number(element.y) }, width: dimension(element.width, 480), height: dimension(element.height, type === 'text' ? 180 : 320), metadata }
    if (type === 'image') {
      // Match the new canvas's normal image import limit (fitNodeSize: 640px).
      // Only the display frame changes; original media and its dimensions remain.
      const scale = Math.min(1, 640 / node.width, 640 / node.height)
      const width = node.width * scale
      const height = node.height * scale
      node.position.x += (node.width - width) / 2
      node.position.y += (node.height - height) / 2
      node.width = width
      node.height = height
      node.metadata.legacyDisplaySizeVersion = 1
    }
    nodes.push(node)
  }
  // The renderer sizes and centers the imported materials once it knows the
  // actual canvas bounds. Do not carry Excalidraw's old zoom/scroll into it.
  return { id: legacyProjectId(source.id), title: String(source.name || '旧画布'), createdAt: new Date(timestamp(source.created_at)).toISOString(), updatedAt: new Date(timestamp(source.updated_at)).toISOString(), nodes, connections: [], chatSessions: [], activeChatId: null, backgroundMode: 'lines', showImageInfo: false, viewport: { x: 0, y: 0, k: 1 }, legacyCanvasMigration: { version: VERSION, sourceId: String(source.id), unsupportedElements: unsupported } }
}

async function migrateLegacyCanvases(repository, source, onProgress = () => {}, { signal, onActivity } = {}) {
  signal?.throwIfAborted()
  repository.ensureLayout()
  // Only migration-owned temporary names are eligible. No recursive deletion or
  // source-directory cleanup: the old files remain the recovery source.
  for (const entry of await fs.promises.readdir(repository.globalAssetFiles, { withFileTypes: true })) {
    signal?.throwIfAborted()
    if (entry.isFile() && /^[a-f0-9]{64}\.bin\.import-[a-f0-9-]{36}\.tmp$/.test(entry.name)) {
      await fs.promises.unlink(path.join(repository.globalAssetFiles, entry.name))
      onActivity?.()
    }
  }
  const migrationRoot = path.join(repository.root, 'migrations', 'legacy-v1')
  const statePath = path.join(migrationRoot, 'state.json')
  const state = repository.readJson(statePath) || { version: VERSION, projects: {} }
  if (state.version !== VERSION || !state.projects || Array.isArray(state.projects) || typeof state.projects !== 'object') throw new Error('旧画布迁移记录无效，已停止迁移以保留原数据')
  state.projects = Object.assign(Object.create(null), state.projects)
  const listing = await source.list()
  signal?.throwIfAborted()
  onActivity?.()
  if (!Array.isArray(listing.projects) || !Array.isArray(listing.mediaRoots) || listing.mediaRoots.some(root => typeof root !== 'string' || !path.isAbsolute(root))) throw new Error('旧画布迁移源数据无效')
  const report = { status: 'running', total: listing.projects.length, completed: 0, failed: 0, errors: [], current: '' }
  onProgress({ ...report })
  for (const summary of listing.projects) {
    signal?.throwIfAborted()
    const sourceId = String(summary.id)
    const projectId = legacyProjectId(sourceId)
    const previous = Object.hasOwn(state.projects, sourceId) ? state.projects[sourceId] : undefined
    if (previous?.status === 'completed') { report.completed++; onActivity?.(); continue }
    // Failed imports are optional history, not work to repeat on every launch.
    // Keep their original records and media untouched while new storage stays usable.
    if (previous?.status === 'failed') {
      report.failed++
      report.errors.push({ sourceId, name: String(summary.name || '旧画布'), message: previous.message })
      onActivity?.()
      continue
    }
    report.current = String(summary.name || '旧画布')
    onProgress({ ...report })
    let committed = false
    try {
      // The document marker closes the crash window between project commit and
      // journal commit. Never replace a document the user may already have edited.
      if (fs.existsSync(repository.projectFile(projectId))) {
        const existing = repository.readProject(projectId)
        if (existing.document.legacyCanvasMigration?.sourceId !== sourceId) throw new Error('迁移项目 ID 冲突，已有项目未改动')
        committed = true
      } else {
        const original = await source.read(sourceId)
        signal?.throwIfAborted()
        onActivity?.()
        if (!original || String(original.id) !== sourceId) throw new Error('旧画布读取结果不匹配')
        const backup = path.join(migrationRoot, 'backups', `${projectId}.json`)
        if (!fs.existsSync(backup)) repository.atomicWrite(backup, JSON.stringify(original))
        const document = await convertProject(repository, original, listing.mediaRoots, () => onProgress({ ...report }), signal, onActivity)
        signal?.throwIfAborted()
        repository.createProject({ projectId, name: document.title, document, createdAt: Date.parse(document.createdAt), updatedAt: Date.parse(document.updatedAt) })
        committed = true
      }
      state.projects[sourceId] = { projectId, status: 'completed', completedAt: Date.now() }
      repository.atomicWrite(statePath, JSON.stringify(state, null, 2))
      report.completed++
      onActivity?.()
    } catch (error) {
      // App shutdown interrupts work rather than making the project a failed import.
      if (signal?.aborted && signal.reason?.code !== 'TIMEOUT') throw error
      report.failed++
      const message = [error.message || String(error), ...(listing.warnings || [])].join('；')
      report.errors.push({ sourceId, name: report.current, message })
      // A journal write failure cannot turn an already published project into a
      // pending import. Retry the completion record, preserving its document.
      state.projects[sourceId] = { projectId, status: committed ? 'completed' : 'failed', message }
      try { repository.atomicWrite(statePath, JSON.stringify(state, null, 2)) } catch { /* Retry from document markers next launch. */ }
      if (signal?.aborted) throw error
    }
    onProgress({ ...report, errors: [...report.errors] })
    await new Promise(resolve => setImmediate(resolve))
  }
  report.status = report.failed ? 'partial' : report.total ? 'completed' : 'empty'
  report.current = ''
  onProgress({ ...report, errors: [...report.errors] })
  return report
}

function createLegacyCanvasSource(apiBase, token, fetcher = fetch, signal, onActivity) {
  const base = new URL(apiBase)
  if (base.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new CanvasRepositoryError('VALIDATION', 'Legacy source must use the local desktop API')
  async function read(route) {
    const response = await fetcher(new URL(route, base), { headers: token ? { 'x-evai-local-token': token } : {}, signal: signal || AbortSignal.timeout(60_000), redirect: 'error' })
    if (!response.ok) throw new Error(`读取旧画布失败 (${response.status})`)
    return readMigrationJson(response, onActivity)
  }
  return { list: () => read('/api/legacy-canvas/projects'), read: id => read(`/api/legacy-canvas/projects/${encodeURIComponent(id)}`) }
}

module.exports = { migrateLegacyCanvases, createLegacyCanvasSource, legacyProjectId }
