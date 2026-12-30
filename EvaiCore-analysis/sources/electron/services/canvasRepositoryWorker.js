const { parentPort, workerData } = require('worker_threads')
const fs = require('fs')
const { CanvasProjectRepository, CanvasRepositoryError } = require('./canvasProjectRepository')
const { REPOSITORY_METHODS } = require('./canvasRepositoryWorkerClient')
const { CanvasAssetPreviewCache } = require('./canvasAssetPreviewCache')
const { invokeWorkflowMediaOperation } = require('./canvasWorkflowMedia')
const { migrateLegacyCanvases, createLegacyCanvasSource } = require('./legacyCanvasMigration')
const { createMigrationDeadline, readMigrationJson } = require('./canvasMigrationDeadline')
const path = require('path')
const { prepareMaterialsStorage, readStorageLocation, saveStorageLocation, recoverInterruptedStorage, cleanupPreviousMaterials, applyMaterialsRecoveryRequest } = require('./materialsStorage')

let repository = new CanvasProjectRepository(workerData.userDataDir)
let previews = new CanvasAssetPreviewCache(repository, workerData)
const allowed = new Set(REPOSITORY_METHODS)
let actor = Promise.resolve()
let closing = false
const active = new Set()
const mediaRequests = new Map()
let legacyReport = { status: workerData.legacyApiBase ? 'running' : 'empty', total: 0, completed: 0, failed: 0, errors: [], current: '' }
const legacyAbort = new AbortController()
const startupDeadline = createMigrationDeadline(legacyAbort.signal, workerData.migrationTimeoutMs)
let directoryInfo
let directoryStatus = { phase: 'initializing', copiedBytes: 0, totalBytes: 0 }
let admission = Promise.resolve()
let cleanupTimer
let skipLegacyMigration = false
async function settingsRequest(directory, signal, onActivity) {
  if (!workerData.materialsApiBase) throw new CanvasRepositoryError('IO', '本地素材目录服务尚未就绪')
  const url = new URL('/api/settings/my_assets_dir_path', workerData.materialsApiBase)
  const response = await fetch(url, {
    method: directory === undefined ? 'GET' : 'POST',
    headers: { ...(workerData.legacyApiToken ? { 'x-evai-local-token': workerData.legacyApiToken } : {}), ...(directory === undefined ? {} : { 'Content-Type': 'application/json', 'x-evai-migration-progress': '1' }) },
    ...(directory === undefined ? {} : { body: JSON.stringify(typeof directory === 'object' ? directory : { path: directory }) }),
    signal,
    redirect: 'error',
  })
  const value = await readMigrationJson(response, onActivity)
  signal.throwIfAborted()
  if (!response.ok || !value.success || typeof value.path !== 'string' || !path.isAbsolute(value.path)) throw new CanvasRepositoryError('IO', value.detail || value.error || '读取或保存素材目录失败')
  return value
}
function progress(value) { directoryStatus = { ...directoryStatus, ...value, error: undefined } }
async function cleanupOldStorage(signal, onActivity) {
  signal?.throwIfAborted()
  await recoverInterruptedStorage(repository.root, repository.root, { signal, onActivity })
  await cleanupPreviousMaterials([path.join(workerData.userDataDir, 'canvas'), ...(directoryInfo?.previous_paths || [])], repository.root, { signal, onActivity })
}
function scheduleCleanup() {
  if (cleanupTimer) return
  cleanupTimer = setInterval(() => {
    if (closing) return
    // Serialize cleanup with directory switches; historical files can be locked by an open stream.
    const deadline = createMigrationDeadline(legacyAbort.signal, workerData.migrationTimeoutMs)
    const task = admission.then(() => legacyReady).then(() => serialize(() => recoverInterruptedStorage(repository.root, repository.root, { signal: deadline.signal, onActivity: deadline.touch })))
    active.add(task)
    task.catch(() => {}).finally(() => { deadline.dispose(); active.delete(task) })
  }, 60000)
  cleanupTimer.unref()
}
async function initializeWithoutMigration(root, { signal = legacyAbort.signal, persistSkip = true, onActivity } = {}) {
  // Recover pending swaps and restore the marker without importing or copying.
  const tx = await prepareMaterialsStorage(root, root, () => {}, { signal, cleanupCommitted: false, onActivity })
  await saveStorageLocation(workerData.userDataDir, tx.root, { skipStartupMigration: persistSkip })
  repository.disposeStreams(); repository = new CanvasProjectRepository(workerData.userDataDir, { storageRoot: tx.root })
  previews = new CanvasAssetPreviewCache(repository, workerData)
  const defaultPath = path.join(workerData.userDataDir, 'files')
  directoryInfo = { success: true, path: repository.root, default_path: defaultPath, is_default: repository.root === defaultPath }
  skipLegacyMigration = true
  reportMigration({ ...legacyReport, status: 'empty' })
  progress({ phase: 'idle' })
}
async function initializeStorage(signal) {
  const onActivity = startupDeadline.touch
  if (!workerData.materialsApiBase) { progress({ phase: 'idle' }); return }
  let fallbackRoot
  let sourceRoot
  let rollbackPending = false
  try {
    // Validate before the backend GET has a chance to create a missing configured folder.
    let previousLocation
    try {
      const location = await readStorageLocation(workerData.userDataDir, { withStatus: true })
      previousLocation = location?.root || null
      if (location?.skipStartupMigration) {
        await initializeWithoutMigration(previousLocation, { signal, onActivity })
        return
      }
    } catch (error) {
      if (!['directory', 'marker'].includes(error.details?.missingStorage)) throw error
      // Persist the active root so a recreated/reconnected old directory cannot
      // hide canvases saved during fallback. Manual switching resets this mode.
      const root = error.details.missingStorage === 'marker' ? error.details.storageRoot : repository.root
      await initializeWithoutMigration(root, { signal, onActivity })
      console.warn('[CanvasStorage] Missing storage directory or marker; startup migration skipped:', error.details)
      return
    }
    const source = previousLocation || repository.root
    sourceRoot = source
    fallbackRoot = fs.existsSync(source) ? source : undefined
    directoryInfo = await settingsRequest(undefined, signal, onActivity)
    const tx = await prepareMaterialsStorage(source, directoryInfo.path, progress, { signal, cleanupCommitted: false, onActivity })
    try {
      signal.throwIfAborted()
      await saveStorageLocation(workerData.userDataDir, tx.root)
      if (!previousLocation) {
        progress({ phase: 'saving' })
        // Upgrade older custom-directory configurations that left loose media in the default folder.
        directoryInfo = await settingsRequest(directoryInfo.is_default ? '' : directoryInfo.path, signal, onActivity)
      }
      signal.throwIfAborted()
    } catch (error) {
      // An adopted portable library stays authoritative even though no source directory exists.
      const rollbackRoot = tx.rollbackRoot || fallbackRoot
      // Only resume writes on the source once the locator and snapshot are rolled back.
      fallbackRoot = undefined
      rollbackPending = true
      await saveStorageLocation(workerData.userDataDir, tx.rollbackRoot || previousLocation)
      await tx.rollback()
      rollbackPending = false
      fallbackRoot = rollbackRoot
      throw error
    }
    await tx.commit({ signal })
    // Commit can remove the source; recovery failures must keep using the destination.
    fallbackRoot = tx.root
    signal.throwIfAborted()
    await applyMaterialsRecoveryRequest(workerData.userDataDir, tx.root, progress, { signal, onActivity })
    signal.throwIfAborted()
    repository.disposeStreams(); repository = new CanvasProjectRepository(workerData.userDataDir, { storageRoot: tx.root })
    previews = new CanvasAssetPreviewCache(repository, workerData)
    directoryInfo = { ...directoryInfo, path: tx.root }
    // Also clean retained backups created by the previous storage implementation.
    await cleanupOldStorage(signal, onActivity).catch(error => { if (signal.aborted) throw error })
    if (Array.isArray(directoryInfo.previous_paths)) {
      await settingsRequest({ cleanup_only: true }, signal, onActivity).catch(error => { if (signal.aborted) throw error })
    }
    scheduleCleanup()
    progress({ phase: 'idle' })
  } catch (error) {
    // These preflight refusals have not installed a snapshot. A first-use
    // library may safely start locally even when its source does not exist yet.
    const blockedFirstMigration = error.details?.migrationBlocked === true && !fallbackRoot
    if ((signal.aborted || blockedFirstMigration) && !legacyAbort.signal.aborted && sourceRoot && !rollbackPending) {
      // The expired signal must not cancel rollback/recovery of the chosen root.
      await initializeWithoutMigration(fallbackRoot || sourceRoot, { persistSkip: blockedFirstMigration })
      const reason = signal.aborted ? signal.reason : error
      reportMigration({ ...legacyReport, status: 'failed', failed: Math.max(1, legacyReport.failed), errors: [...legacyReport.errors, { message: reason.message }] })
      directoryStatus = { ...directoryStatus, phase: 'error', error: reason.message }
      return
    }
    directoryStatus = { ...directoryStatus, phase: 'error', error: error.message }
    if (!fallbackRoot || legacyAbort.signal.aborted) throw error
    // Finish interrupted swaps and mark legacy storage before a later switch can persist its locator.
    await prepareMaterialsStorage(fallbackRoot, fallbackRoot, () => {}, { signal: legacyAbort.signal })
    repository.disposeStreams(); repository = new CanvasProjectRepository(workerData.userDataDir, { storageRoot: fallbackRoot })
    previews = new CanvasAssetPreviewCache(repository, workerData)
    directoryInfo = { ...directoryInfo, path: repository.root }
    console.warn('[CanvasStorage] Startup migration skipped; continuing with existing storage:', error)
  }
}
async function switchStorage(directory) {
  if (repository.hasActiveTransfers()) throw new CanvasRepositoryError('BUSY', '正在导入素材，请完成导入后再切换素材目录')
  if (typeof directory !== 'string' || directory && !path.isAbsolute(directory)) throw new CanvasRepositoryError('VALIDATION', '请选择有效的素材目录')
  progress({ phase: 'preparing', copiedBytes: 0, totalBytes: 0 })
  let tx
  const previousRoot = repository.root
  const deadline = createMigrationDeadline(legacyAbort.signal, workerData.migrationTimeoutMs)
  const { signal } = deadline
  try {
    // All accepted media tasks have drained before this function is admitted.
    await previews.close()
    const target = directory || directoryInfo.default_path
    tx = await prepareMaterialsStorage(previousRoot, target, progress, { signal, onActivity: deadline.touch })
    await saveStorageLocation(workerData.userDataDir, tx.root)
    progress({ phase: 'saving' })
    let updated
    try { updated = await settingsRequest(directory, signal, deadline.touch); signal.throwIfAborted() } catch (error) {
      await saveStorageLocation(workerData.userDataDir, previousRoot, { skipStartupMigration: skipLegacyMigration })
      throw error
    }
    // The server resolves the same absolute path; canonical paths may differ in case/symlink spelling.
    directoryInfo = { ...updated, path: tx.root }
    const nextRepository = new CanvasProjectRepository(workerData.userDataDir, { storageRoot: tx.root })
    nextRepository.sessionId = repository.sessionId
    nextRepository.sessionRetainedAssetKeys = new Set(repository.sessionRetainedAssetKeys)
    repository.disposeStreams()
    repository = nextRepository
    previews = new CanvasAssetPreviewCache(repository, workerData)
    await tx.commit({ signal })
    skipLegacyMigration = false
    progress({ phase: 'idle' })
    return directoryInfo
  } catch (error) {
    if (tx) await tx.rollback()
    const failure = signal.aborted ? signal.reason : error
    directoryStatus = { ...directoryStatus, phase: 'error', error: failure.message }
    throw failure
  } finally { deadline.dispose() }
}
function reportMigration(report) {
  legacyReport = report
}
const storageReady = initializeStorage(startupDeadline.signal).catch(error => {
  reportMigration({ ...legacyReport, status: legacyAbort.signal.aborted ? 'interrupted' : 'failed', failed: 1, errors: [{ message: error.message || String(error) }] })
  throw error
})
const legacyReady = storageReady.then(() => workerData.legacyApiBase && !skipLegacyMigration
  ? Promise.resolve().then(() => migrateLegacyCanvases(repository, createLegacyCanvasSource(workerData.legacyApiBase, workerData.legacyApiToken, fetch, startupDeadline.signal, startupDeadline.touch), reportMigration, { signal: startupDeadline.signal, onActivity: startupDeadline.touch })).catch(error => {
    if (startupDeadline.signal.aborted && !legacyAbort.signal.aborted) error = startupDeadline.signal.reason
    reportMigration({ ...legacyReport, status: legacyAbort.signal.aborted ? 'interrupted' : 'failed', errors: legacyAbort.signal.aborted ? legacyReport.errors : [...legacyReport.errors, { message: error.message || String(error) }], failed: legacyAbort.signal.aborted ? legacyReport.failed : Math.max(1, legacyReport.failed) })
    return legacyReport
  })
  : legacyReport)
// No renderer may load an asset catalog or change a project while imports are
// staged. This barrier lives in the worker, never in the Electron main thread.
actor = legacyReady
active.add(legacyReady)
legacyReady.finally(() => { startupDeadline.dispose(); active.delete(legacyReady) }).catch(() => {})
function serialize(operation) {
  const current = actor.then(operation)
  actor = current.catch(() => {})
  return current
}
function send(id, data, error) {
  const transfer = data?.bytes instanceof ArrayBuffer ? [data.bytes] : []
  parentPort.postMessage({ id, ...(error ? { error: { code: error.code || 'IO', message: error.message || String(error), details: error.details } } : { data }) }, transfer)
}
parentPort.on('message', ({ id, method, args = [] }) => {
  if (method === 'legacyMigrationStatus') { send(id, legacyReport); return }
  if (method === 'materialsDirectoryStatus') { send(id, directoryStatus); return }
  if (method === 'cancelMedia') { mediaRequests.get(id)?.abort(); return }
  if (closing) { send(id, undefined, new CanvasRepositoryError('CLOSED', 'Canvas storage is shutting down')); return }
  if (method === 'close') {
    closing = true
    clearInterval(cleanupTimer)
    legacyAbort.abort()
    Promise.allSettled([...active]).then(() => { repository.disposeStreams(); return previews.close() }).then(() => {
      send(id, undefined)
      parentPort.close()
    }, (error) => { send(id, undefined, error); parentPort.close() })
    return
  }
  let task
  if (method === 'setMaterialsDirectory') {
    const previousAdmission = admission
    const accepted = [...active]
    task = previousAdmission.then(() => legacyReady).then(() => Promise.allSettled(accepted)).then(() => serialize(() => switchStorage(args[0])))
    admission = task.catch(() => {})
  } else if (method === 'getMaterialsDirectory') {
    task = admission.then(() => legacyReady).then(() => directoryInfo || { success: true, path: repository.root })
  } else if (method === 'prepareAssetUploadCopy') {
    // Pin immutable bytes while the actor owns the asset index. Compression
    // holds this lease outside the actor so autosaves and list reads progress.
    // The full task stays in active, which close and directory switches drain.
    task = admission.then(() => legacyReady).then(() => serialize(() => repository.pinAssetUploadCopy(args[0], args[1])))
      .then(async lease => {
        try { return await require('./canvasAssetUploadCopy').renderCanvasAssetUploadCopy(lease) }
        finally { await lease.release() }
      })
  } else if (method === 'resolveAssetMedia' || method === 'assetMetadata') {
    // Repository state has one serialized owner. Async image processing runs
    // outside that queue, so a preview cannot hold up a document save.
    const controller = new AbortController()
    mediaRequests.set(id, controller)
    task = admission.then(() => legacyReady).then(() => serialize(() => {
      if (controller.signal.aborted) throw new CanvasRepositoryError('ABORTED', 'Canvas media request cancelled')
      return previews.source(args[0], method === 'assetMetadata' ? 'original' : args[1])
    })).then((source) => {
      const cache = previews
      const currentSource = () => serialize(() => cache.source(args[0], method === 'assetMetadata' ? 'original' : args[1]))
      return method === 'assetMetadata'
        ? cache.metadata(source, currentSource, 1, controller.signal)
        : cache.resolve(source, currentSource, 1, controller.signal)
    })
  } else if (allowed.has(method)) {
    task = admission.then(() => legacyReady).then(() => serialize(() => invokeWorkflowMediaOperation(repository, method, args)))
  } else task = Promise.reject(new CanvasRepositoryError('VALIDATION', 'Unknown canvas storage operation'))
  active.add(task)
  task.then((data) => send(id, data), (error) => send(id, undefined, error)).finally(() => { active.delete(task); mediaRequests.delete(id) })
})
