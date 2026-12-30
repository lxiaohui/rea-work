const { app, BrowserWindow, Menu, clipboard, shell } = require('electron')
const { CodexAgentService } = require('./service')
const { popupLocalPathContextMenu } = require('./localPathContextMenu')
const { setEvaiOfficialLlmConfig } = require('../evaiOfficialLlmConfig')
const { ComputerUseService } = require('../computerUse/service')
const { managedRuntimeRoots } = require('../managedRuntimeMigration')
const { getCodexTrafficDiagnostics } = require('./trafficDiagnostics')
const { CodexEventCoalescer } = require('./eventCoalescer')
const { randomUUID } = require('crypto')
const path = require('path')
const { getMainWindow } = require('../../main-window')
const { prepareCanvasWorkspace } = require('./canvasWorkspace')
const { respondToServerRequest } = require('./serverRequestResponse')
const { ConfiguredWorkflowRegistry } = require('./configuredWorkflows')

const services = new Map()
const indexesByUserDataDir = new Map()
let forwardingReady = false
let eventCoalescer = null
const pendingCanvasRequests = new Map()
const CANVAS_REQUEST_TIMEOUT_MS = 45 * 1000
let configuredWorkflowServiceFactory = null
const pendingWorkflowPreprocessing = new Map()

function configureConfiguredWorkflowServiceFactory(factory) {
  configuredWorkflowServiceFactory = factory
}

function workflowPreprocessingHandler({ signal, preprocessing, parameterDefinitions, parameters, threadId, turnId, projectPath } = {}) {
  const win = getMainWindow()
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return Promise.reject(new Error('执行前处理需要可用的 EvaiX 窗口'))
  const requestId = randomUUID()
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      pendingWorkflowPreprocessing.delete(requestId)
    }
    const abort = () => {
      cleanup()
      try { win.webContents.send('codex-workflow-preprocessing-cancel', { requestId }) } catch {}
      reject(new Error('工作流执行前处理已取消'))
    }
    const timer = setTimeout(() => { cleanup(); try { win.webContents.send('codex-workflow-preprocessing-cancel', { requestId }) } catch {}; reject(new Error('工作流执行前处理超时')) }, 120000)
    pendingWorkflowPreprocessing.set(requestId, { senderId: win.webContents.id, resolve: result => { cleanup(); resolve(result) }, reject: error => { cleanup(); reject(error) }, cancel: abort })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) { abort(); return }
    try { win.webContents.send('codex-workflow-preprocessing-request', { requestId, preprocessing, parameterDefinitions, parameters, threadId, turnId, projectPath }) }
    catch (error) { cleanup(); reject(error) }
  })
}

function resolveWorkflowPreprocessingRequest(event, payload = {}) {
  const pending = pendingWorkflowPreprocessing.get(String(payload.requestId || ''))
  if (!pending) return { ok: false, error: 'Unknown workflow preprocessing request.' }
  if (event.sender.id !== pending.senderId || event.senderFrame !== event.sender.mainFrame) return { ok: false, error: 'Invalid workflow preprocessing responder.' }
  if (payload.error) pending.reject(new Error(String(payload.error)))
  else pending.resolve(payload.parameters)
  return { ok: true }
}

function canvasToolHandler(params = {}) {
  const signal = params.signal
  const cancellationError = () => Object.assign(new Error('画布操作已取消。'), { name: 'AbortError' })
  if (signal?.aborted) return Promise.reject(cancellationError())
  const windows = [getMainWindow()].filter((win) => win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed())
  if (!windows.length) return Promise.reject(new Error('没有可用的画布窗口。'))
  const requestId = randomUUID()
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, result, cancelRenderer = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      pendingCanvasRequests.delete(requestId)
      if (cancelRenderer) for (const win of windows) {
        try { win.webContents.send('canvas-agent-cancel', { requestId }) } catch { /* window may already be closed */ }
      }
      if (error) reject(error)
      else resolve(result)
    }
    const abort = () => finish(cancellationError(), undefined, true)
    const timer = setTimeout(() => finish(new Error('画布操作超时，请确认无限画布页面仍处于打开状态。'), undefined, true), CANVAS_REQUEST_TIMEOUT_MS)
    pendingCanvasRequests.set(requestId, { resolve: result => finish(null, result), reject: error => finish(error), cancel: abort, senderId: windows[0].webContents.id })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) { abort(); return }
    const payload = { requestId, tool: params.tool, threadId: params.threadId, turnId: params.turnId, arguments: params.arguments || {} }
    try { windows[0].webContents.send('canvas-agent-request', payload) } catch (error) { finish(error) }
  })
}

function resolveCanvasToolRequest(event, payload = {}) {
  const requestId = String(payload.requestId || '')
  const pending = pendingCanvasRequests.get(requestId)
  if (!pending) return { ok: false, error: 'Unknown canvas request.' }
  if (event.sender.id !== pending.senderId || event.senderFrame !== event.sender.mainFrame) return { ok: false, error: 'Invalid canvas responder.' }
  if (payload.error) pending.reject(new Error(String(payload.error)))
  else pending.resolve(payload.result || { contentItems: [], success: true })
  return { ok: true }
}

function getService(workspaceId = 'evai-x') {
  const key = workspaceId === 'canvas' ? 'canvas' : 'evai-x'
  if (services.has(key)) return services.get(key)
  const userDataDir = process.env.USER_DATA_DIR || app.getPath('userData')
  const resolvedUserDataDir = path.resolve(userDataDir)
  const indexKey = process.platform === 'win32' ? resolvedUserDataDir.toLowerCase() : resolvedUserDataDir
  const getManagedRuntimeRoots = () => managedRuntimeRoots({ localAppData: process.env.LOCALAPPDATA })
  const service = new CodexAgentService({
    workspaceId: key,
    userDataDir,
    documentsDir: app.getPath('documents'),
    downloadsDir: app.getPath('downloads'),
    isPackaged: app.isPackaged,
    managedRuntimeRoots: getManagedRuntimeRoots,
    computerUse: new ComputerUseService({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      userDataDir: app.getPath('userData'),
      managedRuntimeRoot: () => getManagedRuntimeRoots().cuaNode,
    }),
    canvasToolHandler,
    configuredWorkflowRegistry: new ConfiguredWorkflowRegistry({ getWorkflowService: () => configuredWorkflowServiceFactory?.(), preprocess: workflowPreprocessingHandler }),
  })
  // The index caches its whole document. One owner per file prevents a second
  // workspace from overwriting changes with an independently cached snapshot.
  if (indexesByUserDataDir.has(indexKey)) service.index = indexesByUserDataDir.get(indexKey)
  else indexesByUserDataDir.set(indexKey, service.index)
  services.set(key, service)
  return service
}

function resolveWorkspace(payload = {}) {
  const explicitWorkspace = payload.workspaceId || payload.workspace
  if (explicitWorkspace === 'canvas' || explicitWorkspace === 'evai-x') return explicitWorkspace
  const projectPath = String(payload.projectPath || '').replace(/\\/g, '/')
  if (projectPath.includes('/canvas-agent/')) return 'canvas'
  // The services share a persisted index; membership alone does not establish ownership.
  if (payload.threadId) {
    for (const service of services.values()) {
      const thread = service.index.getThread(payload.threadId)
      if (String(thread?.projectPath || '').replace(/\\/g, '/').includes('/canvas-agent/')) return 'canvas'
    }
  }
  return 'evai-x'
}

function trafficDiagnostics() {
  return getCodexTrafficDiagnostics(process.env.USER_DATA_DIR || app.getPath('userData'))
}

function deliverToAll(payload) {
  const windows = BrowserWindow.getAllWindows()
  let delivered = 0
  for (const win of windows) {
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send('codex-agent-event', payload)
      delivered += 1
    } catch {
      // A renderer can disappear between the liveness check and send.
    }
  }
  trafficDiagnostics().recordMainEvent(payload, { windowCount: windows.length, delivered })
}

function ensureForwarding() {
  if (forwardingReady) return
  forwardingReady = true
  eventCoalescer = new CodexEventCoalescer({
    forward: deliverToAll,
    onRaw: (event) => trafficDiagnostics().recordMainRawEvent(event),
  })
}

function ensureServiceForwarding(service) {
  ensureForwarding()
  if (service.__canvasForwardingAttached) return
  service.__canvasForwardingAttached = true
  service.on('event', (event) => eventCoalescer.push({ ...event, params: { ...(event.params || {}), workspaceId: service.workspaceId } }))
}

function wrap(handler) {
  return async (_event, payload) => {
    try {
      const service = getService(resolveWorkspace(payload))
      ensureServiceForwarding(service)
      return await handler(service, payload || {})
    } catch (error) {
      return { ok: false, error: String(error?.message || error) }
    }
  }
}

function wrapWithEvent(handler) {
  return async (event, payload) => {
    try {
      const service = getService(resolveWorkspace(payload))
      ensureServiceForwarding(service)
      return await handler(service, event, payload || {})
    } catch (error) {
      return { ok: false, error: String(error?.message || error) }
    }
  }
}

function createCodexAgentIpcHandlers() {
  return {
    'codex-workflow-preprocessing-response': resolveWorkflowPreprocessingRequest,
    'canvas-agent-response': (event, payload) => resolveCanvasToolRequest(event, payload),
    'canvas-agent-prepare': (event, payload = {}) => {
      if (event.sender !== getMainWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false, error: 'Invalid canvas window.' }
      try {
        // Warm the canvas-owned Codex runtime so subsequent thread resume calls
        // route by thread id even before a new turn is sent.
        getService('canvas')
        return { ok: true, ...prepareCanvasWorkspace(process.env.USER_DATA_DIR || app.getPath('userData'), payload.projectId) }
      } catch (error) { return { ok: false, error: String(error.message || error) } }
    },
    'evai-official-llm-config-set': wrap(async (codexAgent, payload) => {
      setEvaiOfficialLlmConfig(payload.config)
      const runtimes = [...services.values()]
      const results = await Promise.all(runtimes.map((service) => service.requestSettingsRefresh()))
      const failure = results.find((result) => !result.ok)
      if (failure) return failure
      return {
        ...results[runtimes.indexOf(codexAgent)],
        ...(results.some((result) => result.pending) ? { pending: true } : {}),
      }
    }),
    'codex-agent-status': wrap((codexAgent) => codexAgent.getStatus()),
    'codex-agent-list-projects': wrap((codexAgent) => codexAgent.listProjects()),
    'codex-agent-open-project': wrap((codexAgent, payload) => codexAgent.openProject(payload.projectPath)),
    'codex-agent-remove-project': wrap((codexAgent, payload) => codexAgent.removeProject(payload)),
    'codex-agent-start-thread': wrap((codexAgent, payload) => codexAgent.startThread(payload)),
    'codex-agent-resume-thread': wrap((codexAgent, payload) => codexAgent.resumeThread(payload)),
    'codex-agent-list-thread-turns': wrap((codexAgent, payload) => codexAgent.listThreadTurns(payload)),
    'codex-agent-list-thread-items': wrap((codexAgent, payload) => codexAgent.listThreadItems(payload)),
    'codex-agent-compact-thread': wrap((codexAgent, payload) => codexAgent.compactThread(payload)),
    'codex-agent-send-turn': wrap((codexAgent, payload) => codexAgent.sendTurn(payload)),
    'codex-agent-retry-failed-turn': wrap((codexAgent, payload) => codexAgent.retryFailedTurn(payload)),
    'codex-agent-steer-turn': wrap((codexAgent, payload) => codexAgent.steerTurn(payload)),
    'codex-agent-submit-follow-up': wrap((codexAgent, payload) => codexAgent.submitFollowUp(payload)),
    'codex-agent-list-follow-ups': wrap((codexAgent, payload) => codexAgent.listFollowUpQueue(payload)),
    'codex-agent-update-follow-up': wrap((codexAgent, payload) => codexAgent.updateFollowUp(payload)),
    'codex-agent-remove-follow-up': wrap((codexAgent, payload) => codexAgent.removeFollowUp(payload)),
    'codex-agent-reorder-follow-ups': wrap((codexAgent, payload) => codexAgent.reorderFollowUps(payload)),
    'codex-agent-steer-follow-up': wrap((codexAgent, payload) => codexAgent.steerQueuedFollowUp(payload)),
    'codex-agent-resume-follow-ups': wrap((codexAgent, payload) => codexAgent.resumeFollowUpQueue(payload)),
    'codex-agent-set-follow-up-mode': wrap((codexAgent, payload) => codexAgent.setFollowUpQueueMode(payload)),
    'codex-agent-interrupt-turn': wrap((codexAgent, payload) => codexAgent.interruptTurn(payload)),
    'codex-agent-respond-server-request': wrap(respondToServerRequest),
    'codex-agent-rename-thread': wrap((codexAgent, payload) => codexAgent.renameThread(payload)),
    'codex-agent-set-thread-pinned': wrap((codexAgent, payload) => codexAgent.setThreadPinned(payload)),
    'codex-agent-archive-thread': wrap((codexAgent, payload) => codexAgent.archiveThread(payload)),
    'codex-agent-delete-thread': wrap((codexAgent, payload) => codexAgent.deleteThread(payload)),
    'codex-agent-export-diagnostics': wrap((codexAgent) => codexAgent.exportDiagnostics()),
    'codex-agent-report-traffic': wrapWithEvent((_codexAgent, event, payload) => {
      const sender = event?.sender
      getCodexTrafficDiagnostics(process.env.USER_DATA_DIR || app.getPath('userData'))
        .recordRendererReport(payload, { id: sender?.id, url: sender?.getURL?.() })
      return { ok: true }
    }),
    'codex-agent-refresh-settings': wrap((codexAgent, payload) => codexAgent.refreshSettings(payload)),
    'codex-agent-test-config': wrap((codexAgent, payload) => codexAgent.testConfig(payload)),
    'codex-agent-list-catalog': wrap((codexAgent, payload) => codexAgent.listCatalog(payload)),
    'codex-agent-search-files': wrap((codexAgent, payload) => codexAgent.searchFiles(payload)),
    'codex-agent-open-path': wrap((codexAgent, payload) => codexAgent.openPath(payload.path, payload)),
    'codex-agent-show-path-context-menu': wrapWithEvent((codexAgent, event, payload) =>
      popupLocalPathContextMenu({
        event,
        payload,
        codexAgent,
        MenuApi: Menu,
        BrowserWindowApi: BrowserWindow,
        clipboardApi: clipboard,
        shellApi: shell,
      })
    ),
    'codex-agent-list-capabilities': wrap((codexAgent, payload) => codexAgent.listCapabilities(payload)),
    'codex-agent-save-mcp-server': wrap((codexAgent, payload) => codexAgent.saveMcpServer(payload)),
    'codex-agent-delete-mcp-server': wrap((codexAgent, payload) => codexAgent.deleteMcpServer(payload)),
    'codex-agent-set-mcp-server-enabled': wrap((codexAgent, payload) => codexAgent.setMcpServerEnabled(payload)),
    'codex-agent-update-mcp-disabled-tools': wrap((codexAgent, payload) => codexAgent.updateMcpDisabledTools(payload)),
    'codex-agent-set-skill-enabled': wrap((codexAgent, payload) => codexAgent.setSkillEnabled(payload)),
    'codex-agent-image-model-settings': wrap((codexAgent) => codexAgent.imageModelSettingsAsync()),
    'codex-agent-set-image-model-preference': wrap(async (codexAgent, payload) => {
      await codexAgent.refreshConfiguredWorkflowCatalog()
      return codexAgent.setImageModelPreference(payload)
    }),
    'codex-agent-resolve-image-model-selection': wrap(async (codexAgent, payload) => {
      await codexAgent.refreshConfiguredWorkflowCatalog()
      return codexAgent.resolveImageModelSelection(payload)
    }),
    'codex-agent-update-image-model-selection': wrap(async (codexAgent, payload) => {
      await codexAgent.refreshConfiguredWorkflowCatalog()
      return codexAgent.updateImageModelSelection(payload)
    }),
    'codex-agent-cancel-image-model-selection': wrap((codexAgent, payload) =>
      codexAgent.cancelImageModelSelection(payload)
    ),
    'codex-agent-video-model-settings': wrap((codexAgent) => codexAgent.videoModelSettingsAsync()),
    'codex-agent-set-video-model-preference': wrap(async (codexAgent, payload) => {
      await codexAgent.refreshConfiguredWorkflowCatalog()
      return codexAgent.setVideoModelPreference(payload)
    }),
    'codex-agent-resolve-video-model-selection': wrap(async (codexAgent, payload) => {
      await codexAgent.refreshConfiguredWorkflowCatalog()
      return codexAgent.resolveVideoModelSelection(payload)
    }),
    'codex-agent-update-video-model-selection': wrap(async (codexAgent, payload) => {
      await codexAgent.refreshConfiguredWorkflowCatalog()
      return codexAgent.updateVideoModelSelection(payload)
    }),
    'codex-agent-cancel-video-model-selection': wrap((codexAgent, payload) =>
      codexAgent.cancelVideoModelSelection(payload)
    ),
    'codex-agent-import-skill': wrap((codexAgent, payload) => codexAgent.importSkill(payload)),
    'codex-agent-read-skill': wrap((codexAgent, payload) => codexAgent.readSkill(payload)),
    'codex-agent-read-user-text': wrap((codexAgent, payload) => codexAgent.readUserText(payload)),
    'codex-agent-open-skill': wrap((codexAgent, payload) => codexAgent.openSkill(payload)),
    'codex-agent-uninstall-skill': wrap((codexAgent, payload) => codexAgent.uninstallSkill(payload)),
    'codex-agent-open-skills-directory': wrap((codexAgent) => codexAgent.openSkillsDirectory()),
    'codex-agent-open-mcp-resource': wrap((codexAgent, payload) => codexAgent.openMcpResource(payload)),
    'codex-agent-download-mcp-resource': wrap((codexAgent, payload) => codexAgent.downloadMcpResource(payload)),
    'codex-agent-login-mcp-server': wrap((codexAgent, payload) => codexAgent.loginMcpServer(payload)),
  }
}

async function stopCodexAgentService() {
  for (const pending of [...pendingCanvasRequests.values()]) pending.cancel()
  for (const pending of [...pendingWorkflowPreprocessing.values()]) pending.cancel()
  await Promise.all([...services.values()].map((service) => service.stopClient()))
  services.clear()
  indexesByUserDataDir.clear()
  eventCoalescer?.dispose()
  eventCoalescer = null
  forwardingReady = false
  trafficDiagnostics().flushMainBuckets()
}

module.exports = {
  configureConfiguredWorkflowServiceFactory,
  createCodexAgentIpcHandlers,
  stopCodexAgentService,
}
