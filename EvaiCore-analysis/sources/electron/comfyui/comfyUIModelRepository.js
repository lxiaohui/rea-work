const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { downloadToDirectory } = require('../services/downloadManager')
const { EventEmitter } = require('events')
const { statusForPhase, toTaskSnapshot } = require('../services/taskProtocol')

class ComfyUIModelError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details }
}

function safeSegment(value, field) {
  const raw = String(value || '').trim()
  if (!raw || raw.includes('..') || path.isAbsolute(raw) || /[<>:"|?*]/.test(raw)) throw new ComfyUIModelError('VALIDATION', `Invalid ${field}`)
  return raw
}

class ComfyUIModelRepository {
  constructor(options = {}) {
    if (!options.root) throw new ComfyUIModelError('VALIDATION', 'model root is required')
    this.root = path.resolve(options.root)
    this.indexPath = path.join(this.root, 'index.json')
    this.download = options.download || downloadToDirectory
    this.hash = options.hash || (async (file) => {
      const digest = crypto.createHash('sha256')
      for await (const chunk of fs.createReadStream(file)) digest.update(chunk)
      return digest.digest('hex')
    })
    this.tasks = new Map()
    this.emitter = new EventEmitter()
  }

  onProgress(listener) { this.emitter.on('progress', listener); return () => this.emitter.off('progress', listener) }

  _emitTask(task, patch = {}) {
    Object.assign(task, patch, { updatedAt: Date.now() })
    task.status = statusForPhase(task.phase)
    task.progress = { transferredBytes: task.transferredBytes || 0, totalBytes: task.totalBytes, percent: task.percent, bytesPerSecond: task.bytesPerSecond }
    this.emitter.emit('progress', toTaskSnapshot(task))
  }

  _startTask(kind, metadata, operation) {
    const taskId = `comfyui-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    const task = { taskId, jobId: taskId, kind, phase: 'queued', status: 'queued', transferredBytes: 0, percent: 0, startedAt: Date.now(), updatedAt: Date.now(), ...metadata, controller: new AbortController() }
    this.tasks.set(taskId, task); this._emitTask(task)
    task.promise = Promise.resolve().then(async () => {
      if (task.cancelled) throw new ComfyUIModelError('CANCELLED', '任务已取消')
      this._emitTask(task, { phase: 'preparing' })
      const result = await operation(task, task.controller.signal)
      this._emitTask(task, { phase: 'completed', percent: 100, result })
      return result
    }).catch((error) => {
      const cancelled = error?.code === 'CANCELLED' || task.cancelled
      this._emitTask(task, { phase: cancelled ? 'cancelled' : 'failed', errorCode: error?.code || 'IO', error: String(error?.message || error), message: String(error?.message || error) })
      throw error
    }).finally(() => {
      const cleanup = setTimeout(() => this.tasks.delete(taskId), 30 * 60 * 1000); cleanup.unref?.()
    })
    return { taskId, jobId: taskId }
  }

  startInstallTask(manifest) {
    return this._startTask('comfyui.model-install', { modelId: manifest?.id, filePath: manifest?.filename }, (task, signal) => this.install({ ...manifest, signal, onProgress: (patch) => this._emitTask(task, patch), task }))
  }

  getTask(taskId) {
    const task = this.tasks.get(String(taskId || ''))
    if (!task) throw new ComfyUIModelError('NOT_FOUND', 'ComfyUI task not found')
    return toTaskSnapshot(task)
  }

  waitForTask(taskId) {
    const task = this.tasks.get(String(taskId || ''))
    if (!task) throw new ComfyUIModelError('NOT_FOUND', 'ComfyUI task not found')
    return task.promise
  }

  cancelTask(taskId) {
    const task = this.tasks.get(String(taskId || ''))
    if (!task) throw new ComfyUIModelError('NOT_FOUND', 'ComfyUI task not found')
    task.cancelled = true; task.controller?.abort()
    this._emitTask(task, { phase: 'cancelled', errorCode: 'CANCELLED', error: '任务已取消', message: '任务已取消' })
    return toTaskSnapshot(task)
  }

  load() {
    fs.mkdirSync(this.root, { recursive: true })
    try { const value = JSON.parse(fs.readFileSync(this.indexPath, 'utf8')); return value && typeof value === 'object' ? value : { models: {} } } catch { return { models: {} } }
  }
  save(value) {
    const temp = `${this.indexPath}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8')
    fs.renameSync(temp, this.indexPath)
  }
  list() { return Object.values(this.load().models) }
  modelPath(manifest) {
    const category = safeSegment(manifest.category, 'category')
    const filename = safeSegment(manifest.filename, 'filename')
    return path.join(this.root, category, filename)
  }
  async install(manifest) {
    if (!manifest || !manifest.id || !manifest.downloadUrl || !manifest.sha256 || !Number.isInteger(manifest.size) || manifest.size <= 0) throw new ComfyUIModelError('VALIDATION', 'Invalid model manifest')
    const destination = this.modelPath(manifest)
    const directory = path.dirname(destination)
    fs.mkdirSync(directory, { recursive: true })
    const temp = `${destination}.part`
    manifest.onProgress?.({ phase: 'transferring' })
    const result = await this.download({ url: manifest.downloadUrl, directory, filename: path.basename(temp), signal: manifest.signal, onProgress: (progress) => manifest.onProgress?.({ phase: 'transferring', transferredBytes: progress.transferred || 0, totalBytes: progress.total, percent: progress.percent, bytesPerSecond: progress.bytesPerSecond }) })
    const source = result?.path || temp
    if (!result?.ok && !fs.existsSync(source)) throw new ComfyUIModelError('IO', result?.error || 'Model download failed')
    if (manifest.task?.cancelled) throw new ComfyUIModelError('CANCELLED', '任务已取消')
    const size = fs.statSync(source).size
    manifest.onProgress?.({ phase: 'verifying' })
    const actual = (await this.hash(source)).toLowerCase()
    if (size !== manifest.size || actual !== String(manifest.sha256).toLowerCase().replace(/^sha256:/, '')) {
      throw new ComfyUIModelError('VERIFY', 'Model checksum mismatch', { expected: manifest.sha256, actual, size })
    }
    fs.renameSync(source, destination)
    const index = this.load(); index.models[manifest.id] = { ...manifest, storagePath: destination, installedAt: Date.now() }; this.save(index)
    return index.models[manifest.id]
  }
  verify(modelId) {
    const item = this.load().models[String(modelId || '')]
    if (!item) throw new ComfyUIModelError('NOT_FOUND', 'Model not found')
    const ok = fs.existsSync(item.storagePath) && fs.statSync(item.storagePath).size === item.size
    return { ok, model: item }
  }
}

module.exports = { ComfyUIModelRepository, ComfyUIModelError }
