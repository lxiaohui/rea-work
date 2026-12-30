const path = require('path')
const { Worker } = require('worker_threads')
const { CanvasRepositoryError } = require('./canvasProjectRepository')
const { admissionLimits, measureMessage } = require('./canvasWorkerAdmission')

const REPOSITORY_METHODS = Object.freeze([
  'beginProjectWrite', 'appendProjectChunk', 'commitProjectWrite', 'abortProjectWrite', 'beginProjectRead', 'readProjectChunk', 'endProjectRead',
  'listProjects', 'createProject', 'readProject', 'saveProject', 'renameProject', 'deleteProject',
  'startCanvasRun', 'updateCanvasRun', 'listCanvasRuns', 'listAssets', 'listAssetCatalog',
  'saveAssetCatalog', 'deleteCatalogAsset', 'writeAsset', 'writeAssetAndCatalog',
  'writeAssetsAndCatalog', 'readAsset', 'deleteAsset', 'cleanupUnusedAssets', 'readSetting', 'saveSetting',
  'writeMediaRequest', 'readMediaRequest', 'deleteMediaRequest',
  'importAssetFile', 'beginAssetImport', 'appendAssetImport', 'commitAssetImport', 'abortAssetImport',
  'beginAssetCatalogImport', 'appendAssetCatalogImport', 'commitAssetCatalogImport', 'abortAssetCatalogImport',
  'prepareAssetUploadCopy',
])

const PROJECT_ID_METHODS = new Set(['readProject', 'saveProject', 'renameProject', 'deleteProject', 'startCanvasRun', 'updateCanvasRun', 'listCanvasRuns'])
function operationMetadata(method, args) {
  const metadata = { operation: method }
  const projectId = method === 'createProject' ? args[0]?.projectId : PROJECT_ID_METHODS.has(method) ? args[0] : undefined
  if (typeof projectId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(projectId)) metadata.projectId = projectId
  // Never stringify a document just for diagnostics: that duplicates the very
  // allocation that can exhaust the heap. Count only already available bytes.
  const payload = method === 'writeMediaRequest' ? args[1] : ['writeAsset', 'writeAssetAndCatalog'].includes(method) ? args[0]?.bytes : undefined
  if (typeof payload === 'string') metadata.payloadBytes = Buffer.byteLength(payload)
  else if (ArrayBuffer.isView(payload) || payload instanceof ArrayBuffer) metadata.payloadBytes = payload.byteLength
  return metadata
}

function createCanvasRepositoryWorker(userDataDir, options = {}) {
  const {
    workerFactory = (file, config) => new Worker(file, config),
    now = Date.now,
    onDiagnostic = (diagnostic) => console.error('[CanvasStorage] Worker failure:', diagnostic),
    restartBackoffMs = 1000,
    restartWindowMs = 60000,
    maxRestarts = 3,
    admissionLimits: limitOverrides,
    ...workerOptions
  } = options
  const limits = admissionLimits(limitOverrides)
  const failures = []
  const live = new Set()
  let current
  let id = 0
  let closing = false
  let closePromise

  function fail(state, failureKind, exitCode) {
    if (state.failure) return
    state.failure = { failureKind, ...(exitCode === undefined ? {} : { exitCode }) }
    failures.push(now())
    const diagnostic = { ...state.failure, pendingCount: state.pending.size, pendingOperations: [...state.pending.values()].slice(0, 32).map(request => request.metadata) }
    // A logging failure must never prevent pending calls from being rejected.
    try { onDiagnostic(diagnostic) } catch {}
    for (const request of state.pending.values()) {
      request.reject(new CanvasRepositoryError('IO', failureKind === 'memory-limit'
        ? '画布存储内存不足，请重试打开项目'
        : '画布存储进程意外终止，请重试操作', { ...state.failure, ...request.metadata }))
    }
    state.pending.clear()
  }

  function start() {
    const worker = workerFactory(path.join(__dirname, 'canvasRepositoryWorker.js'), { workerData: { userDataDir, ...workerOptions } })
    const state = { worker, pending: new Map(), pendingBytes: 0, failure: null, stopped: false }
    let resolveExit
    state.exited = new Promise(resolve => { resolveExit = resolve })
    const onMessage = (message) => {
      const request = state.pending.get(message.id)
      if (!request) return
      state.pending.delete(message.id)
      if (message.error) request.reject(new CanvasRepositoryError(message.error.code, message.error.message, message.error.details))
      else request.resolve(message.data)
    }
    const onError = (error) => {
      const oom = error.code === 'ERR_WORKER_OUT_OF_MEMORY' || /heap out of memory|reaching memory limit/i.test(error.message || '')
      fail(state, oom ? 'memory-limit' : 'worker-error')
      // Node terminates uncaught worker errors itself. Explicit termination also
      // covers transports that report an error before delivering their exit.
      Promise.resolve(worker.terminate()).catch(() => {})
    }
    const onExit = (code) => {
      state.stopped = true
      if (!closing || state.pending.size) fail(state, 'unexpected-exit', code)
      worker.removeListener('message', onMessage)
      worker.removeListener('error', onError)
      worker.removeListener('exit', onExit)
      live.delete(state)
      resolveExit()
    }
    worker.on('message', onMessage)
    worker.on('error', onError)
    worker.once('exit', onExit)
    live.add(state)
    current = state
    return state
  }

  function available() {
    if (current && !current.failure && !current.stopped) return current
    // Never allow two repository actors to touch the same transaction files.
    // Exit is the boundary; an error notification alone is not sufficient.
    if (current && !current.stopped) throw new CanvasRepositoryError('BUSY', '画布存储正在恢复，请稍后重试', { retryAfterMs: 100 })
    const timestamp = now()
    while (failures.length && timestamp - failures[0] >= restartWindowMs) failures.shift()
    let retryAt = 0
    if (failures.length > 1) retryAt = failures.at(-1) + Math.min(restartWindowMs, restartBackoffMs * 2 ** (failures.length - 2))
    if (failures.length > maxRestarts) retryAt = Math.max(retryAt, failures[0] + restartWindowMs)
    if (timestamp < retryAt) throw new CanvasRepositoryError('BUSY', '画布存储正在恢复，请稍后重试', { retryAfterMs: retryAt - timestamp })
    return start()
  }

  function invoke(method, args, signal) {
    if (closing && method !== 'close') return Promise.reject(new CanvasRepositoryError('CLOSED', 'Canvas storage is shutting down'))
    if (signal?.aborted) return Promise.reject(new CanvasRepositoryError('ABORTED', 'Canvas media request cancelled'))
    let state
    try { state = method === 'close' ? current : available() } catch (error) { return Promise.reject(error) }
    if (!state || state.failure || state.stopped) return Promise.reject(new CanvasRepositoryError('CLOSED', 'Canvas storage is unavailable'))
    const { worker, pending } = state
    let reservedBytes = 0
    if (method !== 'close') {
      try { reservedBytes = measureMessage(args, limits) }
      catch (error) { return Promise.reject(new CanvasRepositoryError(error.code || 'VALIDATION', error.message)) }
      if (pending.size >= limits.maxPendingCalls || state.pendingBytes + reservedBytes > limits.maxPendingBytes) {
        return Promise.reject(new CanvasRepositoryError('BUSY', '画布存储操作较多，请稍后重试', { retryAfterMs: 100 }))
      }
    }
    return new Promise((resolve, reject) => {
      const requestId = ++id
      let released = false
      state.pendingBytes += reservedBytes
      const release = () => {
        if (released) return
        released = true
        state.pendingBytes -= reservedBytes
        signal?.removeEventListener('abort', abort)
      }
      const abort = () => {
        pending.delete(requestId)
        release()
        try { worker.postMessage({ id: requestId, method: 'cancelMedia' }) } catch {}
        reject(new CanvasRepositoryError('ABORTED', 'Canvas media request cancelled'))
      }
      pending.set(requestId, { metadata: operationMetadata(method, args), resolve: (data) => { release(); resolve(data) }, reject: (error) => { release(); reject(error) } })
      signal?.addEventListener('abort', abort, { once: true })
      try { worker.postMessage({ id: requestId, method, args }) } catch (error) { pending.delete(requestId); release(); reject(error) }
    })
  }
  const client = Object.fromEntries(REPOSITORY_METHODS.map((method) => [method, (...args) => invoke(method, args)]))
  client.legacyMigrationStatus = () => invoke('legacyMigrationStatus', [])
  client.getMaterialsDirectory = () => invoke('getMaterialsDirectory', [])
  client.setMaterialsDirectory = (directory) => invoke('setMaterialsDirectory', [directory])
  client.materialsDirectoryStatus = () => invoke('materialsDirectoryStatus', [])
  client.resolveAssetMedia = (storageKey, size = 'original', { signal } = {}) => invoke('resolveAssetMedia', [storageKey, size], signal)
  client.assetMetadata = (storageKey, { signal } = {}) => invoke('assetMetadata', [storageKey], signal)
  client.close = () => {
    if (!closePromise) {
      closing = true
      const shutdown = current && !current.failure && !current.stopped ? invoke('close', []) : Promise.resolve()
      closePromise = shutdown.catch(error => { if (!current?.failure) throw error }).then(() => Promise.all([...live].map(state => state.exited))).then(() => undefined)
    }
    return closePromise
  }
  start()
  return client
}

let sharedWorker
function getCanvasRepositoryWorker(userDataDir) {
  return sharedWorker ||= createCanvasRepositoryWorker(userDataDir, {
    legacyApiBase: process.env.EVAI_API_BASEURL,
    materialsApiBase: process.env.EVAI_API_BASEURL,
    legacyApiToken: process.env.EVAI_LOCAL_API_TOKEN,
  })
}
async function stopCanvasRepositoryWorker() {
  const current = sharedWorker
  if (!current) return
  try { await current.close() } finally { if (sharedWorker === current) sharedWorker = undefined }
}
module.exports = { createCanvasRepositoryWorker, getCanvasRepositoryWorker, stopCanvasRepositoryWorker, REPOSITORY_METHODS }
