const path = require('path')
const { spawn } = require('child_process')
const { randomUUID } = require('crypto')
const { EventEmitter } = require('events')
const { resolveComputerUseRuntime } = require('./runtimeResolver')
const { SkyClient } = require('./skyClient')
const { evaluateComputerUseAction } = require('./policy')
const { ComputerUseApprovalsStore } = require('./approvalsStore')
const { ComputerUseOrchestrator } = require('./orchestrator')
const { WindowsHelperClient } = require('./windowsHelperClient')

const ACTIONS_REQUIRING_STATE = new Set(['click', 'scroll', 'drag', 'set_value', 'perform_secondary_action', 'press_key', 'type_text'])

function asWindowId(window) {
  return window && (window.id ?? window.windowId ?? window.handle)
}

function withScreenshotDataUrl(result) {
  if (!result || typeof result !== 'object' || !result.screenshot) return result
  const screenshot = result.screenshot
  const bytes = screenshot instanceof Uint8Array
    ? screenshot
    : screenshot.bytes instanceof Uint8Array ? screenshot.bytes
      : screenshot.data instanceof Uint8Array ? screenshot.data : null
  if (!bytes) return result
  const dataUrl = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
  return { ...result, screenshot: { ...screenshot, data_url: dataUrl, dataUrl, bytes } }
}

function normalizeNativeState(result) {
  if (!result || typeof result !== 'object' || result.screenshot || !Array.isArray(result.screenshots)) return result
  const first = result.screenshots.find((item) => typeof item?.url === 'string')
  if (!first) return result
  return { ...result, screenshot: { ...first, data_url: first.url, dataUrl: first.url } }
}

class ComputerUseService extends EventEmitter {
  constructor(options = {}) {
    super()
    this.options = options
    this.runtimeResolver = options.runtimeResolver || resolveComputerUseRuntime
    this.resolveRuntime = options.resolveRuntime || (() => this.runtimeResolver({
      cwd: options.cwd || process.cwd(),
      resourcesPath: options.resourcesPath,
      isPackaged: options.isPackaged,
      platform: options.platform || process.platform,
      arch: options.arch || process.arch,
      runtimeRoot: options.runtimeRoot,
      managedRuntimeRoot: typeof options.managedRuntimeRoot === 'function'
        ? options.managedRuntimeRoot()
        : options.managedRuntimeRoot,
    }))
    this.spawnImpl = options.spawnImpl || spawn
    this.client = null
    this.child = null
    this.nativeHelper = options.nativeHelper || null
    this.stopping = false
    this.stateTokens = new Map()
    this.status = 'idle'
    this.lastError = ''
    this.approvals = options.approvals || new ComputerUseApprovalsStore({
      filePath: path.join(options.userDataDir || process.cwd(), 'computer-use-approvals.json'),
    })
    this.pendingApprovals = new Map()
    this.orchestrator = new ComputerUseOrchestrator({
      service: this,
      approvals: this.approvals,
      requestApproval: (request) => new Promise((resolve) => {
        const approvalId = randomUUID()
        this.pendingApprovals.set(approvalId, { resolve, request })
        this.emit('event', { type: 'approval_pending', approvalId, ...request })
      }),
    })
    this.orchestrator.on('activity', (event) => this.emit('event', event))
  }

  getStatus() {
    const runtime = this.resolveRuntime()
    return { status: this.status, available: runtime.available, transport: this.nativeHelper ? 'native_helper' : this.client ? 'node_repl' : 'idle', runtime: runtime.available ? {
      version: runtime.version, root: runtime.root, nativeHelperPath: runtime.nativeHelperPath || '',
    } : null, error: this.lastError || runtime.reason || '' }
  }

  async start() {
    if (this.client) return this.getStatus()
    this.stopping = false
    const runtime = this.resolveRuntime()
    if (!runtime.available) throw new Error(runtime.reason)
    const env = {
      ...process.env,
      NODE_REPL_TRUSTED_SERVICES: JSON.stringify({ sky: '@oai/sky/service' }),
      NODE_REPL_NODE_MODULE_DIRS: runtime.nodeModulesPath,
      NODE_REPL_TRUSTED_CODE_PATHS: runtime.nodeModulesPath,
      NODE_REPL_TRUSTED_RPC_ENABLED: '1',
      NODE_PATH: runtime.nodeModulesPath,
      PATH: [path.dirname(runtime.nodePath), runtime.nodeModulesPath, process.env.PATH || ''].join(path.delimiter),
    }
    const useNativeHelper = this.options.useNativeHelper !== false && Boolean(runtime.nativeHelperPath)
    if (useNativeHelper) {
      if (!this.nativeHelper) {
        this.nativeHelper = new WindowsHelperClient({
          helperPath: runtime.nativeHelperPath,
          spawnImpl: this.options.helperSpawnImpl || this.spawnImpl,
          env,
          approvalHandler: this.options.nativeApprovalHandler || (async (request) => {
            const decision = await this.requestNativeApproval(request)
            return { action: decision ? 'accept' : 'decline', ...(decision === 'always' ? { _meta: { persist: 'always' } } : {}) }
          }),
        })
      }
      this.nativeHelper.once('close', (error) => {
        if (this.stopping) return
        this.client = null
        this.nativeHelper = null
        this.status = 'failed'
        this.lastError = error?.message || 'Computer Use native helper closed'
        this.emit('event', { type: 'runtime_closed', error: this.lastError })
      })
      this.nativeHelper.start()
      this.client = { nativeHelper: true }
      this.status = 'ready'
      this.lastError = ''
      this.emit('event', { type: 'runtime_ready', transport: 'native_helper' })
      return this.getStatus()
    }
    this.child = this.spawnImpl(runtime.nodeReplPath, [], {
      cwd: runtime.root,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.client = new SkyClient({ child: this.child, timeoutMs: this.options.timeoutMs })
    this.client.on('close', (error) => {
      if (this.stopping) return
      this.status = 'failed'
      this.lastError = error?.message || 'Computer Use runtime closed'
      this.client = null
      this.child = null
      this.emit('event', { type: 'runtime_closed', error: this.lastError })
    })
    try {
      await this.client.initialize()
      this.status = 'ready'
      this.lastError = ''
      this.emit('event', { type: 'runtime_ready' })
      return this.getStatus()
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  async stop() {
    this.stopping = true
    for (const pending of this.pendingApprovals.values()) pending.resolve(false)
    this.pendingApprovals.clear()
    const client = this.client
    this.client = null
    this.child = null
    this.stateTokens.clear()
    this.status = 'idle'
    this.lastError = ''
    if (client?.close) await client.close()
    if (this.nativeHelper) {
      this.nativeHelper.close()
      this.nativeHelper = null
    }
    this.emit('event', { type: 'runtime_stopped' })
    return { status: this.status }
  }

  async cancel() {
    for (const pending of this.pendingApprovals.values()) pending.resolve(false)
    this.pendingApprovals.clear()
    this.orchestrator.cancelled = true
    return this.stop()
  }

  async _execute(method, args, options = {}) {
    if (!this.client && !this.nativeHelper) await this.start()
    if (ACTIONS_REQUIRING_STATE.has(method)) {
      const windowId = asWindowId(args?.window)
      const expected = this.stateTokens.get(String(windowId))
      if (!options.stateToken || !expected || options.stateToken !== expected) {
        throw new Error('Computer Use state is stale; capture window state before acting.')
      }
    }
    const result = this.nativeHelper
      ? await this.nativeHelper.request(method, args, options.codexTurnMetadata || {}, options.timeoutMs)
      : await this.client.execute(method, args, options.timeoutMs)
    if (ACTIONS_REQUIRING_STATE.has(method)) this.stateTokens.delete(String(asWindowId(args?.window)))
    return result
  }

  async listApps() { return this._execute('list_apps') }
  async listWindows() { return this._execute('list_windows') }
  async getWindow(args) { return this._execute('get_window', args) }
  async launchApp(args = {}) { return this.action('launch_app', args, args) }
  async activateWindow(args = {}) { return this.action('activate_window', args, { ...args, allowAll: true }) }

  async getWindowState(args = {}) {
    let result
    try {
      result = await this._execute('get_window_state', args)
    } catch (error) {
      const message = String(error?.message || error)
      if (!args.include_screenshot || !/SetIsBorderRequired|0x80004002|screenshot/i.test(message)) throw error
      result = await this._execute('get_window_state', { ...args, include_screenshot: false, include_text: true })
      result = { ...result, screenshotUnavailable: message }
    }
    const token = randomUUID()
    const windowId = asWindowId(args.window)
    if (windowId !== undefined) this.stateTokens.set(String(windowId), token)
    return { ...withScreenshotDataUrl(normalizeNativeState(result)), stateToken: token }
  }

  async action(method, args = {}, options = {}) {
    const window = args.window || options.window
    const appId = String(window?.appId || window?.app?.id || window?.processName || window?.exe || '').trim()
    const decision = (this.options.policy || evaluateComputerUseAction)(method, args, {
      ...options,
      approved: options.approved === true || args.approved === true || (appId && this.approvals.has(appId)),
    })
    if (!decision.allowed) {
      this.emit('event', { type: 'approval_required', method, highRisk: Boolean(decision.highRisk) })
      throw new Error(decision.reason)
    }
    const payload = { ...args }
    delete payload.stateToken
    delete payload.approved
    return this._execute(method, payload, { ...options, stateToken: options.stateToken || args.stateToken })
  }

  async orchestratedAction(method, args = {}, metadata = {}) {
    this.orchestrator.cancelled = false
    return this.orchestrator.execute(method, args, metadata)
  }

  resolveApproval(approvalId, decision = 'reject') {
    const pending = this.pendingApprovals.get(String(approvalId || ''))
    if (!pending) return false
    this.pendingApprovals.delete(String(approvalId))
    pending.resolve(decision === 'always' ? 'always' : decision === 'approve' || decision === true)
    return true
  }

  requestNativeApproval(request = {}) {
    return new Promise((resolve) => {
      const approvalId = randomUUID()
      const appId = String(request.app || request.appId || '').trim()
      const pending = { resolve, request: { ...request, appId, source: 'native_helper' } }
      this.pendingApprovals.set(approvalId, pending)
      this.emit('event', { type: 'approval_pending', approvalId, ...pending.request })
    })
  }

  listAppApprovals() { return this.approvals.list() }
  setAppApproval(payload = {}) { return this.approvals.set(payload.id, { displayName: payload.displayName }) }
  removeAppApproval(id) { return this.approvals.remove(id) }
}

module.exports = { ComputerUseService, ACTIONS_REQUIRING_STATE }
