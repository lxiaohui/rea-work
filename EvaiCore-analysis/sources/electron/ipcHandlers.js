// ipcHandlers.js
const { chromium, BrowserContext } = require('playwright')
const path = require('path')
const { app, BrowserWindow, shell, desktopCapturer, dialog } = require('electron')
const fs = require('fs')
const { spawn } = require('child_process')
const { checkAppVersionPolicy } = require('./services/appVersionPolicy')
const { getStableDeviceId } = require('./services/deviceId')
const { getAppUpdateService } = require('./services/appUpdateService')
const { terminateProcessTree } = require('./services/processTree')
const { hideToTray } = require('./trayManager')
const { createCodexAgentIpcHandlers, configureConfiguredWorkflowServiceFactory } = require('./services/codexAgent/ipc')
const { saveCanvasReference } = require('./services/codexAgent/canvasReference')
const { getMainWindow } = require('./main-window')
const { createComfyUICommandQueue } = require('./comfyui/comfyUICommandQueue')
const { ComputerUseService } = require('./services/computerUse/service')
const { managedRuntimeRoots } = require('./services/managedRuntimeMigration')
const {
  createComfyUIEnvironmentManager,
  ComfyUIEnvironmentError,
} = require('./comfyui/comfyUIEnvironmentManager')
const { createComfyUIResourceIpc } = require('./comfyui/ipc')
const { ComfyUICatalogRepository } = require('./comfyui/catalogRepository')
const { ComfyUIWorkflowCatalogRepository } = require('./comfyui/workflowCatalogRepository')
const { ComfyUIWorkflowError, ComfyUIWorkflowService } = require('./comfyui/comfyUIWorkflowService')
const { ModelScopeClient } = require('./modelscope/modelScopeClient')
const { createModelScopeIpc } = require('./modelscope/ipc')
const { createSystemDiagnosticsIpc } = require('./system/ipc')
const { formatComfyUIError } = require('./services/moduleErrorMessages')
const { DiskReservationLedger } = require('./services/diskReservationLedger')

let comfyUIEnvironmentManager = null
let modelScopeClient = null
let modelScopeIpc = null
let comfyUIResourceIpc = null
let comfyUIWorkflowService = null
let comfyUILogForwardingReady = false
let diskReservationLedger = null
function getDiskReservationLedger() {
  if (!diskReservationLedger) {
    const userDataDir = process.env.USER_DATA_DIR || app.getPath('userData')
    diskReservationLedger = new DiskReservationLedger({ filePath: path.join(userDataDir, 'comfyui-environments', 'disk-reservations.json') })
  }
  return diskReservationLedger
}
let computerUseService = null
let computerUseForwardingReady = false
function getComputerUseService() {
  if (computerUseService) return computerUseService
  computerUseService = new ComputerUseService({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userDataDir: app.getPath('userData'),
    managedRuntimeRoot: () => managedRuntimeRoots({ localAppData: process.env.LOCALAPPDATA }).cuaNode,
  })
  return computerUseService
}
function ensureComputerUseForwarding() {
  if (computerUseForwardingReady) return
  computerUseForwardingReady = true
  getComputerUseService().on('event', (payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) continue
      try { win.webContents.send('computer-use-event', payload) } catch {}
    }
  })
}
function computerUseWrap(handler) {
  return async (_event, payload) => {
    try {
      ensureComputerUseForwarding()
      return { ok: true, value: await handler(getComputerUseService(), payload || {}) }
    } catch (error) {
      return { ok: false, error: String(error?.message || error) }
    }
  }
}
function createComputerUseIpcHandlers() {
  const action = (method) => computerUseWrap((service, payload) => service.action(method, payload, payload))
  return {
    'computer-use-status': computerUseWrap((service) => service.getStatus()),
    'computer-use-start': computerUseWrap((service) => service.start()),
    'computer-use-stop': computerUseWrap((service) => service.stop()),
    'computer-use-cancel': computerUseWrap((service) => service.cancel()),
    'computer-use-list-apps': computerUseWrap((service) => service.listApps()),
    'computer-use-list-windows': computerUseWrap((service) => service.listWindows()),
    'computer-use-get-window': computerUseWrap((service, payload) => service.getWindow(payload)),
    'computer-use-get-window-state': computerUseWrap((service, payload) => service.getWindowState(payload)),
    'computer-use-launch-app': computerUseWrap((service, payload) => service.launchApp(payload)),
    'computer-use-activate-window': computerUseWrap((service, payload) => service.activateWindow(payload)),
    'computer-use-click': action('click'),
    'computer-use-press-key': action('press_key'),
    'computer-use-type-text': action('type_text'),
    'computer-use-scroll': action('scroll'),
    'computer-use-set-value': action('set_value'),
    'computer-use-drag': action('drag'),
    'computer-use-secondary-action': action('perform_secondary_action'),
    'computer-use-list-app-approvals': computerUseWrap((service) => service.listAppApprovals()),
    'computer-use-set-app-approval': computerUseWrap((service, payload) => service.setAppApproval(payload)),
    'computer-use-remove-app-approval': computerUseWrap((service, payload) => service.removeAppApproval(payload.id)),
    'computer-use-resolve-approval': computerUseWrap((service, payload) => service.resolveApproval(payload.approvalId, payload.decision)),
  }
}

// Track installation process
let installationWorker = null
let installationPromise = null

async function stopInstallationWorker() {
  const worker = installationWorker
  if (!worker) return

  try {
    if (worker.connected) worker.send({ type: 'cancel-install' })
  } catch {
    // The worker may have already disconnected.
  }
  await terminateProcessTree(worker)
  if (installationWorker === worker) installationWorker = null
  installationPromise = null
}
let comfyUIRuntimeStore = null
let comfyUIOperationJournal = null
const comfyUICommandQueue = createComfyUICommandQueue()

let appUpdateForwardingReady = false
function ensureAppUpdateForwarding() {
  if (appUpdateForwardingReady) return
  appUpdateForwardingReady = true

  const service = getAppUpdateService()
  service.init()

  const sendToAll = (channel, payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win || win.isDestroyed()) continue
      win.webContents.send(channel, payload)
    }
  }

  service.onProgress((payload) => {
    sendToAll('app-update-progress', payload)
  })
  service.onState((payload) => {
    sendToAll('app-update-state', payload)
  })
}

function ensureComfyUILogForwarding() {
  if (comfyUILogForwardingReady) return
  const { onComfyUILog } = require('./comfyui/comfyUIManager')
  onComfyUILog((payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win || win.isDestroyed()) continue
      win.webContents.send('comfyui-process-log', payload)
    }
  })
  comfyUILogForwardingReady = true
}
function getComfyUIEnvironmentManager() {
  if (!comfyUIEnvironmentManager) {
    const runtime = {
      isRunningSync: () => {
        try {
          const { isComfyUIProcessRunning } = require('./comfyui/comfyUIManager')
          return Boolean(isComfyUIProcessRunning())
        } catch {
          return false
        }
      },
      isRunning: async () => {
        try {
          const { getComfyUIProcessStatus } = require('./comfyui/comfyUIManager')
          const status = await getComfyUIProcessStatus()
          return Boolean(status?.running)
        } catch {
          return false
        }
      },
      isPathChangeBlocked: async () => {
        try {
          const { getComfyUIProcessStatus } = require('./comfyui/comfyUIManager')
          const status = await getComfyUIProcessStatus()
          return Boolean(status?.running || status?.starting || status?.stopping)
        } catch {
          return false
        }
      },
      isTaskRunning: () => getModelScopeClient().hasActiveJobs(),
      stop: async () => {
        const { stopComfyUIProcess } = require('./comfyui/comfyUIManager')
        return stopComfyUIProcess()
      },
      snapshot: async () => {
        const { getComfyUIRuntimeSnapshot } = require('./comfyui/comfyUIManager')
        return getComfyUIRuntimeSnapshot()
      },
      start: async () => {
        ensureComfyUILogForwarding()
        const { startComfyUIProcess } = require('./comfyui/comfyUIManager')
        return startComfyUIProcess()
      },
      restart: async () => {
        ensureComfyUILogForwarding()
        const { startComfyUIProcess } = require('./comfyui/comfyUIManager')
        const { stopComfyUIProcess, waitForManagedPortRelease } = require('./comfyui/comfyUIManager')
        const stopResult = await stopComfyUIProcess()
        if (stopResult?.success === false && !String(stopResult?.message || '').includes('not running')) return stopResult
        const released = await waitForManagedPortRelease()
        if (!released?.success) return { success: false, code: 'BUSY', message: released.message || 'ComfyUI 端口未释放' }
        return startComfyUIProcess()
      },
      waitForPortRelease: async () => {
        const { waitForManagedPortRelease } = require('./comfyui/comfyUIManager')
        return waitForManagedPortRelease()
      },
    }
    comfyUIEnvironmentManager = createComfyUIEnvironmentManager({
      userDataDir: process.env.USER_DATA_DIR || app.getPath('userData'),
      runtime,
      diskReservationLedger: getDiskReservationLedger(),
      catalogRepository: new ComfyUICatalogRepository({
        root: path.join(process.env.USER_DATA_DIR || app.getPath('userData'), 'comfyui-environments'),
        modelScope: getModelScopeClient(),
      }),
    })
  }
  return comfyUIEnvironmentManager
}

function getComfyUIWorkflowService() {
  if (!comfyUIWorkflowService) {
    const root = path.join(process.env.USER_DATA_DIR || app.getPath('userData'), 'comfyui-environments')
    comfyUIWorkflowService = new ComfyUIWorkflowService({
      environmentManager: getComfyUIEnvironmentManager(),
      catalogRepository: new ComfyUIWorkflowCatalogRepository({ root, modelScope: getModelScopeClient() }),
      modelScope: getModelScopeClient(),
    })
  }
  return comfyUIWorkflowService
}

configureConfiguredWorkflowServiceFactory(getComfyUIWorkflowService)

function getModelScopeClient() {
  if (!modelScopeClient) {
    let safeStorage = null
    try { safeStorage = require('electron').safeStorage } catch {}
    modelScopeClient = new ModelScopeClient({
      logger: console,
      diskReservationLedger: getDiskReservationLedger(),
      tokenStoreOptions: {
        filePath: path.join(process.env.USER_DATA_DIR || app.getPath('userData'), 'modelscope', 'token.bin'),
        safeStorage,
      },
      beforeDownload: (payload) => {
        getComfyUIEnvironmentManager().assertExternalResourceTaskStartAllowed()
        comfyUIWorkflowService?.assertModelDownloadStartAllowed(payload)
      },
      allowedDownloadRoots: () => {
        try {
          const configured = getComfyUIEnvironmentManager().getPaths()
          return [configured.environmentRoot, configured.modelRoot, process.env.USER_DATA_DIR || app.getPath('userData')]
        } catch { return [process.env.USER_DATA_DIR || app.getPath('userData')] }
      },
      allowedUploadRoots: () => {
        try {
          const configured = getComfyUIEnvironmentManager().getPaths()
          return [configured.environmentRoot, configured.modelRoot, process.env.USER_DATA_DIR || app.getPath('userData')]
        } catch { return [process.env.USER_DATA_DIR || app.getPath('userData')] }
      },
    })
  }
  return modelScopeClient
}

function getModelScopeIpc() {
  if (!modelScopeIpc) {
    modelScopeIpc = createModelScopeIpc({
      getClient: getModelScopeClient,
      getWindows: () => BrowserWindow.getAllWindows(),
      onRepositoryChanged: async (source) => {
        // Publisher writes can occur before either settings repository was opened.
        if (source.repoType === 'model' && source.repoId === 'lmh2025/evai-workflows') getComfyUIWorkflowService()
        if (source.repoType === 'model' && source.repoId === 'lmh2025/ComfyUI_0829') getComfyUIEnvironmentManager()
        const repositories = [comfyUIWorkflowService?.catalogRepository, comfyUIEnvironmentManager?.catalogRepository].filter(Boolean)
        await Promise.all(repositories.filter((repository) => !repository.manifestUrl
          && repository.manifest.repoId === source.repoId
          && repository.manifest.repoType === source.repoType
          && repository.manifest.revision === (source.revision || 'master'))
          .map((repository) => repository.invalidate?.()))
      },
      pickModelFile: async (event) => {
        const parent = event?.sender ? BrowserWindow.fromWebContents(event.sender) : null
        const options = {
          title: '选择要上传的 ComfyUI 工作流资源',
          properties: ['openFile'],
          filters: [
            { name: '工作流资源文件', extensions: ['safetensors', 'gguf', 'ckpt', 'pt', 'pth', 'bin', 'onnx'] },
            { name: '所有文件', extensions: ['*'] },
          ],
        }
        const result = parent && !parent.isDestroyed()
          ? await dialog.showOpenDialog(parent, options)
          : await dialog.showOpenDialog(options)
        return result.canceled ? null : result.filePaths[0] || null
      },
      pickArchiveFile: async (event) => {
        const parent = event?.sender ? BrowserWindow.fromWebContents(event.sender) : null
        const options = { title: '选择 ComfyUI ZIP 环境包', properties: ['openFile'], filters: [{ name: 'ZIP 环境包', extensions: ['zip'] }] }
        const result = parent && !parent.isDestroyed()
          ? await dialog.showOpenDialog(parent, options)
          : await dialog.showOpenDialog(options)
        return result.canceled ? null : result.filePaths[0] || null
      },
    })
    modelScopeIpc.attachProgressForwarding(getModelScopeClient())
  }
  return modelScopeIpc
}

async function invokeComfyUIEnvironment(operation, context = {}) {
  try {
    const data = await operation(getComfyUIEnvironmentManager())
    return { ok: true, data }
  } catch (error) {
    const normalized = error instanceof ComfyUIEnvironmentError
      ? error
      : new ComfyUIEnvironmentError('IO', String(error?.message || error), undefined, { cause: error })
    const formatted = formatComfyUIError(normalized, context)
    console.error('[ComfyUI] operation failed:', { operation: context.operation, code: formatted.code }, error)
    return { ok: false, code: formatted.code, error: formatted.message, ...(normalized.details ? { details: normalized.details } : {}) }
  }
}

async function invokeComfyUIWorkflow(operation, context = {}) {
  try { return { ok: true, data: await operation(getComfyUIWorkflowService()) } }
  catch (error) {
    const normalized = error instanceof ComfyUIWorkflowError ? error : new ComfyUIWorkflowError('IO', String(error?.message || error))
    const formatted = formatComfyUIError(normalized, context)
    return { ok: false, code: formatted.code, error: formatted.message, ...(normalized.details ? { details: normalized.details } : {}) }
  }
}

function getComfyUIResourceIpc() {
  if (!comfyUIResourceIpc) {
    comfyUIResourceIpc = createComfyUIResourceIpc({
      invokeEnvironment: invokeComfyUIEnvironment,
      invokeWorkflow: invokeComfyUIWorkflow,
      getEnvironmentManager: getComfyUIEnvironmentManager,
      getWorkflowService: getComfyUIWorkflowService,
      getWindows: () => BrowserWindow.getAllWindows(),
    })
    comfyUIResourceIpc.attachProgressForwarding?.()
  }
  return comfyUIResourceIpc
}

const {
  CanvasRepositoryError,
} = require('./services/canvasProjectRepository')
const { getCanvasRepositoryWorker, stopCanvasRepositoryWorker } = require('./services/canvasRepositoryWorkerClient')
const { canvasAssetUrl } = require('./services/canvasAssetProtocol')
const { downloadCanvasArchive } = require('./services/canvasArchiveDownload')

function getCanvasProjectRepository() {
  return getCanvasRepositoryWorker(process.env.USER_DATA_DIR || app.getPath('userData'))
}

async function invokeCanvasRepository(operation) {
  try {
    const data = await operation(getCanvasProjectRepository())
    if (Array.isArray(data)) {
      return { ok: true, data, projects: data }
    }
    return { ok: true, ...(data && typeof data === 'object' ? data : {}), ...(data === undefined ? {} : { data }) }
  } catch (error) {
    const normalized = error instanceof CanvasRepositoryError
      ? error
      : new CanvasRepositoryError('IO', String(error?.message || error))
    return {
      ok: false,
      code: normalized.code || 'IO',
      error: normalized.message,
      ...(normalized.details ? { details: normalized.details } : {}),
    }
  }
}

function ensureAppUpdateForwarding() {
  if (appUpdateForwardingReady) return
  appUpdateForwardingReady = true

  const service = getAppUpdateService()
  service.init()

  const sendToAll = (channel, payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win || win.isDestroyed()) continue
      win.webContents.send(channel, payload)
    }
  }

  service.onProgress((payload) => {
    sendToAll('app-update-progress', payload)
  })
  service.onState((payload) => {
    sendToAll('app-update-state', payload)
  })
}

async function handleAppVersionPolicyCheck(_event, { manifestUrl } = {}) {
  try {
    return await checkAppVersionPolicy({
      manifestUrl,
      currentVersion: app.getVersion(),
    })
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

const ipcHandlers = {
  ...createCodexAgentIpcHandlers(),
  ...createComputerUseIpcHandlers(),
  ...getComfyUIResourceIpc(),
  ...getModelScopeIpc().handlers,
  ...createSystemDiagnosticsIpc(),
  'canvas-project-write-begin': (_event, payload) => invokeCanvasRepository(repo => repo.beginProjectWrite(payload || {})),
  'canvas-project-write-append': (_event, payload) => invokeCanvasRepository(repo => repo.appendProjectChunk(payload || {})),
  'canvas-project-write-commit': (_event, payload) => invokeCanvasRepository(repo => repo.commitProjectWrite(payload || {})),
  'canvas-project-write-abort': (_event, payload) => invokeCanvasRepository(repo => repo.abortProjectWrite(payload || {})),
  'canvas-project-read-begin': (_event, payload) => invokeCanvasRepository(repo => repo.beginProjectRead(payload || {})),
  'canvas-project-read-chunk': (_event, payload) => invokeCanvasRepository(repo => repo.readProjectChunk(payload || {})),
  'canvas-project-read-end': (_event, payload) => invokeCanvasRepository(repo => repo.endProjectRead(payload || {})),
  'canvas-project-list': () => invokeCanvasRepository((repo) => repo.listProjects()),
  'canvas-legacy-migration-status': () => invokeCanvasRepository((repo) => repo.legacyMigrationStatus()),
  'materials-directory-get': () => invokeCanvasRepository((repo) => repo.getMaterialsDirectory()),
  'materials-directory-set': (_event, directory) => invokeCanvasRepository((repo) => repo.setMaterialsDirectory(directory)),
  'materials-directory-status': () => invokeCanvasRepository((repo) => repo.materialsDirectoryStatus()),
  'canvas-project-create': (_event, payload) =>
    invokeCanvasRepository((repo) => repo.createProject(payload || {})),
  'canvas-project-read': (_event, projectId) =>
    invokeCanvasRepository((repo) => repo.readProject(projectId)),
  'canvas-project-save': (_event, payload = {}) =>
    invokeCanvasRepository((repo) => repo.saveProject(payload.projectId, payload.document, payload.revision)),
  'canvas-project-rename': (_event, payload = {}) =>
    invokeCanvasRepository((repo) => repo.renameProject(payload.projectId, payload.name)),
  'canvas-project-delete': (_event, projectId) =>
    invokeCanvasRepository((repo) => repo.deleteProject(projectId)),
  'canvas-media-request-write': (_event, payload = {}) =>
    invokeCanvasRepository((repo) => repo.writeMediaRequest(payload.taskId, payload.serializedRequest)),
  'canvas-media-request-read': (_event, requestStorageKey) =>
    invokeCanvasRepository((repo) => repo.readMediaRequest(requestStorageKey)),
  'canvas-media-request-delete': (_event, requestStorageKey) =>
    invokeCanvasRepository((repo) => repo.deleteMediaRequest(requestStorageKey)),
  'canvas-run-start': (_event, payload) =>
    invokeCanvasRepository((repo) => repo.startCanvasRun(payload || {})),
  'canvas-run-update': (_event, payload) =>
    invokeCanvasRepository((repo) => repo.updateCanvasRun(payload || {})),
  'canvas-run-list': (_event, payload) =>
    invokeCanvasRepository((repo) => repo.listCanvasRuns(payload || {})),
  'canvas-asset-list': () => invokeCanvasRepository((repo) => repo.listAssets()),
  'canvas-asset-catalog-list': () => invokeCanvasRepository((repo) => repo.listAssetCatalog()),
  'canvas-asset-catalog-save': (_event, assets) => invokeCanvasRepository((repo) => repo.saveAssetCatalog(assets)),
  'canvas-asset-catalog-delete': (_event, assetId) => invokeCanvasRepository((repo) => repo.deleteCatalogAsset(assetId, { deferMediaCleanup: true })),
  'canvas-asset-import-file': (event, payload) => {
    if (event.sender !== getMainWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false, error: 'Invalid canvas window.' }
    return invokeCanvasRepository(repo => repo.importAssetFile(payload || {}))
  },
  'canvas-asset-import-begin': (_event, payload) => invokeCanvasRepository(repo => repo.beginAssetImport(payload || {})),
  'canvas-asset-import-append': (_event, payload) => invokeCanvasRepository(repo => repo.appendAssetImport(payload || {})),
  'canvas-asset-import-commit': (_event, payload) => invokeCanvasRepository(repo => repo.commitAssetImport(payload || {})),
  'canvas-asset-import-abort': (_event, importId) => invokeCanvasRepository(repo => repo.abortAssetImport(importId)),
  ...require('./services/canvasAssetCatalogImportIpc').createAssetCatalogImportIpc(invokeCanvasRepository),
  'canvas-asset-upload-copy': (_event, payload = {}) => invokeCanvasRepository(repo => repo.prepareAssetUploadCopy(payload.storageKey, payload.maxBytes)),
  'canvas-asset-write': (_event, payload) =>
    invokeCanvasRepository((repo) => repo.writeAsset(payload || {})),
  'canvas-asset-write-and-catalog': (_event, payload) =>
    invokeCanvasRepository((repo) => repo.writeAssetAndCatalog(payload || {})),
  'canvas-asset-write-batch-and-catalog': (_event, payload) =>
    invokeCanvasRepository((repo) => repo.writeAssetsAndCatalog(payload || {})),
  'canvas-asset-read': (_event, storageKey) =>
    invokeCanvasRepository((repo) => repo.readAsset(storageKey)),
  'canvas-asset-url': (_event, storageKey) => invokeCanvasRepository(async (repo) => {
    const source = await repo.resolveAssetMedia(storageKey, 'original')
    return { url: canvasAssetUrl(storageKey, 'original', source.identity) }
  }),
  'canvas-asset-metadata': (_event, storageKey) => invokeCanvasRepository((repo) => repo.assetMetadata(storageKey)),
  'canvas-archive-download': (event, payload) => downloadCanvasArchive(event, payload, getMainWindow()?.webContents, app.getPath('downloads')),
  'canvas-agent-reference': (event, payload = {}) => {
    if (event.sender !== getMainWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false, error: 'Invalid canvas window.' }
    return invokeCanvasRepository(async (repo) => {
      const source = payload.storageKey
        ? await repo.resolveAssetMedia(payload.storageKey, 'original')
        : { bytes: payload.bytes, mimeType: payload.mimeType }
      return saveCanvasReference(process.env.USER_DATA_DIR || app.getPath('userData'), payload.projectId, source)
    })
  },
  'canvas-asset-delete': (_event, storageKey) =>
    invokeCanvasRepository((repo) => repo.deleteAsset(storageKey)),
  'canvas-asset-cleanup': () => invokeCanvasRepository((repo) => repo.cleanupUnusedAssets()),
  'canvas-setting-read': (_event, key) => invokeCanvasRepository((repo) => repo.readSetting(key)),
  'canvas-setting-save': (_event, payload = {}) => invokeCanvasRepository((repo) => repo.saveSetting(payload.key, payload.value)),
  'get-device-id': async () => {
    const userDataDir = process.env.USER_DATA_DIR || app.getPath('userData')
    return getStableDeviceId(userDataDir)
  },

  // 处理打开浏览器的请求
  'open-browser-url': async (event, url) => {
    try {
      await shell.openExternal(url)
      return { success: true }
    } catch (error) {
      console.error('Failed to open browser:', error)
      return { success: false, error: error.message }
    }
  },
  'open-local-folder': async (_event, folderPath) => {
    try {
      const rawPath = typeof folderPath === 'string' ? folderPath.trim() : ''
      if (!rawPath) {
        return { ok: false, error: 'Missing folderPath' }
      }

      if (!fs.existsSync(rawPath)) {
        return { ok: false, error: 'Folder not found' }
      }

      const stats = fs.statSync(rawPath)
      const targetPath = stats.isDirectory() ? rawPath : path.dirname(rawPath)
      if (process.platform === 'win32') {
        const explorer = spawn('explorer.exe', [path.normalize(targetPath)], {
          detached: true,
          stdio: 'ignore',
        })
        explorer.unref()
        return { ok: true, path: targetPath }
      }

      const errorMessage = await shell.openPath(targetPath)

      if (errorMessage) {
        return { ok: false, error: errorMessage }
      }

      return { ok: true, path: targetPath }
    } catch (error) {
      console.error('Failed to open local folder:', error)
      return { ok: false, error: error.message }
    }
  },
  publishPost: async (event, data) => {
    console.log('🦄🦄publishPost called with data:', data)
    try {
      if (data.channel === 'xiaohongshu') {
        await publishXiaohongshu(data)
      } else if (data.channel === 'bilibili') {
        await publishBilibili(data)
      } else if (data.channel === 'youtube') {
        await publishYoutube(data)
      }
    } catch (error) {
      console.error('Error in publish post:', error)
      return { error: error.message }
    }
  },
  'get-desktop-sources': async () => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true,
      })
      return sources.map((source) => ({
        id: source.id,
        name: source.name,
        thumbnail: source.thumbnail.toDataURL(),
      }))
    } catch (error) {
      console.error('Failed to get desktop sources:', error)
      return { error: error.message }
    }
  },
  'window-minimize': async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window) {
      // "Minimize" should behave like a normal taskbar minimize.
      // On Windows, "hide to tray" is handled by a separate IPC handler.
      window.minimize()
    }
    return true
  },
  'window-hide-to-tray': async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window) {
      if (process.platform === 'win32') {
        hideToTray(window)
      } else {
        window.minimize()
      }
    }
    return true
  },
  'window-toggle-maximize': async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window) {
      return false
    }
    if (window.isMaximized()) {
      window.unmaximize()
    } else {
      window.maximize()
    }
    return window.isMaximized()
  },
  'window-is-maximized': async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return window ? window.isMaximized() : false
  },
  'window-close': async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window) {
      window.close()
    }
    return true
  },

  // Electron 本体更新（Windows, electron-updater/generic）
  'app-update-get-state': async () => {
    try {
      ensureAppUpdateForwarding()
      const service = getAppUpdateService()
      const initRes = service.init()
      if (!initRes?.ok) {
        return {
          ok: false,
          error: initRes?.error || 'App update service initialization failed',
          state: initRes?.state || service.getState(),
        }
      }
      return {
        ok: true,
        state: initRes.state || service.getState(),
        disabled: initRes.disabled,
        reason: initRes.reason,
        error: initRes.error,
      }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  },
  'app-update-check': async () => {
    try {
      ensureAppUpdateForwarding()
      const service = getAppUpdateService()
      const res = await service.check()
      if (!res.ok) return { ok: false, error: res.error, details: res.details, state: res.state }
      return { ok: true, state: res.state, updateAvailable: res.updateAvailable, version: res.version, disabled: res.disabled }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  },
  'app-update-download': async () => {
    try {
      ensureAppUpdateForwarding()
      const service = getAppUpdateService()
      const res = await service.download()
      if (!res.ok) return { ok: false, error: res.error, details: res.details, state: res.state }
      return { ok: true, state: res.state, downloaded: res.downloaded, version: res.version, disabled: res.disabled }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  },
  'app-update-quit-and-install': async () => {
    try {
      ensureAppUpdateForwarding()
      const service = getAppUpdateService()
      const res = await service.quitAndInstall()
      if (!res.ok) return { ok: false, error: res.error, details: res.details, state: res.state }
      return { ok: true }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  },
  'app-version-policy-check': handleAppVersionPolicyCheck,
  // Compatibility alias for renderer bundles shipped before full-app-only updates.
  'content-update-check': handleAppVersionPolicyCheck,
}

Object.defineProperty(ipcHandlers, 'stopInstallationWorker', { enumerable: false, value: stopInstallationWorker })
Object.defineProperty(ipcHandlers, 'stopComputerUseService', { enumerable: false, value: async () => { if (computerUseService) await computerUseService.stop() } })
Object.defineProperty(ipcHandlers, 'stopCanvasRepositoryWorker', { enumerable: false, value: stopCanvasRepositoryWorker })

module.exports = ipcHandlers

const userDataDir = process.env.USER_DATA_DIR || app.getPath('userData')
/** @type {BrowserContext | null} */
let browser

async function launchBrowser() {
  const context = await chromium.launchPersistentContext(
    path.join(userDataDir, 'browser_data'),
    {
      headless: false,
      channel: 'chrome',
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars', // 隐藏 “Chrome is being controlled” 横幅
      ],
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      viewport: null,
      ignoreDefaultArgs: ['--enable-automation'],
    }
  )

  return context
}

/**
 * @typedef {Object} PublishData
 * @property {"youtube" | "bilibili" | "douyin" | "xiaohongshu"} channel - The platform to publish to
 * @property {string} title - The title of the post
 * @property {string} content - The content of the post
 * @property {string[]} images - Array of image paths
 * @property {string} video - Path to the video file
 */

/**
 * @param {PublishData} data - The data for publishing the post
 */
async function publishXiaohongshu(data) {
  if (!browser) {
    browser = await launchBrowser()
  }
  const page = await browser.newPage()
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', {
      get: () => false,
    })
  })
  try {
    await page.goto('https://creator.xiaohongshu.com/publish/publish')

    // Wait for the upload container to be visible
    try {
      await page.waitForSelector('.upload-container', { timeout: 5000 })
    } catch (error) {
      throw new Error('Please login to Xiaohongshu first')
    }

    // Check if video upload tab exists
    const videoTab = await page.$('.creator-tab:has-text("上传视频")')
    if (!videoTab) {
      throw new Error('Video upload tab not found on the page')
    }

    // Click on "上传视频" (Upload Video) button
    await videoTab.click()

    // Wait for the file input to be visible
    await page.waitForSelector('input[type="file"]')

    // Check if video path exists in data
    if (!data.video) {
      throw new Error('No video file path provided in data')
    }

    // Upload the video file
    await page.setInputFiles('input[type="file"]', data.video)

    // Wait for upload progress to appear
    await page.waitForSelector('.uploading', { timeout: 10000 })

    // Wait a bit more to ensure the upload is fully processed
    await page.waitForTimeout(1000)

    const [content, uploadComplete] = await Promise.all([
      fillXiaohongshuContent(page, data.title, data.content),
      waitForXiaohongshuUploadComplete(page),
    ])

    console.log('🦄🦄uploadComplete:', uploadComplete)

    // Wait a bit to ensure content is properly set
    await page.waitForTimeout(1000)
  } catch (error) {
    console.error('Error during video upload:', error)
    throw error
  } finally {
    // await page.close();
  }
}

async function fillXiaohongshuContent(page, title, content) {
  // fill in title
  await page.waitForSelector(
    'input.d-text[placeholder="填写标题会有更多赞哦～"]',
    { timeout: 10000 } // Increase timeout if necessary
  )

  // Focus on the input field
  await page.focus('input.d-text[placeholder="填写标题会有更多赞哦～"]')
  await page.fill(
    'input.d-text[placeholder="填写标题会有更多赞哦～"]',
    title || ''
  )

  await page.waitForTimeout(1000)
  await page.waitForSelector('.ql-editor')
  await page.focus('.ql-editor')
  const { tags, content: contentWithoutTags } = getTagsFromContent(
    content || ''
  )

  // Fill in the content by clipboard copying pasting
  await copyPasteContent(page, contentWithoutTags)
  await page.waitForTimeout(2000)

  await page.keyboard.press('Enter')

  await page.waitForTimeout(1000)

  // Add hashtags
  console.log('🦄🦄tags:', tags)
  for (const tag of tags) {
    await copyPasteContent(page, `#${tag}`)
    await page.waitForTimeout(2000)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(1000)
  }

  await page.waitForTimeout(1000)

  return true
}

async function waitForXiaohongshuUploadComplete(page) {
  // Wait for upload to complete (100%)
  while (true) {
    const progressText = await page.evaluate(() => {
      return document.querySelector('.stage')?.textContent || ''
    })

    // Check if the text contains "上传成功" (Upload Successful)
    if (progressText.includes('上传成功')) {
      console.log('Upload completed!')
      return true
    }

    // Match the text that contains "上传中" followed by a percentage
    const progressMatch = progressText.match(/上传中\s*(\d+)%/)

    if (!progressMatch) {
      throw new Error('Could not find upload progress percentage')
    }

    const progress = parseInt(progressMatch[1])
    console.log(`⏳Upload progress: ${progress}%`)

    if (progress === 99) {
      console.log('Upload completed!')
      break
    }

    // Wait a bit before checking again
    await page.waitForTimeout(3000)
  }
  return false
}

/**
 * @param {PublishData} data - The data for publishing the post
 */

async function publishBilibili(data) {
  if (!browser) {
    browser = await launchBrowser()
  }
  const page = await browser.newPage()
  try {
    await page.goto('https://member.bilibili.com/platform/upload/video/frame')
    await page.waitForTimeout(3000) // Let Vue UI settle

    // Ensure the "上传视频" button is visible and clickable
    const uploadButton = await page.waitForSelector('.bcc-upload-wrapper', {
      timeout: 10000,
      state: 'visible',
    })

    // Listen for the file chooser BEFORE clicking
    const [fileChooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      uploadButton.click(), // This triggers file picker
    ])

    // Use the filechooser to set your file
    await fileChooser.setFiles(data.video)
    // fill in title
    await page.locator('input[placeholder="请输入稿件标题"]').click()
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+A' : 'Control+A'
    )
    await page.keyboard.press('Delete')
    await copyPasteContent(page, data.title)

    const { tags, content: contentWithoutTags } = getTagsFromContent(
      data.content || ''
    )
    // fill in content
    await page.focus('.ql-editor')
    await copyPasteContent(page, contentWithoutTags)
    await page.waitForTimeout(1000)
    // fill in tags
    const tagInput = await page
      .locator('input[placeholder="按回车键Enter创建标签"]')
      .nth(0)
    await tagInput.click()
    await page.waitForTimeout(1000)
    for (const tag of tags) {
      await copyPasteContent(page, `${tag}`)
      await page.waitForTimeout(1000)
      await page.keyboard.press('Enter')
      await page.waitForTimeout(1000)
    }

    await page.waitForTimeout(2000)
  } catch (err) {
    console.error('Upload error:', err)
    throw err
  }
}

async function publishYoutube(data) {
  if (!browser) {
    browser = await launchBrowser()
  }
  const page = await browser.newPage()
  try {
    await page.goto('https://www.youtube.com/upload')
    await page.waitForTimeout(3000) // Let Vue UI settle
  } catch (err) {
    console.error('Upload error:', err)
    throw err
  }
}
/**
 * @param {string} content - The content of the post
 * @returns {{tags: string[], content: string}} - The tags of the post and the content without tags
 */
function getTagsFromContent(content) {
  const tags = content.match(/#(\w+)/g)
  const ret = tags ? tags.map((tag) => tag.slice(1)) : []
  console.log('🦄🦄ret:', ret)
  // remove tags from content
  for (const tag of ret) {
    content = content.replace(`#${tag}`, '')
  }
  // remove spaces and trailing \n from content
  content = content.trim().replace(/\n+$/, '')

  return { tags: ret, content }
}
async function copyPasteContent(page, content) {
  await page.evaluate(async (text) => {
    await navigator.clipboard.writeText(text)
  }, content || '')
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+V' : 'Control+V'
  )
}
