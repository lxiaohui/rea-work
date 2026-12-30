// electron/main.js
// npx electron electron/main.js

const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
// to import a ts module, we need to import like below
const logPath = path.join(os.homedir(), 'evai-log.txt')
const rotatedLogPath = `${logPath}.1`
const maxLogSize = 5 * 1024 * 1024
try {
  if (fs.existsSync(logPath) && fs.statSync(logPath).size >= maxLogSize) {
    if (fs.existsSync(rotatedLogPath)) fs.unlinkSync(rotatedLogPath)
    fs.renameSync(logPath, rotatedLogPath)
  }
} catch (error) {
  process.stderr.write(`Failed to rotate Evai log: ${String(error?.message || error)}\n`)
}

const logStream = fs.createWriteStream(logPath, { flags: 'a' })

function flushLog() {
  if (logStream.destroyed || logStream.writableEnded) return Promise.resolve()
  return new Promise((resolve) => logStream.write('', resolve))
}

// Redirect all stdout and stderr to the log file
process.stdout.write = process.stderr.write = logStream.write.bind(logStream)

// Optional: Add timestamps to log output
const origLog = console.log
console.log = (...args) => {
  const time = new Date().toISOString()
  origLog(`[${time}]`, ...args)
}

console.error = (...args) => {
  const time = new Date().toISOString()
  origLog(`[${time}][ERROR]`, ...args)
}

// Initial log entry
console.log('🟢 Evai Electron app starting...')

const { app, BrowserWindow, ipcMain, dialog, session, desktopCapturer, clipboard, protocol } = require('electron')
require('./appBranding').configureAppBranding(app)
const { registerCanvasAssetScheme, createCanvasAssetProtocolHandler } = require('./services/canvasAssetProtocol')
const { getCanvasRepositoryWorker } = require('./services/canvasRepositoryWorkerClient')
registerCanvasAssetScheme(protocol)
// Keep the requested app-wide animations enabled without changing Windows.
// Chromium 134 treats force-prefers-reduced-motion as a boolean switch:
// even a value of "0" enables reduction. Set the Blink preference instead,
// so both CSS media queries and matchMedia-based React hooks see no preference.
app.commandLine.appendSwitch('blink-settings', 'prefersReducedMotion=false')
const { setMainWindow } = require('./main-window')
const { showFromTray, destroyTray } = require('./trayManager')
const { spawn, execFile } = require('child_process')
const { resolveBundledRuntime } = require('./services/bundledRuntime')
const { waitForFile } = require('./services/startupReadiness')
const { initMachineId } = require('./services/deviceId')
const { terminateProcessTree } = require('./services/processTree')
const { createAppShutdownCoordinator } = require('./services/appShutdownCoordinator')
const { migratePackagedRuntimes } = require('./services/managedRuntimeMigration')
const { getCodexTrafficDiagnostics } = require('./services/codexAgent/trafficDiagnostics')
const { attachRendererHealth } = require('./services/rendererHealth')
const { findAvailablePort } = require('./services/availablePort')
const { EVAI_CLIENT_URLS, evaiClientHeaders } = require('../common/evaiClientHeader')

let mainWindow
let pyProc = null
let pyPort = null
let localServerToken = ''
let localServerRequestHookInstalled = false
let childWindows = [] // Track all child windows
const shutdownCoordinator = createAppShutdownCoordinator()
let quitAfterCleanup = false
let normalQuitPromise = null
const isDev = process.env.NODE_ENV === 'development'
// DevTools stays available in development (and can be explicitly enabled in
// packaged builds), but opening it on every launch creates a second renderer
// window and adds a noticeable amount of CPU/memory overhead.
const enableDevTools = isDev || process.env.EVAI_ENABLE_DEVTOOLS === '1'
const openDevToolsOnStart = process.env.EVAI_OPEN_DEVTOOLS === '1'
const DEV_PYTHON_PORT = Number(process.env.EVAI_DEV_API_PORT || 57988)
const PROCESS_PROXY_ENV_KEYS = [
  'grpc_proxy',
  'GRPC_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
]

function removeProcessProxyEnvironment(env) {
  for (const key of PROCESS_PROXY_ENV_KEYS) delete env[key]
  env.NO_PROXY = '*'
  env.no_proxy = '*'
}

function localServerRequestMatches(rawUrl) {
  if (!localServerToken || !pyPort) return false
  try {
    const url = new URL(rawUrl)
    return ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === String(pyPort)
  } catch {
    return false
  }
}

function installLocalServerRequestHook() {
  if (localServerRequestHookInstalled) return
  localServerRequestHookInstalled = true
  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      // Socket.IO is configured to use WebSocket transport in the renderer.
      // Electron reports those handshakes with ws:// URLs, so include both
      // HTTP and WebSocket schemes when attaching the launch token.
      urls: [
        ...EVAI_CLIENT_URLS,
        'http://127.0.0.1:*/*',
        'http://localhost:*/*',
        'ws://127.0.0.1:*/*',
        'ws://localhost:*/*',
        'wss://127.0.0.1:*/*',
        'wss://localhost:*/*',
      ],
    },
    (details, callback) => {
      const requestHeaders = evaiClientHeaders(details.url, details.requestHeaders)
      if (localServerRequestMatches(details.url)) requestHeaders['X-Evai-Local-Token'] = localServerToken
      callback({ requestHeaders })
    },
  )
}

async function stopPythonApi() {
  const processToStop = pyProc
  if (!processToStop) return
  const startedAt = Date.now()
  const pid = processToStop.pid
  console.log('[shutdown] python-api stop-start', { pid })
  try {
    await terminateProcessTree(processToStop)
    if (pyProc === processToStop) pyProc = null
    console.log('[shutdown] python-api stop-complete', { pid, elapsedMs: Date.now() - startedAt })
  } catch (error) {
    console.error('[shutdown] python-api stop-failed', {
      pid,
      elapsedMs: Date.now() - startedAt,
      exitCode: processToStop.exitCode,
      signalCode: processToStop.signalCode,
      error: String(error?.message || error),
    })
    throw error
  }
}

async function finalizeAppQuit() {
  try {
    await session.defaultSession.clearCache()
    console.log('Cache cleared on app exit')
  } catch (error) {
    console.error('Failed to clear cache:', error)
  }
  destroyTray()
}

const createWindow = async (pyPort) => {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 1000,
    icon: path.join(__dirname, '../assets/icons/logo.png'), // ✅ Use .png for dev
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    autoHideMenuBar: true, // Hide menu bar (can be toggled with Alt key)
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      devTools: enableDevTools,
      // for showing local image and video files
      webSecurity: false,
      allowRunningInsecureContent: true,
    },
  })

  setMainWindow(mainWindow)
  require('./services/canvasWindowClose').attachCanvasWindowClose(mainWindow, require('electron').ipcMain)
  attachRendererHealth({
    app, window: mainWindow, dialog,
    userDataDir: process.env.USER_DATA_DIR || app.getPath('userData'),
    canRecover: () => !normalQuitPromise && !quitAfterCleanup && !shutdownCoordinator.isPrepared(),
  })

  // Handle window closed event
  mainWindow.on('closed', () => {
    // Close all child windows
    childWindows.forEach((window) => {
      if (!window.isDestroyed()) {
        window.close()
      }
    })
    childWindows = []
    setMainWindow(null)
    mainWindow = null
  })

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    console.error('Renderer failed to load:', {
      errorCode,
      errorDescription,
      validatedURL,
      isMainFrame,
    })
  })

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('Renderer process gone:', details)
    getCodexTrafficDiagnostics(process.env.USER_DATA_DIR || app.getPath('userData'))
      .recordLifecycle('render-process-gone', {
        ...details,
        webContentsId: mainWindow?.webContents?.id,
        memory: { mainProcess: process.memoryUsage() },
      })
  })

  mainWindow.webContents.on('unresponsive', () => {
    getCodexTrafficDiagnostics(process.env.USER_DATA_DIR || app.getPath('userData'))
      .recordLifecycle('unresponsive', { webContentsId: mainWindow?.webContents?.id })
  })

  mainWindow.webContents.on('responsive', () => {
    getCodexTrafficDiagnostics(process.env.USER_DATA_DIR || app.getPath('userData'))
      .recordLifecycle('responsive', { webContentsId: mainWindow?.webContents?.id })
  })

  // Handle all navigation requests (intercept all link clicks)
  // 主要用于处理视频链接导致的页面跳转
  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    console.log('Navigation requested:', navigationUrl)
    // 允许应用内导航/刷新：比如更新完成后 renderer 会调用 window.location.reload()
    // 这里如果一刀切拦截，会导致“刷新=新开一个窗口”的问题。
    try {
      const next = new URL(navigationUrl)

      // 只拦截 http(s) 的外部跳转；其他协议（file/blob/about 等）默认放行，避免误伤
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        return
      }

      const allowedOrigins = new Set()

      // 当前页面同源放行
      const currentUrl = mainWindow?.webContents?.getURL?.()
      if (currentUrl) {
        try {
          allowedOrigins.add(new URL(currentUrl).origin)
        } catch {
          // ignore
        }
      }

      // 开发环境固定 dev server
      allowedOrigins.add('http://localhost:5174')
      // 生产环境：本机 python server（当前窗口就是从这里加载）
      if (pyPort) {
        allowedOrigins.add(`http://127.0.0.1:${pyPort}`)
        allowedOrigins.add(`http://localhost:${pyPort}`)
      }

      if (allowedOrigins.has(next.origin)) {
        return
      }
    } catch {
      // URL 解析失败时放行，避免误拦导致黑屏/新窗口
      return
    }

    event.preventDefault()

    // Create new window for external links
    const newWindow = new BrowserWindow({
      width: 800,
      height: 600,
      title: 'Evai Preview',
      icon: path.join(__dirname, '../assets/icons/logo.png'),
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        devTools: enableDevTools,
        webSecurity: false,
        allowRunningInsecureContent: true,
      },
    })
    newWindow.loadURL(navigationUrl)

    // Add to child windows array
    childWindows.push(newWindow)

    // Handle new window closed event
    newWindow.on('closed', () => {
      // Remove from child windows array
      const index = childWindows.indexOf(newWindow)
      if (index > -1) {
        childWindows.splice(index, 1)
      }
    })
  })

  if (!enableDevTools) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      const key = String(input.key || '').toUpperCase()
      const isOpenDevToolsShortcut =
        key === 'F12' || ((input.control || input.meta) && input.shift && key === 'I')
      if (isOpenDevToolsShortcut) {
        event.preventDefault()
      }
    })
  }

  // In development, use Vite dev server
  if (isDev) {
    const devServerUrl = 'http://localhost:5174'
    const devServerReady = await waitForDevServer(devServerUrl)
    if (!devServerReady) {
      console.error('Vite dev server was not ready before renderer load:', devServerUrl)
    }
    await mainWindow.loadURL(devServerUrl, {
      extraHeaders: 'pragma: no-cache\n',
    })
    if (openDevToolsOnStart) {
      mainWindow.webContents.openDevTools({ mode: 'detach' })
    }
  } else {
    // In production, load built files
    mainWindow.loadURL(`http://127.0.0.1:${pyPort}`, {
      extraHeaders: 'pragma: no-cache\n',
    })
  }
}

async function waitForServerHealth(port, timeoutMs = 30000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const ok = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: localServerToken ? { 'X-Evai-Local-Token': localServerToken } : undefined,
    })
      .then((res) => res.ok)
      .catch(() => false)
    if (ok) return true
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

async function waitForDevServer(url, timeoutMs = 30000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const ready = await fetch(url)
      .then((res) => res.ok)
      .catch(() => false)
    if (ready) return true
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return false
}

async function recoverPythonStartup(initialPort) {
  let port = initialPort
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const ready = await waitForServerHealth(port, 30_000)
    if (ready) return { ok: true, port }

    console.error('Python server failed health check:', { port, attempt })
    if (attempt === 2) break

    await stopPythonApi()
    port = await startPythonApi()
  }

  return { ok: false, port }
}

async function showPythonStartupFailure() {
  const result = await dialog.showMessageBox({
    type: 'error',
    title: 'Evai 启动失败',
    message: '本地服务未能启动，应用无法加载。',
    detail: '请点击“重试”再次启动，或退出后重新打开软件。',
    buttons: ['重试', '退出'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  return result.response === 0
}

const startPythonApi = async ({ port, restoreAfterUpdate = false } = {}) => {
  const recoveryCancelled = () => restoreAfterUpdate && (normalQuitPromise || quitAfterCleanup)
  if (recoveryCancelled()) return null
  // The dev launcher selects a port shared with Vite's proxy. Do not move it
  // independently here or frontend requests will target a different server.
  pyPort = port ?? (isDev ? DEV_PYTHON_PORT : await findAvailablePort(DEV_PYTHON_PORT))
  console.log('available pyPort:', pyPort)

  // 在某些开发情况，我们希望 python server 独立运行，那么就不通过 electron 启动
  if (process.env.NODE_ENV === 'development') {
    try {
      const response = await fetch(`http://127.0.0.1:${pyPort}/api/health`)
      if (response.ok) {
        console.log('Python service already running on port:', pyPort)
        return pyPort
      }
    } catch (error) {
      console.log('Starting Python service on port:', pyPort)
    }
  } else {
    console.log('Starting Python service on port:', pyPort)
  }

  // 确定UI dist目录
  const env = {
    ...process.env,
  }
  if (app.isPackaged) {
    // Rotate the credential on every bundled-service launch. It never enters
    // renderer JavaScript; Electron adds it at the request boundary.
    localServerToken = crypto.randomBytes(32).toString('hex')
    process.env.EVAI_LOCAL_API_TOKEN = localServerToken
    env.EVAI_LOCAL_API_TOKEN = localServerToken
    env.EVAI_ALLOWED_ORIGINS = [
      `http://127.0.0.1:${pyPort}`,
      `http://localhost:${pyPort}`,
    ].join(',')
    process.env.EVAI_ALLOWED_ORIGINS = env.EVAI_ALLOWED_ORIGINS
  }
  env.PYTHONIOENCODING = 'utf-8'
  env.DEFAULT_PORT = pyPort // 添加端口到环境变量
  if (app.isPackaged) {
    const bundledRuntime = resolveBundledRuntime({
      resourcesPath: process.resourcesPath,
      platform: process.platform,
    })
    env.UI_DIST_DIR = bundledRuntime.uiDir
    // User data directory policy (packaged):
    // Use Electron standard userData directory to avoid conflicts with full-app updates/uninstall.
    env.USER_DATA_DIR = app.getPath('userData')
    console.log('USER_DATA_DIR:', env.USER_DATA_DIR)
    env.IS_PACKAGED = '1'

    // Historical runtime UI/server state is intentionally ignored. Full app releases
    // always run the resources bundled with the installed Electron version.
    process.env.USER_DATA_DIR = env.USER_DATA_DIR
    process.env.UI_DIST_DIR = env.UI_DIST_DIR
    env.CONTENT_UI_VERSION = app.getVersion()
    env.CONTENT_SERVER_VERSION = app.getVersion()
    env.CONTENT_SERVER_DIR = bundledRuntime.serverDir
    env.CONTENT_SERVER_EXE = bundledRuntime.serverExe
  }

  // Set BASE_API_URL based on environment
  env.BASE_API_URL =
    process.env.NODE_ENV === 'development' ? 'http://localhost:3000' : 'https://evai.app'
  console.log('BASE_API_URL:', env.BASE_API_URL)

  // Ordinary application traffic is direct. ComfyUI's dedicated domain
  // routing proxy is configured separately when its environment starts.
  removeProcessProxyEnvironment(env)

  // Determine the Python executable path (considering packaged app)
  const isWindows = process.platform === 'win32'
  const pythonExecutable = app.isPackaged
    ? env.CONTENT_SERVER_EXE && fs.existsSync(env.CONTENT_SERVER_EXE)
      ? env.CONTENT_SERVER_EXE
      : path.join(process.resourcesPath, 'server', 'dist', 'main', isWindows ? 'main.exe' : 'main')
    : 'python'
  console.log('Resolved Python executable:', pythonExecutable)

  console.log('Exists?', fs.existsSync(pythonExecutable))

  // fs.chmodSync(pythonExecutable, "755");

  console.log('Python executable path:', pythonExecutable)
  console.log('Python executable exists?', fs.existsSync(pythonExecutable))
  console.log('env:', env)

  if (app.isPackaged && !fs.existsSync(pythonExecutable)) {
    // An aborted update has no installer left to finish these files. Fail
    // promptly instead of leaving the old window waiting for five minutes.
    if (restoreAfterUpdate) throw new Error('更新未启动，且本地服务文件缺失，请退出后重新安装软件。')
    console.warn('Packaged Python executable is not ready; waiting for installer to finish:', pythonExecutable)
    const executableReady = await waitForFile(pythonExecutable, {
      timeoutMs: 300_000,
      intervalMs: 500,
    })
    if (!executableReady) {
      console.error('Packaged Python executable did not become available:', pythonExecutable)
      return pyPort
    }
    console.log('Packaged Python executable became available:', pythonExecutable)
  }

  const scriptPath = path.join(__dirname, '../server/main.py')

  // Startup checks may yield. Normal quit can finish cleanup while pyProc is
  // still empty, so a cancelled recovery must never spawn behind that cleanup.
  if (recoveryCancelled()) return null

  // Start the FastAPI process
  pyProc = spawn(
    pythonExecutable,
    app.isPackaged ? [`--port`, pyPort] : [scriptPath, `--port`, pyPort],
    { env: env }
  )

  installLocalServerRequestHook()

  // Log output to logStream (shared with console.log)
  pyProc.stdout.on('data', (data) => {
    const log = `[${new Date().toISOString()}][PYTHON stdout] ${data}`
    logStream.write(log)
    process.stdout.write(log) // optional: echo to terminal if running from CLI
  })

  pyProc.stderr.on('data', (data) => {
    const log = `[${new Date().toISOString()}][PYTHON stderr] ${data}`
    logStream.write(log)
    process.stderr.write(log) // optional: echo to terminal if running from CLI
  })

  // Optional: log if spawn fails
  pyProc.on('error', (err) => {
    const log = `[${new Date().toISOString()}][PYTHON spawn error] ${err.toString()}\n`
    logStream.write(log)
    process.stderr.write(log)
  })

  // Optional: log process exit
  pyProc.on('exit', (code, signal) => {
    const log = `[${new Date().toISOString()}][PYTHON exited] code=${code}, signal=${signal}\n`
    logStream.write(log)
  })

  return pyPort
}

// Add these handlers before app.whenReady()
ipcMain.handle('pick-image', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'] }],
  })

  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths
  }
  return null
})

ipcMain.handle('read-image-attachment', (_event, filePath) => {
  const { readImageAttachment } = require('./services/imageAttachmentReader')
  return readImageAttachment(filePath)
})

ipcMain.handle('save-pasted-image', async (_event, payload = {}) => {
  const { savePastedImage } = require('./services/pastedImageStore')
  return savePastedImage(payload, { tempDir: app.getPath('temp') })
})

ipcMain.handle('pick-video', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'Videos', extensions: ['mp4', 'webm', 'mov', 'avi'] }],
  })

  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0]
  }
  return null
})

ipcMain.handle('pick-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
  })

  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0]
  }
  return null
})

// 将本地路径统一转成前端可消费的文件/文件夹条目。
function fileSystemEntryForPath(filePath) {
  const normalizedPath = String(filePath || '').trim()
  if (!normalizedPath || !path.isAbsolute(normalizedPath) || !fs.existsSync(normalizedPath)) return null
  const resolvedPath = (() => {
    try {
      return fs.realpathSync.native(normalizedPath)
    } catch {
      return path.normalize(normalizedPath)
    }
  })()
  let type = 'file'
  try {
    type = fs.statSync(resolvedPath).isDirectory() ? 'folder' : 'file'
  } catch {
    type = 'file'
  }
  return {
    path: resolvedPath,
    name: path.basename(resolvedPath),
    type,
  }
}

// 去重时 Windows 路径大小写不敏感，避免同一文件夹重复出现。
function fileSystemEntryIdentity(entry) {
  const normalizedPath = path.normalize(String(entry?.path || ''))
  return process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath
}

// 先读取 Electron 暴露的剪贴板路径格式。
function clipboardPathsFromBuffer(format) {
  let buffer
  try {
    buffer = clipboard.readBuffer(format)
  } catch {
    return []
  }
  if (!buffer || buffer.length === 0) return []
  const text = buffer
    .toString(format === 'FileNameW' ? 'utf16le' : 'utf8')
    .replace(/\0+$/g, '')
  return text
    .split(/\0+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

// 过滤无效路径并按真实路径去重。
function fileSystemEntriesForPaths(filePaths) {
  const seen = new Set()
  const entries = []

  for (const filePath of filePaths) {
    const entry = fileSystemEntryForPath(filePath)
    const identity = fileSystemEntryIdentity(entry)
    if (!entry || seen.has(identity)) continue
    seen.add(identity)
    entries.push(entry)
  }

  return entries
}

// Chromium 有时读不到桌面复制的文件列表，Windows 下用 STA 剪贴板兜底。
function readWindowsClipboardFileDropList() {
  if (process.platform !== 'win32') return Promise.resolve([])
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$paths = @()',
    'if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {',
    '  foreach ($item in [System.Windows.Forms.Clipboard]::GetFileDropList()) {',
    '    $paths += [string]$item',
    '  }',
    '}',
    '$paths | ConvertTo-Json -Compress',
  ].join('; ')

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', script],
      { windowsHide: true, timeout: 2000, maxBuffer: 1024 * 1024 },
      (_error, stdout) => {
        const output = String(stdout || '').trim()
        if (!output) {
          resolve([])
          return
        }
        try {
          const parsed = JSON.parse(output)
          if (Array.isArray(parsed)) {
            resolve(parsed.filter(Boolean).map(String))
            return
          }
          if (typeof parsed === 'string' && parsed) {
            resolve([parsed])
            return
          }
        } catch {
          // 兼容旧 PowerShell 输出异常时的按行解析。
        }
        resolve(output.split(/\r?\n/).map((item) => item.trim()).filter(Boolean))
      }
    )
  })
}

// 合并 Electron 原生格式和 Windows FileDrop，后者才包含资源管理器多选的完整列表。
async function readClipboardFileSystemEntries() {
  const directPaths = ['FileNameW', 'FileName'].flatMap((name) => clipboardPathsFromBuffer(name))
  const fileDropPaths = await readWindowsClipboardFileDropList()
  return fileSystemEntriesForPaths([...directPaths, ...fileDropPaths])
}

ipcMain.handle('read-clipboard-file-system-entries', async () => readClipboardFileSystemEntries())

ipcMain.handle('pick-file-system-entries', async (_event, options = {}) => {
  const kind = ['files', 'folders', 'all'].includes(options?.kind) ? options.kind : 'files'
  const properties =
    kind === 'folders'
      ? ['openDirectory', 'multiSelections']
      : kind === 'all'
        ? ['openFile', 'openDirectory', 'multiSelections']
        : ['openFile', 'multiSelections']
  const result = await dialog.showOpenDialog({
    properties,
    filters: kind === 'files' ? [{ name: 'All Files', extensions: ['*'] }] : undefined,
  })

  if (result.canceled || result.filePaths.length === 0) return []
  return result.filePaths.map(fileSystemEntryForPath).filter(Boolean)
})

ipcMain.handle('pick-comfyui-model-files', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
  })

  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths
  }
  return null
})

ipcMain.handle('get-local-api-base-url', () =>
  pyPort ? `http://127.0.0.1:${pyPort}` : null
)

// Add IPC handlers for manual update check
ipcMain.handle('check-for-updates', () => {
  // 旧的 autoUpdater.checkForUpdatesAndNotify() 会依赖 resources/app-update.yml，
  // 现在本项目使用 generic provider（COS + latest.yml）。
  // 这里保留旧 IPC 名称用于兼容，但实际走新的 appUpdateService。
  try {
    const { getAppUpdateService } = require('./services/appUpdateService')
    const svc = getAppUpdateService()
    return svc
      .check()
      .then((res) => {
        if (res?.disabled) return { message: 'App update disabled' }
        if (!res?.ok) return { message: res?.error || 'App update check failed' }
        return res.updateAvailable
          ? { message: `Update available: ${res.version || ''}`.trim() }
          : { message: 'No update available' }
      })
      .catch((e) => ({ message: String(e?.message || e) }))
  } catch (e) {
    return { message: String(e?.message || e) }
  }
})

// restart and install the new version
ipcMain.handle('restart-and-install', async () => {
  try {
    const { getAppUpdateService } = require('./services/appUpdateService')
    const svc = getAppUpdateService()
    return await svc.quitAndInstall()
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

const ipcHandlers = require('./ipcHandlers')
const { registerPinCommands } = require('./pin')
const { getAppUpdateService, requiresExternalRuntimes } = require('./services/appUpdateService')

shutdownCoordinator.register('python-api', stopPythonApi)
shutdownCoordinator.register('codex-agent', async () => {
  const { stopCodexAgentService } = require('./services/codexAgent/ipc')
  await stopCodexAgentService()
})
shutdownCoordinator.register('comfyui', async () => {
  const { stopComfyUIProcess } = require('./comfyui/comfyUIManager')
  const result = await stopComfyUIProcess()
  if (result?.success === false) throw new Error(result.message || 'Failed to stop ComfyUI')
})
shutdownCoordinator.register('comfyui-installer', () => ipcHandlers.stopInstallationWorker())
shutdownCoordinator.register('computer-use', () => ipcHandlers.stopComputerUseService())
shutdownCoordinator.register('canvas-storage', () => ipcHandlers.stopCanvasRepositoryWorker())

getAppUpdateService().setInstallLifecycle(require('./services/appUpdateLifecycle').createAppUpdateLifecycle({
  shutdownCoordinator,
  beforePrepare: () => require('./services/canvasWindowClose').requestCanvasDrain(mainWindow),
  afterAbort: () => require('./services/canvasWindowClose').releaseCanvasDrain(mainWindow),
  capture: () => pyProc && pyProc.exitCode == null && pyProc.signalCode == null ? { port: pyPort } : null,
  canRestore: () => !normalQuitPromise && !quitAfterCleanup,
  restore: async ({ port }) => {
    // A retained process means cleanup was not confirmed. Do not create a
    // second backend in that case, or start one that was not running before.
    if (pyProc) return
    // The existing renderer and integrations retain this address. Choosing a
    // different available port here would leave the old window disconnected.
    const restoredPort = await startPythonApi({ port, restoreAfterUpdate: true })
    if (restoredPort == null || normalQuitPromise || quitAfterCleanup) return
    const healthy = await waitForServerHealth(restoredPort, 30_000)
    if (normalQuitPromise || quitAfterCleanup) return
    if (!healthy) {
      throw new Error('更新未启动，且本地服务恢复失败，请退出后重新打开软件。')
    }
    process.env.EVAI_API_BASEURL = `http://127.0.0.1:${restoredPort}`
  },
  flushLog,
}))

for (const [channel, handler] of Object.entries(ipcHandlers)) {
  ipcMain.handle(channel, handler)
}

registerPinCommands()

// Make this app a single instance app
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  // Another instance is already running, quit this one
  app.quit()
} else {
  // This is the first instance, set up second-instance handler
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    // Someone tried to run a second instance, focus our window instead
    if (mainWindow) {
      showFromTray(mainWindow)
    }
  })

  app.whenReady().then(async () => {
    installLocalServerRequestHook()
    protocol.handle('evai-asset', createCanvasAssetProtocolHandler(() => getCanvasRepositoryWorker(process.env.USER_DATA_DIR || app.getPath('userData'))))
    try {
      const userDataDir = process.env.USER_DATA_DIR || app.getPath('userData')
      await initMachineId(userDataDir)
    } catch (e) {
      console.error('Failed to init machine id:', e)
    }
    if (app.isPackaged && process.platform === 'win32') {
      void migratePackagedRuntimes({
        localAppData: process.env.LOCALAPPDATA,
        resourcesPath: process.resourcesPath,
      }).then((result) => {
        if (!result.ok) console.warn('Managed runtime migration will retry on the next start:', result.results)
      }).catch((error) => {
        console.warn('Managed runtime migration failed and will retry on the next start:', error)
      })
      if (requiresExternalRuntimes()) {
        void getAppUpdateService().repairExternalRuntimes().then((result) => {
          if (!result.ok) console.warn('Managed runtime repair will retry on the next start:', result.error)
        }).catch((error) => {
          console.warn('Managed runtime repair failed and will retry on the next start:', error)
        })
      }
    }
    try {
      session.defaultSession.setDisplayMediaRequestHandler(
        async (_request, callback) => {
          try {
            const sources = await desktopCapturer.getSources({
              types: ['screen', 'window'],
            })
            const screenSource =
              sources.find((source) => source.id.startsWith('screen:')) || sources[0]
            if (!screenSource) {
              callback({ error: 'No screen source available' })
              return
            }
            callback({ video: screenSource, audio: null })
          } catch (error) {
            console.error('Failed to get display media sources:', error)
            callback({ error: 'Failed to get display media sources' })
          }
        }
      )
    } catch (error) {
      console.error('Failed to register display media handler:', error)
    }
    // Do not inherit a VPN/system proxy for ordinary renderer requests.
    // ComfyUI uses its own per-process domain routing proxy instead.
    try {
      await session.defaultSession.setProxy({ mode: 'direct' })
      console.log('Direct network policy applied for Electron sessions')
    } catch (error) {
      console.error('Failed to apply direct network policy for Electron sessions:', error)
    }

    // Check for updates in production every time app starts
    // 注意：本项目使用 generic provider（COS + latest.yml）进行本体更新，
    // 不在启动时自动触发本体更新检查，避免旧的 app-update.yml 依赖导致报错。

    // Start Python API in both development and production
    let pyPort = await startPythonApi()

    // Wait for the server to be ready (health endpoint). Never create a window
    // against a dead local server: that only produces a misleading white screen.
    let startup = await recoverPythonStartup(pyPort)
    pyPort = startup.port
    let ready = startup.ok

    if (!ready) {
      console.error('Python server failed to start after retries (health check timeout).')
      const retry = await showPythonStartupFailure()
      if (retry) {
        await stopPythonApi()
        startup = await recoverPythonStartup(await startPythonApi())
        pyPort = startup.port
        ready = startup.ok
      }
    }

    if (!ready) {
      console.error('Giving up before creating the main window because the Python server is unavailable.')
      await stopPythonApi()
      app.quit()
      return
    }

    // Expose the local API base URL to Codex Agent and bundled MCP servers.
    process.env.EVAI_API_BASEURL = `http://127.0.0.1:${pyPort}`

    // Begin the upgrade in the storage worker. Creating the window does not wait
    // for media copies; canvas hydration waits on the worker's import barrier.
    const canvasStorage = getCanvasRepositoryWorker(process.env.USER_DATA_DIR || app.getPath('userData'))
    void canvasStorage.listProjects().then(async () => {
      const migration = await canvasStorage.legacyMigrationStatus()
      if (migration.status === 'partial' || migration.status === 'failed') console.warn('[LegacyCanvasMigration] Old data retained; legacy import failures ignored:', migration)
    }).catch(error => console.warn('[LegacyCanvasMigration] Canvas initialization failed:', error))

    await createWindow(pyPort)
  })
}

app.on('will-quit', (event) => {
  if (quitAfterCleanup) return

  event.preventDefault()
  if (normalQuitPromise) return

  const preparation = shutdownCoordinator.isPrepared()
    ? Promise.resolve()
    : shutdownCoordinator.prepare('app-quit')

  normalQuitPromise = preparation
    .then((result) => {
      if (result && !result.ok) console.error('[shutdown] normal quit cleanup errors', result.errors)
    })
    .catch((error) => {
      console.error('[shutdown] normal quit cleanup failed', error)
    })
    .finally(async () => {
      await finalizeAppQuit()
      await flushLog()
      quitAfterCleanup = true
      app.quit()
    })
})

app.on('window-all-closed', () => {
  app.quit()
})

// ipcMain.handle("reveal-in-explorer", async (event, filePath) => {
//   try {
//     // Convert relative path to absolute path
//     const fullPath = path.join(app.getPath("userData"), "workspace", filePath);

//     // Use shell.openPath which is the recommended way in Electron
//     await shell.showItemInFolder(fullPath);
//     return { success: true };
//   } catch (error) {
//     console.error("Error revealing file:", error);
//     return { error: error.message };
//   }
// });
