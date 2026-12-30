/**
 * Electron 本体更新（Windows）- 更新服务（AppUpdateService）
 *
 * 目标：
 * - 只在 Windows + 打包模式启用 electron-updater（generic provider）
 * - 提供可复用的状态机与方法：init / check / download / quitAndInstall / getState
 * - 错误要“可定位”：URL、HTTP 状态码、返回头、前 200 字符（用于排查 403/HTML/缓存等）
 *
 * 说明：
 * - 这个文件本身不主动触发更新，也不改动现有逻辑；后续由 main.js / IPC 决定何时调用。
 * - 当前仅支持 Windows；其他平台默认 no-op（返回 disabled）。
 */

const got = require('got')
const { EventEmitter } = require('events')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { resolveLauncherPath, writePreparedUpdate } = require('./launcherHandoff')
const { ManagedRuntimeStore } = require('./managedRuntimeStore')
const { ManagedRuntimeUpdater } = require('./managedRuntimeUpdater')
const { getWindowsTargetTriple, resolveRuntimeRoot } = require('./codexAgent/runtimeResolver')
const { validateRoot: validateToolchainRoot } = require('./codexAgent/toolchainResolver')
const { validateRoot: validateComputerUseRoot } = require('./computerUse/runtimeResolver')
const { getUpdateEndpoints } = require('./updateChannel')

const { appBaseUrl: APP_UPDATE_BASE_URL } = getUpdateEndpoints()

function tryGetElectronApp() {
  try {
    // eslint-disable-next-line import/no-extraneous-dependencies
    const { app } = require('electron')
    return app
  } catch {
    return null
  }
}

function tryGetAutoUpdater() {
  try {
    // eslint-disable-next-line import/no-extraneous-dependencies
    const { autoUpdater } = require('electron-updater')
    return autoUpdater
  } catch (error) {
    return { __evaiLoadError: String(error?.message || error) }
  }
}

function isWinPackaged() {
  const app = tryGetElectronApp()
  if (!app) return false
  return Boolean(app.isPackaged && process.platform === 'win32')
}

async function startLauncherHandoff({ installerPath, version, app, spawnImpl = spawn, localAppData = process.env.LOCALAPPDATA }) {
  const local = String(localAppData || '').trim()
  if (!String(version || '').trim()) return false
  const executable = app?.getPath?.('exe') || process.execPath
  const installDir = path.dirname(executable)
  const launcherDir = local ? path.join(local, 'Evai', 'Launcher') : ''
  const launcherPath = resolveLauncherPath({ executable, localAppData: local })
  if (!launcherPath || !fs.existsSync(launcherPath)) return false

  const statePath = path.join(launcherDir, 'pending-update.json')
  writePreparedUpdate(statePath, {
    installerPath,
    installDir,
    corePid: process.pid,
    version,
  })
  // spawn() returns before Windows confirms process creation. Keep the Core
  // running until the Launcher starts, and propagate asynchronous failures so
  // shutdown preparation can be released without starting a second installer.
  return new Promise((resolve, reject) => {
    const child = spawnImpl(launcherPath, ['--apply-update', statePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    const onError = (error) => {
      child.removeListener('spawn', onSpawn)
      reject(error)
    }
    const onSpawn = () => {
      child.removeListener('error', onError)
      child.unref()
      resolve(true)
    }
    child.once('error', onError)
    child.once('spawn', onSpawn)
  })
}

function requiresExternalRuntimes(resourcesPath = process.resourcesPath || '') {
  return ['codex', 'agent-toolchain', 'cua-node'].some((id) => !fs.existsSync(path.join(resourcesPath, id)))
}

function supportsManagedRuntimeUpdates(resourcesPath = process.resourcesPath || '') {
  const root = String(resourcesPath || '').trim()
  return Boolean(root)
    && fs.existsSync(path.join(root, 'runtime-update-public.pem'))
    && fs.existsSync(path.join(root, 'launcher', 'EvaiLauncher.exe'))
}

function createPackagedRuntimeUpdater({ baseUrl, resourcesPath = process.resourcesPath || '', localAppData = process.env.LOCALAPPDATA } = {}) {
  const publicKeyPath = path.join(resourcesPath, 'runtime-update-public.pem')
  const publicKey = fs.readFileSync(publicKeyPath, 'utf8')
  const platform = process.platform
  const arch = process.arch
  const targetTriple = getWindowsTargetTriple(platform, arch)
  return new ManagedRuntimeUpdater({
    baseUrl,
    publicKey,
    store: new ManagedRuntimeStore({ localAppData }),
    validators: {
      codex: (root) => resolveRuntimeRoot(root, { platform, arch, targetTriple, allowVersionMismatch: true }).available,
      'agent-toolchain': (root) => validateToolchainRoot(root, { platform, arch, allowVersionMismatch: true }).available,
      'cua-node': (root) => validateComputerUseRoot(root, { platform, arch }).available,
    },
  })
}

function ensureAppUpdateConfigFile({ userDataDir, baseUrl, updaterCacheDirName }) {
  const safeUserDataDir = userDataDir || null
  if (!safeUserDataDir) return null

  const dir = path.join(safeUserDataDir, 'evai-updater')
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    // ignore
  }

  const cfgPath = path.join(dir, 'app-update.yml')

  // electron-updater 会默认去读 resources/app-update.yml；为了避免缺文件报错，这里把 updateConfigPath 指向可写目录。
  // 对 generic provider，我们只需要提供 provider/url 即可。
  const cacheName = String(updaterCacheDirName || '').trim()
  const desired = [
    'provider: generic',
    `url: ${String(baseUrl).replace(/\\+$/, '').replace(/\/+$/, '')}`,
    'channel: latest',
    // Some CDNs/storage backends (e.g. COS) support single-range (206) but not multi-range
    // multipart/byteranges, which breaks differential download. Force single-range requests.
    'useMultipleRangeRequest: false',
    // We ship a full NSIS installer, not a web installer.
    'disableWebInstaller: true',
    ...(cacheName ? [`updaterCacheDirName: ${cacheName}`] : []),
    '',
  ].join('\n')

  try {
    const exists = fs.existsSync(cfgPath)
    const current = exists ? fs.readFileSync(cfgPath, 'utf-8') : ''
    if (!exists || current.trim() !== desired.trim()) {
      fs.writeFileSync(cfgPath, desired, 'utf-8')
    }
  } catch {
    // ignore
  }

  return cfgPath
}

async function probeLatestYml(baseUrl) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/latest.yml`
  try {
    const resp = await got(url, {
      timeout: { request: 15000 },
      retry: { limit: 0 },
      responseType: 'text',
      headers: {
        // 避免某些 CDN 返回 HTML 的默认页
        accept: 'text/yaml, text/plain, */*',
      },
    })
    const body = typeof resp.body === 'string' ? resp.body : String(resp.body || '')
    const head = body.slice(0, 200).replace(/\s+/g, ' ').trim()
    return {
      ok: true,
      url,
      statusCode: resp.statusCode,
      headers: resp.headers,
      head,
    }
  } catch (e) {
    const resp = e?.response
    const body = resp?.body ? String(resp.body) : ''
    const head = body.slice(0, 200).replace(/\s+/g, ' ').trim()
    return {
      ok: false,
      url,
      statusCode: resp?.statusCode,
      headers: resp?.headers,
      head,
      error: String(e?.message || e),
    }
  }
}

function resolveUpdaterCacheRoot(cacheName) {
  const name = String(cacheName || '').trim()
  const local = String(process.env.LOCALAPPDATA || '').trim()
  if (!name || !local) return null
  return path.join(local, name)
}

function resolveUpdateFileUrl(baseUrl, relativeOrAbsolute) {
  const raw = String(relativeOrAbsolute || '').trim()
  if (!raw) return null
  try {
    return new URL(raw).toString()
  } catch {
    // relative
  }
  const root = String(baseUrl || '').replace(/\/+$/, '')
  if (!root) return raw
  return `${root}/${raw.replace(/^\/+/, '')}`
}

async function runPreparedInstall({ prepare, install, abort }) {
  let prepared = false
  let released = false
  const release = async () => {
    if (released) return
    released = true
    await abort?.()
  }
  try {
    const preparation = await prepare()
    if (preparation?.ok === false) {
      const detail = (preparation.errors || [])
        .map((item) => `${item.name}: ${item.error}`)
        .join('; ')
      await release()
      return { ok: false, error: `Unable to stop background services${detail ? `: ${detail}` : ''}` }
    }
    prepared = true
    const started = await install()
    if (started === false) {
      await release()
      return { ok: false, error: 'Failed to launch update installer' }
    }
    return { ok: true }
  } catch (error) {
    if (prepared) {
      try {
        await release()
      } catch (abortError) {
        return {
          ok: false,
          error: `${String(error?.message || error)}; failed to release shutdown preparation: ${String(abortError?.message || abortError)}`,
        }
      }
    }
    return { ok: false, error: String(error?.message || error) }
  }
}

async function probeRangeSupport(fileUrl) {
  const url = String(fileUrl || '').trim()
  if (!url) return { ok: false, error: 'missing_url' }

  try {
    const resp = await got(url, {
      method: 'GET',
      timeout: { request: 15000 },
      retry: { limit: 0 },
      headers: {
        range: 'bytes=0-1',
        // Avoid some CDNs returning HTML by default.
        accept: '*/*',
      },
      responseType: 'buffer',
    })

    return {
      ok: true,
      url,
      statusCode: resp.statusCode,
      acceptRanges: resp.headers?.['accept-ranges'],
      contentRange: resp.headers?.['content-range'],
      contentLength: resp.headers?.['content-length'],
    }
  } catch (e) {
    const resp = e?.response
    return {
      ok: false,
      url,
      statusCode: resp?.statusCode,
      acceptRanges: resp?.headers?.['accept-ranges'],
      contentRange: resp?.headers?.['content-range'],
      contentLength: resp?.headers?.['content-length'],
      error: String(e?.message || e),
    }
  }
}

function normalizeProgress(p) {
  if (!p || typeof p !== 'object') return null
  return {
    percent: typeof p.percent === 'number' ? p.percent : undefined,
    bytesPerSecond: typeof p.bytesPerSecond === 'number' ? p.bytesPerSecond : undefined,
    transferred: typeof p.transferred === 'number' ? p.transferred : undefined,
    total: typeof p.total === 'number' ? p.total : undefined,
  }
}

function extractUpdaterErrorDetails(err, fallbackUrl) {
  const message = String(err?.message || err || 'unknown error')

  const url =
    err?.url ||
    err?.request?.url ||
    err?.options?.url ||
    err?.requestOptions?.url ||
    fallbackUrl ||
    null

  const statusCode = err?.statusCode || err?.response?.statusCode
  const headers = err?.headers || err?.response?.headers

  const body = err?.response?.body ? String(err.response.body) : ''
  const head = body ? body.slice(0, 200).replace(/\s+/g, ' ').trim() : undefined

  return {
    message,
    url,
    statusCode,
    headers,
    head,
  }
}

class AppUpdateService {
  constructor(opts = {}) {
    this.baseUrl = opts.baseUrl || APP_UPDATE_BASE_URL
    this._prepareToInstall = opts.prepareToInstall || (async () => ({ ok: true }))
    this._abortInstall = opts.abortInstall || (() => undefined)
    this._launcherHandoff = opts.launcherHandoff || ((payload) => startLauncherHandoff(payload))
    this._quitApp = opts.quitApp || (() => tryGetElectronApp()?.quit?.())
    this._runtimeUpdater = opts.runtimeUpdater || null
    this._shouldPrepareRuntimes = opts.shouldPrepareRuntimes
      || opts.requiresExternalRuntimes
      || (() => supportsManagedRuntimeUpdates())
    this._installPromise = null
    this._inited = false
    this._initResult = null
    this._autoUpdater = null
    this._emitter = new EventEmitter()
    this._diag = {
      updateFileUrl: null,
      updateFileSize: null,
      rangeProbeDone: false,
      firstProgressLogged: false,
      downloadedFile: null,
      installerCacheRoot: null,
      updaterCacheDirName: null,
    }
    this._state = {
      enabled: false,
      status: 'idle', // idle | checking | available | downloading | downloaded | error
      currentVersion: null,
      availableVersion: null,
      downloadedVersion: null,
      progress: null,
      lastCheckAt: null,
      lastError: null,
      feed: {
        baseUrl: this.baseUrl,
        latestYmlUrl: `${String(this.baseUrl).replace(/\/+$/, '')}/latest.yml`,
        updateConfigPath: null,
      },
    }
  }

  setInstallLifecycle({ prepare, abort } = {}) {
    this._prepareToInstall = typeof prepare === 'function' ? prepare : async () => ({ ok: true })
    this._abortInstall = typeof abort === 'function' ? abort : () => undefined
  }

  /**
   * 订阅状态变化事件（在主进程用，用于推送到 renderer）
   * @param {(payload: { state: any }) => void} cb
   */
  onState(cb) {
    this._emitter.on('state', cb)
    return () => this._emitter.off('state', cb)
  }

  /**
   * 订阅下载进度事件（在主进程用，用于推送到 renderer）
   * @param {(payload: { percent?: number, bytesPerSecond?: number, transferred?: number, total?: number, state: any }) => void} cb
   */
  onProgress(cb) {
    this._emitter.on('progress', cb)
    return () => this._emitter.off('progress', cb)
  }

  getState() {
    return { ...this._state, progress: this._state.progress ? { ...this._state.progress } : null }
  }

  _emitState() {
    try {
      this._emitter.emit('state', { state: this.getState() })
    } catch {
      // ignore
    }
  }

  _emitProgress() {
    try {
      const progress = this._state.progress ? { ...this._state.progress } : {}
      this._emitter.emit('progress', { ...progress, state: this.getState() })
    } catch {
      // ignore
    }
  }

  init() {
    if (this._inited) return this._initResult || { ok: true, state: this.getState() }

    const app = tryGetElectronApp()
    const autoUpdaterResult = tryGetAutoUpdater()
    const autoUpdater = autoUpdaterResult?.__evaiLoadError ? null : autoUpdaterResult

    if (!app || !autoUpdater || !isWinPackaged()) {
      const reason = !app
        ? 'not_electron'
        : !autoUpdater
          ? 'auto_updater_unavailable'
          : process.platform !== 'win32'
            ? 'not_win32'
            : !app.isPackaged
              ? 'not_packaged'
              : 'unknown'
      this._state.enabled = false
      this._state.status = 'idle'
      this._state.currentVersion = app?.getVersion?.() || null
      // A missing updater can be transient while Electron is still starting.
      // Keep initialization retryable in that case instead of poisoning the singleton.
      this._inited = reason !== 'auto_updater_unavailable' && Boolean(app)
      this._emitState()
      this._initResult = {
        ok: true,
        disabled: true,
        reason,
        error: autoUpdaterResult?.__evaiLoadError || undefined,
        state: this.getState(),
      }
      return this._initResult
    }

    this._autoUpdater = autoUpdater
    this._state.enabled = true
    this._state.currentVersion = app.getVersion()

    // 避免 electron-updater 默认读取 resources/app-update.yml（缺失会报 ENOENT）
    try {
      const userDataDir = process.env.USER_DATA_DIR || app.getPath('userData')
      const cacheName = String(app.getName?.() || 'evai').trim().toLowerCase()
      const cfgPath = ensureAppUpdateConfigFile({
        userDataDir,
        baseUrl: this.baseUrl,
        // Keep consistent with default cache dir behavior under Windows.
        updaterCacheDirName: cacheName,
      })
      if (cfgPath) {
        autoUpdater.updateConfigPath = cfgPath
        this._state.feed.updateConfigPath = cfgPath
      }
      this._diag.updaterCacheDirName = cacheName
      this._diag.installerCacheRoot = resolveUpdaterCacheRoot(cacheName)
    } catch {
      // ignore
    }

    // 使用 generic provider，固定 feed URL（Windows）
    try {
      // Tencent COS commonly supports single-range (206) but not multi-range multipart/byteranges.
      // Force single-range requests to keep differential downloads working.
      autoUpdater.setFeedURL({ provider: 'generic', url: this.baseUrl, useMultipleRangeRequest: false })
    } catch (e) {
      this._state.status = 'error'
      this._state.lastError = {
        message: `setFeedURL failed: ${String(e?.message || e)}`,
        url: this._state.feed.latestYmlUrl,
      }
      this._inited = true
      this._emitState()
      this._initResult = { ok: false, error: this._state.lastError.message, state: this.getState() }
      return this._initResult
    }

    // 不自动下载，由调用方控制（后续会和 UI/Server 内容更新“一键更新”整合）
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false

    // We ship a full NSIS installer, not a web installer.
    try {
      autoUpdater.disableWebInstaller = true
    } catch {
      // ignore
    }

    autoUpdater.on('checking-for-update', () => {
      this._state.status = 'checking'
      this._state.lastError = null
      this._emitState()
    })

    autoUpdater.on('update-available', (info) => {
      this._state.status = 'available'
      this._state.availableVersion = info?.version || null
      this._state.lastError = null

      // Diagnostic: help determine whether the updater can use differential download.
      // (Differential still results in a full installer file on disk; the "incremental"
      // part is only about bytes transferred.)
      try {
        const file = Array.isArray(info?.files) && info.files.length ? info.files[0] : null
        const relUrl = file?.url || info?.path || null
        const fileUrl = resolveUpdateFileUrl(this.baseUrl, relUrl)
        const fileSize = typeof file?.size === 'number' ? file.size : null

        this._diag.updateFileUrl = fileUrl
        this._diag.updateFileSize = fileSize
        this._diag.firstProgressLogged = false
        this._diag.rangeProbeDone = false
        this._diag.downloadedFile = null

        // If init() hasn't run yet, try to populate cache root lazily.
        if (!this._diag.installerCacheRoot) {
          const cacheName = this._diag.updaterCacheDirName || 'evai'
          this._diag.updaterCacheDirName = cacheName
          this._diag.installerCacheRoot = resolveUpdaterCacheRoot(cacheName)
        }

        console.log('[updater]', 'update-available', {
          currentVersion: this._state.currentVersion,
          availableVersion: this._state.availableVersion,
          fileUrl,
          fileSize,
          updaterCacheDirName: this._diag.updaterCacheDirName,
          installerCacheRoot: this._diag.installerCacheRoot,
        })

        if (fileUrl) {
          void probeRangeSupport(fileUrl).then((probe) => {
            this._diag.rangeProbeDone = true
            console.log('[updater]', 'range-probe', probe)
          })
        }
      } catch (e) {
        console.log('[updater]', 'diag_failed', String(e?.message || e))
      }

      this._emitState()
    })

    autoUpdater.on('update-not-available', () => {
      this._state.status = 'idle'
      this._state.availableVersion = null
      this._state.lastError = null
      this._emitState()
    })

    autoUpdater.on('download-progress', (p) => {
      this._state.status = 'downloading'
      this._state.progress = normalizeProgress(p)

      try {
        if (!this._diag.firstProgressLogged) {
          const total = typeof p?.total === 'number' ? p.total : null
          const expected = this._diag.updateFileSize
          const ratio = total && expected ? total / expected : null
          this._diag.firstProgressLogged = true
          console.log('[updater]', 'download-start', {
            updateFileUrl: this._diag.updateFileUrl,
            expectedFileSize: expected,
            downloadTotal: total,
            ratioToFull: ratio ? Number(ratio.toFixed(4)) : null,
          })
        }
      } catch {
        // ignore
      }

      this._emitProgress()
    })

    autoUpdater.on('update-downloaded', (info) => {
      this._state.status = 'downloaded'
      this._state.downloadedVersion = info?.version || this._state.availableVersion || null
      this._state.progress = null
      this._state.lastError = null

      try {
        const downloadedFile = String(info?.downloadedFile || '').trim() || null
        this._diag.downloadedFile = downloadedFile
        if (downloadedFile) {
          const parent = path.dirname(downloadedFile) // .../pending
          const root = path.dirname(parent) // cache root
          this._diag.installerCacheRoot = root
          console.log('[updater]', 'downloaded-file', { downloadedFile, installerCacheRoot: root })
        }
      } catch {
        // ignore
      }

      console.log('[updater]', 'update-downloaded', {
        downloadedVersion: this._state.downloadedVersion,
      })
      this._emitState()
    })

    autoUpdater.on('error', (err) => {
      this._state.status = 'error'
      this._state.lastError = extractUpdaterErrorDetails(err, this._state.feed.latestYmlUrl)
      this._emitState()
    })

    this._inited = true
    this._emitState()
    this._initResult = { ok: true, state: this.getState() }
    return this._initResult
  }

  async check() {
    const initRes = this.init()
    if (!initRes.ok) return initRes
    if (initRes.disabled) return { ok: true, disabled: true, state: this.getState() }

    this._state.lastCheckAt = new Date().toISOString()
    this._state.lastError = null
    this._emitState()

    // 先做一次“可定位”的探测（latest.yml 是否能访问，是否返回 HTML/403）
    const probe = await probeLatestYml(this.baseUrl)
    if (!probe.ok || (probe.statusCode && probe.statusCode >= 400)) {
      this._state.status = 'error'
      this._state.lastError = {
        message: probe.error || `Feed probe failed (HTTP ${probe.statusCode || 'unknown'})`,
        url: probe.url,
        statusCode: probe.statusCode,
        headers: probe.headers,
        head: probe.head,
      }
      this._emitState()
      return { ok: false, error: this._state.lastError.message, details: this._state.lastError, state: this.getState() }
    }

    const autoUpdater = this._autoUpdater
    if (!autoUpdater) {
      this._state.status = 'error'
      this._state.lastError = { message: 'autoUpdater not initialized', url: probe.url }
      this._emitState()
      return { ok: false, error: this._state.lastError.message, state: this.getState() }
    }

    // 等待一次检查结果（available / not-available / error）
    const outcome = await new Promise((resolve) => {
      let done = false
      const finish = (payload) => {
        if (done) return
        done = true
        resolve(payload)
      }

      const onAvail = (info) => finish({ type: 'available', info })
      const onNone = (info) => finish({ type: 'none', info })
      const onErr = (err) => finish({ type: 'error', err })

      autoUpdater.once('update-available', onAvail)
      autoUpdater.once('update-not-available', onNone)
      autoUpdater.once('error', onErr)

      // 兜底超时（避免网络卡死导致永远 pending）
      setTimeout(() => finish({ type: 'timeout' }), 30000)

      try {
        autoUpdater.checkForUpdates()
      } catch (e) {
        finish({ type: 'error', err: e })
      }
    })

    if (outcome.type === 'available') {
      const version = outcome.info?.version || this._state.availableVersion || null
      return { ok: true, updateAvailable: true, version, state: this.getState() }
    }

    if (outcome.type === 'none') {
      return { ok: true, updateAvailable: false, state: this.getState() }
    }

    if (outcome.type === 'timeout') {
      this._state.status = 'error'
      this._state.lastError = {
        message: 'Check timeout (30s)',
        url: probe.url,
        statusCode: probe.statusCode,
        headers: probe.headers,
        head: probe.head,
      }
      this._emitState()
      return { ok: false, error: this._state.lastError.message, details: this._state.lastError, state: this.getState() }
    }

    // error
    const msg = String(outcome.err?.message || outcome.err || 'unknown error')
    this._state.status = 'error'
    this._state.lastError = {
      message: msg,
      url: probe.url,
      statusCode: probe.statusCode,
      headers: probe.headers,
      head: probe.head,
    }
    this._emitState()
    return { ok: false, error: msg, details: this._state.lastError, state: this.getState() }
  }

  async download() {
    const initRes = this.init()
    if (!initRes.ok) return initRes
    if (initRes.disabled) return { ok: true, disabled: true, state: this.getState() }

    const autoUpdater = this._autoUpdater
    if (!autoUpdater) return { ok: false, error: 'autoUpdater not initialized', state: this.getState() }

    // The installer may have completed before the renderer reopens this view.
    // Keep that completed transaction intact instead of re-entering runtime setup.
    if (this._state.status === 'downloaded') {
      return { ok: true, downloaded: true, version: this._state.downloadedVersion, state: this.getState() }
    }

    try {
      await this._downloadRequiredRuntimes()
    } catch (error) {
      const details = extractUpdaterErrorDetails(error, `${String(this.baseUrl).replace(/\/+$/, '')}/runtime-update.json`)
      this._state.status = 'error'
      this._state.lastError = details
      this._emitState()
      return { ok: false, error: details.message, details, state: this.getState() }
    }

    const res = await new Promise((resolve) => {
      let done = false
      const finish = (payload) => {
        if (done) return
        done = true
        resolve(payload)
      }

      autoUpdater.once('update-downloaded', (info) => finish({ ok: true, info }))
      autoUpdater.once('error', (err) => finish({ ok: false, err }))

      try {
        autoUpdater.downloadUpdate()
      } catch (e) {
        finish({ ok: false, err: e })
      }
    })

    if (res.ok) {
      const v = res.info?.version || this._state.downloadedVersion || this._state.availableVersion || null
      return { ok: true, downloaded: true, version: v, state: this.getState() }
    }

    const details = extractUpdaterErrorDetails(res.err, this._state.feed.latestYmlUrl)
    const msg = details.message
    this._state.status = 'error'
    this._state.lastError = details
    this._emitState()
    return { ok: false, error: msg, details, state: this.getState() }
  }

  async repairExternalRuntimes() {
    if (!this._shouldPrepareRuntimes()) {
      return { ok: true, skipped: true, runtimes: { updated: [], skipped: [] }, state: this.getState() }
    }
    try {
      const runtimes = await this._downloadRequiredRuntimes({ prepareCoreDownload: false })
      this._state.status = 'idle'
      this._state.progress = { stage: 'runtime-ready', percent: 100 }
      this._state.lastError = null
      this._emitState()
      return { ok: true, runtimes, state: this.getState() }
    } catch (error) {
      const details = extractUpdaterErrorDetails(error, `${String(this.baseUrl).replace(/\/+$/, '')}/runtime-update.json`)
      this._state.status = 'error'
      this._state.lastError = details
      this._emitState()
      return { ok: false, error: details.message, details, state: this.getState() }
    }
  }

  async _downloadRequiredRuntimes({ prepareCoreDownload = true } = {}) {
    if (!this._shouldPrepareRuntimes()) return { updated: [], skipped: [] }
    const updater = this._runtimeUpdater || createPackagedRuntimeUpdater({ baseUrl: this.baseUrl })
    this._runtimeUpdater = updater
    this._state.status = 'runtime-downloading'
    this._state.progress = { stage: 'runtime-downloading', percent: 0 }
    this._emitState()
    const result = await updater.sync({
      requiredIds: ['codex', 'agent-toolchain', 'cua-node'],
      expectedAppVersion: this._state.availableVersion || this._state.currentVersion || '',
      onProgress: (progress) => {
        const total = Number(progress.total) || 0
        const transferred = Number(progress.transferred) || 0
        this._state.status = progress.stage || 'runtime-downloading'
        this._state.progress = {
          ...progress,
          percent: total > 0 ? (transferred / total) * 100 : undefined,
        }
        this._emitProgress()
      },
    })
    if (prepareCoreDownload) {
      this._state.status = 'downloading'
      this._state.progress = { stage: 'core-downloading', percent: 0 }
      this._emitState()
    }
    return result
  }

  quitAndInstall() {
    if (this._installPromise) return this._installPromise

    const installPromise = this._quitAndInstall()
    const trackedPromise = installPromise.finally(() => {
      if (this._installPromise === trackedPromise) this._installPromise = null
    })
    this._installPromise = trackedPromise
    return trackedPromise
  }

  async _quitAndInstall() {
    const initRes = this.init()
    if (!initRes.ok) return initRes
    if (initRes.disabled) return { ok: true, disabled: true, state: this.getState() }

    const autoUpdater = this._autoUpdater
    if (!autoUpdater) return { ok: false, error: 'autoUpdater not initialized', state: this.getState() }
    if (this._state.status !== 'downloaded') {
      return { ok: false, error: 'No downloaded update is available', state: this.getState() }
    }
    const installerPath = autoUpdater.installerPath
    if (!installerPath || !fs.existsSync(installerPath)) {
      const error = 'No downloaded update installer is available'
      this._state.status = 'error'
      this._state.lastError = { message: error, url: this._state.feed.latestYmlUrl }
      this._emitState()
      return { ok: false, error, state: this.getState() }
    }

    try {
      const result = await runPreparedInstall({
        prepare: this._prepareToInstall,
        abort: this._abortInstall,
        install: async () => {
          const version = this._state.downloadedVersion || this._state.availableVersion || this._state.currentVersion || ''
          if (await this._launcherHandoff({ installerPath, version, app: tryGetElectronApp() })) {
            this._quitApp()
            return true
          }

          // Legacy releases do not have the migration Launcher. Preserve their
          // existing silent NSIS behavior until they first install this release.
          if (autoUpdater.quitAndInstallCalled) return true
          autoUpdater.quitAndInstall(true, true)
          return autoUpdater.quitAndInstallCalled === true
        },
      })
      if (!result.ok) {
        this._state.status = 'downloaded'
        this._state.lastError = { message: result.error, url: this._state.feed.latestYmlUrl }
        this._emitState()
        return { ...result, state: this.getState() }
      }
      this._state.lastError = null
      this._emitState()
      return result
    } catch (e) {
      const details = extractUpdaterErrorDetails(e, this._state.feed.latestYmlUrl)
      const msg = details.message
      this._state.status = 'error'
      this._state.lastError = details
      this._emitState()
      return { ok: false, error: msg, details, state: this.getState() }
    }
  }
}

let singleton

function getAppUpdateService(opts) {
  if (!singleton) singleton = new AppUpdateService(opts)
  return singleton
}

module.exports = {
  APP_UPDATE_BASE_URL,
  AppUpdateService,
  getAppUpdateService,
  runPreparedInstall,
  startLauncherHandoff,
  createPackagedRuntimeUpdater,
  requiresExternalRuntimes,
  supportsManagedRuntimeUpdates,
}
