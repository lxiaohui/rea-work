// comfyUIManager.js - ComfyUI进程管理器
const path = require('path')
const fs = require('fs')
const { spawn } = require('child_process')
const { EventEmitter } = require('events')
const net = require('net')
const tls = require('tls')
const { terminateProcessTree } = require('../services/processTree')
const {
  getComfyUITunnelRuntimeConfigSync,
  resolveComfyUITunnelRuntimeConfig,
} = require('./comfyUITunnelConfig')
const {
  isLocalComfyUIUrl,
  isValidHttpUrl,
  extractPortFromApiUrl,
  normalizeComfyUIApiUrl,
  buildComfyUIProcessStatusResponse,
} = require('./comfyUIControlPrimitives')
const {
  buildComfyUIHealthUrls,
  checkComfyUIHealthOnce,
} = require('./comfyUIHealthPrimitives')
const { buildComfyUIRuntimeSnapshot } = require('./comfyUIRuntimeSnapshot')
const { createComfyUIRuntimeResolver } = require('./comfyUIRuntimeResolver')
const { createComfyUIRuntimeSnapshotResolver } = require('./comfyUIRuntimeSnapshotResolver')
const { createComfyUIManagedRecoveryPrimitives } = require('./comfyUIManagedRecoveryPrimitives')
const { createComfyUISupervisorPrimitives } = require('./comfyUISupervisorPrimitives')
const { createComfyUISupervisor } = require('./comfyUISupervisor')
const {
  buildComfyUIProxyEnv,
  buildGitProxyOverrideLines,
  clearComfyUIProxyEnvironment,
  isComfyUIStartupNetworkBootstrapEnabled,
} = require('./comfyUIStartupNetworkPrimitives')
const {
  startComfyUIDomainRoutingProxy,
  stopComfyUIDomainRoutingProxy,
} = require('./comfyUIDomainRoutingProxy')
const {
  mergeBatEnvironment,
  parseBatEnvironment,
} = require('./comfyUIBatEnvironment')

// Check if running in worker process
const isWorkerProcess =
  process.send !== undefined || process.env.IS_WORKER_PROCESS === 'true'

// Import electron modules only if not in worker process
let app
if (!isWorkerProcess) {
  const electron = require('electron')
  app = electron.app
}

// Global ComfyUI process management
let comfyUIProcess = null
let comfyUIProcessPid = null
let comfyUIManagedLeaseCache = null
let comfyUIManagedSession = null
let comfyUITunnelProcess = null
let comfyUITunnelProcessPid = null
let comfyUITunnelProxyUrl = ''
let comfyUIDomainRoutingProxy = null
let comfyUIDomainRoutingProxyUrl = ''
let comfyUITunnelLastKnownPort = 0
let comfyUITunnelLastEndpoint = ''
let comfyUITunnelStopIntent = false
let comfyUITunnelAutoHealTimer = null
let comfyUITunnelAutoHealAttempt = 0
let comfyUITunnelAutoHealInProgress = false
let comfyUITunnelStartPromise = null
let comfyUIDomainRoutingProxyStartPromise = null
const comfyUILogEmitter = new EventEmitter()
const COMFYUI_LOG_EVENT = 'comfyui-log'
const COMFYUI_DEFAULT_LOCAL_API_URL = 'http://127.0.0.1:8188'
const COMFYUI_DEFAULT_LOCAL_PORT = 8188
const COMFYUI_MANAGED_SCRIPT_HINT = 'comfyui\\main.py'
const COMFYUI_PROCESS_LEASE_VERSION = 1
const COMFYUI_MANAGED_RECOVERY_ATTEMPTS = 6
const COMFYUI_MANAGED_RECOVERY_INTERVAL_MS = 1500
const COMFYUI_MANAGED_RECOVERY_GRACE_MS = 15000

function setComfyUIProcessRef(proc) {
  comfyUIProcess = proc || null
  comfyUIProcessPid = proc?.pid || null
}

function clearComfyUIProcessRefIfSame(proc) {
  if (!proc) return
  if (comfyUIProcess === proc) {
    comfyUIProcess = null
    comfyUIProcessPid = null
  }
}

function setComfyUITunnelProcessRef(proc, proxyUrl = '') {
  comfyUITunnelProcess = proc || null
  comfyUITunnelProcessPid = proc?.pid || null
  comfyUITunnelProxyUrl = proxyUrl || ''
}

function clearComfyUITunnelProcessRefIfSame(proc) {
  if (!proc) return
  if (comfyUITunnelProcess === proc) {
    comfyUITunnelProcess = null
    comfyUITunnelProcessPid = null
    comfyUITunnelProxyUrl = ''
  }
}

function setComfyUIDomainRoutingProxyRef(runtime, proxyUrl = '') {
  comfyUIDomainRoutingProxy = runtime || null
  comfyUIDomainRoutingProxyUrl = proxyUrl || ''
}

function clearComfyUIDomainRoutingProxyRefIfSame(runtime) {
  if (!runtime) return
  if (comfyUIDomainRoutingProxy === runtime) {
    comfyUIDomainRoutingProxy = null
    comfyUIDomainRoutingProxyUrl = ''
  }
}

const COMFYUI_HEALTH_PATH = '/system_stats'
const COMFYUI_HEALTH_TIMEOUT_MS = 300000
const COMFYUI_HEALTH_RETRY_INTERVAL_MS = 2000
const COMFYUI_SINGLE_REQUEST_TIMEOUT_MS = 4000
const COMFYUI_PROCESS_EXIT_GRACE_MS = 12000
const COMFYUI_PORT_RELEASE_TIMEOUT_MS = 15000
const COMFYUI_PORT_RELEASE_RETRY_INTERVAL_MS = 500
const COMFYUI_TUNNEL_READY_TIMEOUT_MS = 12000
const COMFYUI_TUNNEL_READY_RETRY_INTERVAL_MS = 250
let COMFYUI_NETWORK_PROFILE = 'cn'
let COMFYUI_PIP_INDEX_URL = ''
let COMFYUI_PIP_EXTRA_INDEX_URL = ''
let COMFYUI_HF_ENDPOINT = ''
let COMFYUI_MANAGER_CHANNEL_BASE_URL = ''
let COMFYUI_MIRROR_BYPASS_HOSTS = []
let COMFYUI_DIRECT_BYPASS_HOSTS = []
let COMFYUI_TUNNEL_ENDPOINT = ''
let COMFYUI_TUNNEL_WHITELIST = []
let comfyUITunnelConfigSource = 'url:not_loaded'
let comfyUITunnelConfigLastError = ''
let comfyUITunnelConfigRefreshPromise = null

const COMFYUI_TUNNEL_DIAGNOSTIC_TARGET_OVERRIDE = String(
  process.env.COMFYUI_TUNNEL_DIAGNOSTIC_TARGET || ''
).trim()

function applyComfyUITunnelRuntimeConfig(nextConfig = {}) {
  COMFYUI_NETWORK_PROFILE = String(nextConfig.networkProfile || 'cn')
    .trim()
    .toLowerCase()
  COMFYUI_PIP_INDEX_URL = String(nextConfig.pipIndexUrl || '').trim()
  COMFYUI_PIP_EXTRA_INDEX_URL = String(nextConfig.pipExtraIndexUrl || '').trim()
  COMFYUI_HF_ENDPOINT = String(nextConfig.hfEndpoint || '')
    .trim()
    .replace(/\/+$/, '')
  COMFYUI_MANAGER_CHANNEL_BASE_URL = String(nextConfig.managerChannelBaseUrl || '')
    .trim()
    .replace(/\/+$/, '')
  COMFYUI_MIRROR_BYPASS_HOSTS = Array.from(
    new Set(
      (Array.isArray(nextConfig.mirrorBypassHosts) ? nextConfig.mirrorBypassHosts : [])
        .map((item) => String(item || '').trim().toLowerCase())
        .filter(Boolean)
    )
  )
  COMFYUI_DIRECT_BYPASS_HOSTS = Array.from(
    new Set(
      (Array.isArray(nextConfig.directBypassHosts) ? nextConfig.directBypassHosts : [])
        .map((item) => String(item || '').trim().toLowerCase())
        .filter(Boolean)
    )
  )
  COMFYUI_TUNNEL_ENDPOINT = String(nextConfig.tunnelEndpoint || '').trim()
  COMFYUI_TUNNEL_WHITELIST = Array.from(
    new Set(
      (Array.isArray(nextConfig.tunnelWhitelist) ? nextConfig.tunnelWhitelist : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean)
    )
  )
}

const initialComfyUITunnelConfig = getComfyUITunnelRuntimeConfigSync(process.env)
applyComfyUITunnelRuntimeConfig(initialComfyUITunnelConfig.config)
comfyUITunnelConfigSource = initialComfyUITunnelConfig.source || 'url:not_loaded'
comfyUITunnelConfigLastError = initialComfyUITunnelConfig.error || ''

const COMFYUI_TUNNEL_HOST = '127.0.0.1'
const COMFYUI_TUNNEL_FIXED_PORT = (() => {
  const parsed = Number(process.env.COMFYUI_TUNNEL_FIXED_PORT || 0)
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : 0
})()
const COMFYUI_TUNNEL_PROXY_CHECK_TIMEOUT_MS = Math.max(
  200,
  Number(process.env.COMFYUI_TUNNEL_PROXY_CHECK_TIMEOUT_MS || 1200) || 1200
)
const COMFYUI_TUNNEL_AUTO_HEAL_MAX_RETRIES = Math.max(
  0,
  Number(process.env.COMFYUI_TUNNEL_AUTO_HEAL_MAX_RETRIES || 3) || 3
)
const COMFYUI_TUNNEL_AUTO_HEAL_BASE_DELAY_MS = Math.max(
  200,
  Number(process.env.COMFYUI_TUNNEL_AUTO_HEAL_BASE_DELAY_MS || 1500) || 1500
)
const COMFYUI_TUNNEL_AUTO_HEAL_MAX_DELAY_MS = Math.max(
  COMFYUI_TUNNEL_AUTO_HEAL_BASE_DELAY_MS,
  Number(process.env.COMFYUI_TUNNEL_AUTO_HEAL_MAX_DELAY_MS || 8000) || 8000
)
const COMFYUI_TUNNEL_ENABLE_BYPASS_QUERY =
  String(process.env.COMFYUI_TUNNEL_ENABLE_BYPASS_QUERY || '').trim() === '1'
const COMFYUI_TUNNEL_VERBOSE_LOG =
  String(process.env.COMFYUI_TUNNEL_VERBOSE_LOG || '').trim() === '1'

function getDefaultComfyUITunnelDiagnosticTarget() {
  try {
    const parsed = new URL(COMFYUI_TUNNEL_ENDPOINT)
    if (parsed.hostname) {
      return parsed.hostname
    }
  } catch {
    // ignore and fallback
  }

  return COMFYUI_TUNNEL_WHITELIST[0] || 'api.comfy.org'
}

let COMFYUI_TUNNEL_DIAGNOSTIC_TARGET = String(
  COMFYUI_TUNNEL_DIAGNOSTIC_TARGET_OVERRIDE || getDefaultComfyUITunnelDiagnosticTarget()
).trim()

function syncComfyUITunnelDiagnosticTarget() {
  COMFYUI_TUNNEL_DIAGNOSTIC_TARGET = String(
    COMFYUI_TUNNEL_DIAGNOSTIC_TARGET_OVERRIDE || getDefaultComfyUITunnelDiagnosticTarget()
  ).trim()
}
const COMFYUI_TUNNEL_METRICS_WINDOW_MS = Math.max(
  60 * 1000,
  Number(process.env.COMFYUI_TUNNEL_METRICS_WINDOW_MS || 10 * 60 * 1000) || 10 * 60 * 1000
)
const COMFYUI_TUNNEL_METRICS_MAX_EVENTS = Math.max(
  200,
  Number(process.env.COMFYUI_TUNNEL_METRICS_MAX_EVENTS || 2000) || 2000
)
const COMFYUI_TUNNEL_ALERT_MIN_SAMPLES = Math.max(
  5,
  Number(process.env.COMFYUI_TUNNEL_ALERT_MIN_SAMPLES || 20) || 20
)
const COMFYUI_TUNNEL_ALERT_COOLDOWN_MS = Math.max(
  30 * 1000,
  Number(process.env.COMFYUI_TUNNEL_ALERT_COOLDOWN_MS || 2 * 60 * 1000) || 2 * 60 * 1000
)

function clamp01(value, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(0, Math.min(1, parsed))
}

function toFiniteMs(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return 0
  return parsed
}

const COMFYUI_TUNNEL_ALERT_THRESHOLDS = Object.freeze({
  successRateMin: clamp01(process.env.COMFYUI_TUNNEL_ALERT_SUCCESS_RATE_MIN, 0.95),
  p95LatencyMsMax: Math.max(
    200,
    Number(process.env.COMFYUI_TUNNEL_ALERT_P95_LATENCY_MS_MAX || 3000) || 3000
  ),
  timeoutRateMax: clamp01(process.env.COMFYUI_TUNNEL_ALERT_TIMEOUT_RATE_MAX, 0.05),
  fallbackRateMax: clamp01(process.env.COMFYUI_TUNNEL_ALERT_FALLBACK_RATE_MAX, 0.2),
})

const comfyUITunnelMetricsState = {
  startedAt: Date.now(),
  updatedAt: Date.now(),
  totals: {
    requests: 0,
    success: 0,
    failure: 0,
    fallback: 0,
    timeout: 0,
    tlsError: 0,
    connectError: 0,
    socketError: 0,
    httpError: 0,
    aclDenied: 0,
    otherError: 0,
  },
  events: [],
  alertState: new Map(),
  alertHistory: [],
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function refreshComfyUITunnelRuntimeConfig(options = {}) {
  const force = options?.force === true
  const emitLog = options?.emitLog === true

  if (comfyUITunnelConfigRefreshPromise && !force) {
    return await comfyUITunnelConfigRefreshPromise
  }

  const loadPromise = (async () => {
    const resolved = await resolveComfyUITunnelRuntimeConfig({
      force,
      env: process.env,
    })
    applyComfyUITunnelRuntimeConfig(resolved.config)
    syncComfyUITunnelDiagnosticTarget()
    comfyUITunnelConfigSource = resolved.source || 'url:unknown'
    comfyUITunnelConfigLastError = resolved.error || ''

    if (emitLog) {
      emitComfyUILog({
        level: 'info',
        stream: 'status',
        message: `ComfyUI tunnel config loaded from ${comfyUITunnelConfigSource}`,
      })
      if (comfyUITunnelConfigLastError) {
        emitComfyUILog({
          level: 'error',
          stream: 'status',
          message: `ComfyUI tunnel config remote refresh failed, using cache: ${comfyUITunnelConfigLastError}`,
        })
      }
    }

    return resolved
  })()

  comfyUITunnelConfigRefreshPromise = loadPromise
  try {
    return await loadPromise
  } finally {
    if (comfyUITunnelConfigRefreshPromise === loadPromise) {
      comfyUITunnelConfigRefreshPromise = null
    }
  }
}

function isProcessAlive(proc) {
  return !!proc && !proc.killed && proc.exitCode === null
}

function splitCommaEnv(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function buildComfyUINoProxyEnv(baseValue) {
  const merged = new Set([
    ...splitCommaEnv(baseValue),
    'localhost',
    '127.0.0.1',
    '::1',
  ])
  return Array.from(merged).join(',')
}

function dedupeStrings(values = []) {
  const seen = new Set()
  const out = []
  for (const item of values) {
    const value = String(item || '').trim()
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}

function extractHostnameFromUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim())
    return String(parsed.hostname || '').trim().toLowerCase()
  } catch {
    return ''
  }
}

function buildComfyUINoProxyEnvWithMirrors(baseValue) {
  const extraHosts = dedupeStrings([
    ...COMFYUI_MIRROR_BYPASS_HOSTS,
    ...COMFYUI_DIRECT_BYPASS_HOSTS,
    extractHostnameFromUrl(COMFYUI_PIP_INDEX_URL),
    extractHostnameFromUrl(COMFYUI_PIP_EXTRA_INDEX_URL),
    extractHostnameFromUrl(COMFYUI_HF_ENDPOINT),
  ]).map((host) => host.toLowerCase())

  const merged = new Set([
    ...splitCommaEnv(buildComfyUINoProxyEnv(baseValue)),
    ...extraHosts,
  ])
  return Array.from(merged).join(',')
}

function buildComfyUIPipTrustedHosts() {
  return dedupeStrings([
    extractHostnameFromUrl(COMFYUI_PIP_INDEX_URL),
    extractHostnameFromUrl(COMFYUI_PIP_EXTRA_INDEX_URL),
    ...COMFYUI_MIRROR_BYPASS_HOSTS,
  ])
}

function ensureDirectorySync(dirPath) {
  if (!dirPath) return
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true })
  }
}

function writeTextFileIfChanged(filePath, content) {
  const normalizedPath = String(filePath || '').trim()
  if (!normalizedPath) return false
  const nextContent = String(content || '')
  try {
    if (fs.existsSync(normalizedPath)) {
      const current = fs.readFileSync(normalizedPath, 'utf8')
      if (current === nextContent) return false
    }
    ensureDirectorySync(path.dirname(normalizedPath))
    fs.writeFileSync(normalizedPath, nextContent, 'utf8')
    return true
  } catch {
    return false
  }
}

function buildComfyUIPipConfigContent() {
  const pipTrustedHosts = buildComfyUIPipTrustedHosts()
  const lines = [
    '[global]',
    `index-url = ${COMFYUI_PIP_INDEX_URL || 'https://pypi.org/simple'}`,
    'disable-pip-version-check = true',
    'timeout = 100',
    'retries = 5',
  ]
  if (COMFYUI_PIP_EXTRA_INDEX_URL) {
    lines.push(`extra-index-url = ${COMFYUI_PIP_EXTRA_INDEX_URL}`)
  }
  if (pipTrustedHosts.length) {
    lines.push('trusted-host =')
    for (const host of pipTrustedHosts) {
      lines.push(`    ${host}`)
    }
  }
  return `${lines.join('\n')}\n`
}

function buildComfyUIGitConfigContent(proxyUrl, directHosts = []) {
  const lines = [
    '[core]',
    '\tlongpaths = true',
    '[url "https://github.com/"]',
    '\tinsteadOf = git@github.com:',
  ]
  lines.push(...buildGitProxyOverrideLines(proxyUrl, directHosts))
  return `${lines.join('\n')}\n`
}

function buildComfyUIManagerDefaultChannels(baseUrl = COMFYUI_MANAGER_CHANNEL_BASE_URL) {
  const normalizedBaseUrl = String(baseUrl || '').trim().replace(/\/+$/, '')
  return {
    default: normalizedBaseUrl,
    recent: `${normalizedBaseUrl}/node_db/new`,
    legacy: `${normalizedBaseUrl}/node_db/legacy`,
    forked: `${normalizedBaseUrl}/node_db/forked`,
    dev: `${normalizedBaseUrl}/node_db/dev`,
    tutorial: `${normalizedBaseUrl}/node_db/tutorial`,
  }
}

function parseComfyUIManagerChannels(content = '') {
  const lines = String(content || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const channelMap = {}
  const orderedKeys = []
  for (const line of lines) {
    const [keyRaw = '', valueRaw = ''] = line.split('::')
    const key = String(keyRaw || '').trim()
    const value = String(valueRaw || '').trim()
    if (!key || !value) continue
    if (!(key in channelMap)) orderedKeys.push(key)
    channelMap[key] = value
  }
  return { channelMap, orderedKeys }
}

function mergeComfyUIManagerChannelContent(existingContent = '') {
  const defaults = buildComfyUIManagerDefaultChannels()
  const parsed = parseComfyUIManagerChannels(existingContent)
  const nextMap = {
    ...parsed.channelMap,
    ...defaults,
  }
  const orderedKeys = dedupeStrings([
    ...Object.keys(defaults),
    ...parsed.orderedKeys,
    ...Object.keys(nextMap),
  ])
  const lines = orderedKeys
    .filter((key) => !!nextMap[key])
    .map((key) => `${key}::${nextMap[key]}`)
  return `${lines.join('\n')}\n`
}

function resolveComfyUIManagerChannelListPaths(comfyUIMainDir) {
  const baseDir = String(comfyUIMainDir || '').trim()
  if (!baseDir) return []

  const comfyRoot = fs.existsSync(path.join(baseDir, 'ComfyUI'))
    ? path.join(baseDir, 'ComfyUI')
    : baseDir
  const candidates = [
    path.join(comfyRoot, 'user', '__manager', 'channels.list'),
    path.join(comfyRoot, 'user', 'default', 'ComfyUI-Manager', 'channels.list'),
    path.join(comfyRoot, 'custom_nodes', 'ComfyUI-Manager', 'channels.list'),
    path.join(comfyRoot, 'custom_nodes', 'ComfyUI-Manager', 'channels.list.template'),
  ]
  return dedupeStrings(candidates)
}

function prepareComfyUINetworkRuntime({
  comfyUIMainDir,
  proxyUrl = '',
  directHosts = [],
} = {}) {
  const userDataDir = getUserDataDir()
  const runtimeDir = userDataDir
    ? path.join(userDataDir, 'comfyui-environments', 'network-runtime')
    : path.join(process.cwd(), '.comfyui-network-runtime')

  ensureDirectorySync(runtimeDir)
  ensureDirectorySync(path.join(runtimeDir, 'hf-home'))
  ensureDirectorySync(path.join(runtimeDir, 'hf-cache'))

  const pipConfigPath = path.join(runtimeDir, 'pip.ini')
  const gitConfigPath = path.join(runtimeDir, 'gitconfig')
  const pipConfigUpdated = writeTextFileIfChanged(pipConfigPath, buildComfyUIPipConfigContent())
  const gitConfigUpdated = writeTextFileIfChanged(
    gitConfigPath,
    buildComfyUIGitConfigContent(proxyUrl, directHosts)
  )

  const channelsPaths = resolveComfyUIManagerChannelListPaths(comfyUIMainDir)
  const channelFilesPatched = []
  for (const filePath of channelsPaths) {
    let existing = ''
    try {
      if (fs.existsSync(filePath)) {
        existing = fs.readFileSync(filePath, 'utf8')
      }
    } catch {
      existing = ''
    }
    const mergedContent = mergeComfyUIManagerChannelContent(existing)
    const changed = writeTextFileIfChanged(filePath, mergedContent)
    if (changed) {
      channelFilesPatched.push(filePath)
    }
  }

  return {
    env: {
      PIP_CONFIG_FILE: pipConfigPath,
      PIP_INDEX_URL: COMFYUI_PIP_INDEX_URL || 'https://pypi.org/simple',
      PIP_EXTRA_INDEX_URL: COMFYUI_PIP_EXTRA_INDEX_URL || '',
      PIP_DISABLE_PIP_VERSION_CHECK: '1',
      PIP_DEFAULT_TIMEOUT: '100',
      PIP_RETRIES: '5',
      UV_INDEX_URL: COMFYUI_PIP_INDEX_URL || 'https://pypi.org/simple',
      UV_EXTRA_INDEX_URL: COMFYUI_PIP_EXTRA_INDEX_URL || '',
      UV_HTTP_TIMEOUT: '120',
      HF_ENDPOINT: COMFYUI_HF_ENDPOINT || 'https://huggingface.co',
      HF_HOME: path.join(runtimeDir, 'hf-home'),
      HUGGINGFACE_HUB_CACHE: path.join(runtimeDir, 'hf-cache'),
      GIT_CONFIG_GLOBAL: gitConfigPath,
      GIT_HTTP_LOW_SPEED_LIMIT: '1',
      GIT_HTTP_LOW_SPEED_TIME: '30',
    },
    runtimeDir,
    pipConfigPath,
    gitConfigPath,
    pipConfigUpdated,
    gitConfigUpdated,
    channelFilesPatched,
  }
}

function parseGostProtocolParts(protocolWithColon) {
  const protocol = String(protocolWithColon || '')
    .trim()
    .toLowerCase()
    .replace(/:$/, '')
  const parts = protocol.split('+').map((part) => part.trim()).filter(Boolean)
  const transport = parts.length ? parts[parts.length - 1] : ''
  const app = parts.length > 1 ? parts.slice(0, -1).join('+') : ''
  return {
    protocol,
    parts,
    app,
    transport,
  }
}

function normalizeGostTransportName(transportName) {
  const transport = String(transportName || '').trim().toLowerCase()
  if (transport === 'http') return 'ws'
  if (transport === 'https') return 'wss'
  return transport
}

function normalizeComfyUITunnelForwardAddress(rawEndpoint) {
  const endpoint = String(rawEndpoint || '').trim()
  if (!endpoint) return ''

  try {
    const parsed = new URL(endpoint)
    const protocolParts = parseGostProtocolParts(parsed.protocol)
    const normalizedTransport = normalizeGostTransportName(protocolParts.transport)
    if (!['ws', 'wss', 'mws', 'mwss'].includes(normalizedTransport)) {
      return ''
    }
    const normalizedProtocolParts = [...protocolParts.parts]
    normalizedProtocolParts[normalizedProtocolParts.length - 1] = normalizedTransport
    const normalizedProtocol = `${normalizedProtocolParts.join('+')}:`

    const hasAuth = parsed.username || parsed.password
    const usernamePart = parsed.username ? encodeURIComponent(parsed.username) : ''
    const passwordPart = parsed.password
      ? `:${encodeURIComponent(parsed.password)}`
      : ''
    const auth = hasAuth ? `${usernamePart}${passwordPart}@` : ''
    const pathAndQuery = `${parsed.pathname || '/'}${parsed.search || ''}`
    return `${normalizedProtocol}//${auth}${parsed.host}${pathAndQuery}`
  } catch {
    return ''
  }
}

function getComfyUITunnelWebSocketPath(rawEndpoint) {
  try {
    const parsed = new URL(String(rawEndpoint || '').trim())
    const queryPath = String(parsed.searchParams.get('path') || '').trim()
    if (queryPath) {
      return queryPath.startsWith('/') ? queryPath : `/${queryPath}`
    }
    return parsed.pathname || '/'
  } catch {
    return '/'
  }
}

function sanitizeTunnelAddressForLog(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname || '/'}`
  } catch {
    return 'invalid-tunnel-address'
  }
}

function normalizeComfyUITunnelEndpointInput(rawEndpoint) {
  return String(rawEndpoint || '').trim()
}

function resolveComfyUITunnelEndpoint(rawEndpointOverride) {
  const override = normalizeComfyUITunnelEndpointInput(rawEndpointOverride)
  if (override) return override
  return COMFYUI_TUNNEL_ENDPOINT
}

function getComfyUITunnelDiagnosticTarget(rawEndpoint = '') {
  if (COMFYUI_TUNNEL_DIAGNOSTIC_TARGET_OVERRIDE) {
    return COMFYUI_TUNNEL_DIAGNOSTIC_TARGET_OVERRIDE
  }

  try {
    const parsed = new URL(resolveComfyUITunnelEndpoint(rawEndpoint))
    if (parsed.hostname) return parsed.hostname
  } catch {
    // fallback below
  }

  return COMFYUI_TUNNEL_DIAGNOSTIC_TARGET
}

function getGostExecutablePath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'electron', 'evai.exe'),
    path.join(process.resourcesPath || '', 'electron', 'evai.exe'),
    path.join(process.resourcesPath || '', 'evai.exe'),
    // In development __dirname points at electron/comfyui, while the
    // bundled tunnel executable lives at electron/evai.exe.
    path.join(__dirname, '..', 'evai.exe'),
    path.join(__dirname, 'evai.exe'),
  ].filter(Boolean)

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate
      }
    } catch {
      // ignore and check next candidate
    }
  }

  return ''
}

async function findAvailableLocalPort(host = COMFYUI_TUNNEL_HOST) {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()

    server.on('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      const port =
        address && typeof address === 'object' && typeof address.port === 'number'
          ? address.port
          : 0
      server.close((closeError) => {
        if (closeError) {
          reject(closeError)
          return
        }
        if (!port) {
          reject(new Error('Failed to allocate local port for ComfyUI tunnel'))
          return
        }
        resolve(port)
      })
    })
  })
}

async function canConnectLocalPort(host, port, timeoutMs = 600) {
  return await new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    let settled = false

    const finish = (result) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(result)
    }

    socket.setTimeout(timeoutMs)
    socket.on('connect', () => finish(true))
    socket.on('timeout', () => finish(false))
    socket.on('error', () => finish(false))
  })
}

async function canBindLocalPort(host, port) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return false
  }

  return await new Promise((resolve) => {
    const server = net.createServer()
    server.unref()

    const finish = (result) => {
      server.removeAllListeners('error')
      server.removeAllListeners('listening')
      resolve(result)
    }

    server.once('error', () => finish(false))
    server.once('listening', () => {
      server.close((closeError) => {
        finish(!closeError)
      })
    })

    server.listen(port, host)
  })
}

async function resolveComfyUITunnelLocalPort(host = COMFYUI_TUNNEL_HOST) {
  const triedPorts = new Set()
  const candidates = []

  if (COMFYUI_TUNNEL_FIXED_PORT) {
    candidates.push({ port: COMFYUI_TUNNEL_FIXED_PORT, source: 'fixed' })
  }
  if (
    comfyUITunnelLastKnownPort &&
    comfyUITunnelLastKnownPort !== COMFYUI_TUNNEL_FIXED_PORT
  ) {
    candidates.push({ port: comfyUITunnelLastKnownPort, source: 'last-known' })
  }

  for (const candidate of candidates) {
    triedPorts.add(candidate.port)
    const available = await canBindLocalPort(host, candidate.port)
    if (available) {
      return candidate
    }

    if (candidate.source === 'fixed') {
      throw new Error(
        `Configured COMFYUI_TUNNEL_FIXED_PORT=${candidate.port} is already in use`
      )
    }
  }

  const randomPort = await findAvailableLocalPort(host)
  return { port: randomPort, source: 'dynamic' }
}

function parseProxyHostAndPort(proxyUrl) {
  try {
    const parsed = new URL(String(proxyUrl || '').trim())
    const host = String(parsed.hostname || '').trim()
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    if (!host || !Number.isFinite(port) || port <= 0) {
      return null
    }

    return { host, port }
  } catch {
    return null
  }
}

async function isComfyUITunnelProxyReachable(
  proxyUrl,
  timeoutMs = COMFYUI_TUNNEL_PROXY_CHECK_TIMEOUT_MS
) {
  const parsed = parseProxyHostAndPort(proxyUrl)
  if (!parsed) return false
  return await canConnectLocalPort(parsed.host, parsed.port, timeoutMs)
}

function clearComfyUITunnelAutoHealTimer() {
  if (!comfyUITunnelAutoHealTimer) return
  clearTimeout(comfyUITunnelAutoHealTimer)
  comfyUITunnelAutoHealTimer = null
}

function resetComfyUITunnelAutoHealState() {
  clearComfyUITunnelAutoHealTimer()
  comfyUITunnelAutoHealAttempt = 0
  comfyUITunnelAutoHealInProgress = false
}

function shouldAutoHealComfyUITunnel() {
  return (
    !comfyUITunnelStopIntent &&
    COMFYUI_TUNNEL_AUTO_HEAL_MAX_RETRIES > 0 &&
    isProcessAlive(comfyUIProcess)
  )
}

function scheduleComfyUITunnelAutoHeal(reason = '') {
  if (!shouldAutoHealComfyUITunnel()) return

  if (comfyUITunnelAutoHealTimer || comfyUITunnelAutoHealInProgress) {
    return
  }

  if (comfyUITunnelAutoHealAttempt >= COMFYUI_TUNNEL_AUTO_HEAL_MAX_RETRIES) {
    emitComfyUILog({
      level: 'error',
      stream: 'status',
      message: `[ComfyUITunnel][auto-heal] exhausted after ${comfyUITunnelAutoHealAttempt} attempts`,
    })
    return
  }

  const attempt = comfyUITunnelAutoHealAttempt + 1
  const delayMs = Math.min(
    COMFYUI_TUNNEL_AUTO_HEAL_MAX_DELAY_MS,
    COMFYUI_TUNNEL_AUTO_HEAL_BASE_DELAY_MS * Math.max(1, 2 ** (attempt - 1))
  )

  emitComfyUILog({
    level: 'error',
    stream: 'status',
    message: `[ComfyUITunnel][auto-heal] scheduling attempt ${attempt}/${COMFYUI_TUNNEL_AUTO_HEAL_MAX_RETRIES} in ${delayMs}ms${reason ? ` (${reason})` : ''
      }`,
  })

  comfyUITunnelAutoHealTimer = setTimeout(async () => {
    comfyUITunnelAutoHealTimer = null

    if (!shouldAutoHealComfyUITunnel()) {
      return
    }

    comfyUITunnelAutoHealInProgress = true
    comfyUITunnelAutoHealAttempt = attempt

    try {
      const healResult = await startComfyUITunnelProxy(comfyUITunnelLastEndpoint)
      if (healResult.success && healResult.proxyUrl) {
        emitComfyUILog({
          level: 'info',
          stream: 'status',
          message: `[ComfyUITunnel][auto-heal] recovered on attempt ${attempt}: ${healResult.proxyUrl}`,
        })
        resetComfyUITunnelAutoHealState()
        return
      }

      emitComfyUILog({
        level: 'error',
        stream: 'status',
        message: `[ComfyUITunnel][auto-heal] attempt ${attempt} failed: ${healResult.message || '未返回具体错误原因'
          }`,
      })
    } catch (error) {
      emitComfyUILog({
        level: 'error',
        stream: 'status',
        message: `[ComfyUITunnel][auto-heal] attempt ${attempt} exception: ${error.message}`,
      })
    } finally {
      comfyUITunnelAutoHealInProgress = false
    }

    scheduleComfyUITunnelAutoHeal(reason || 'retry')
  }, delayMs)
}

async function waitForComfyUITunnelReady({ host, port, processRef }) {
  const deadline = Date.now() + COMFYUI_TUNNEL_READY_TIMEOUT_MS

  while (Date.now() < deadline) {
    if (!isProcessAlive(processRef)) {
      return {
        ok: false,
        error: 'Local tunnel process exited before becoming ready',
      }
    }

    const connected = await canConnectLocalPort(host, port)
    if (connected) {
      return { ok: true, error: '' }
    }

    await delay(COMFYUI_TUNNEL_READY_RETRY_INTERVAL_MS)
  }

  return {
    ok: false,
    error: `Local tunnel port ${host}:${port} was not ready within ${Math.floor(
      COMFYUI_TUNNEL_READY_TIMEOUT_MS / 1000
    )}s`,
  }
}

async function preflightComfyUITunnelEndpoint(rawEndpoint) {
  const endpoint = String(rawEndpoint || '').trim()
  if (!endpoint) {
    return { ok: false, status: 0, message: 'Tunnel endpoint is empty' }
  }

  let parsedEndpoint
  try {
    parsedEndpoint = new URL(endpoint)
  } catch {
    return {
      ok: false,
      status: 0,
      message: `Tunnel endpoint is invalid: ${sanitizeTunnelAddressForLog(endpoint)}`,
    }
  }

  const protocolParts = parseGostProtocolParts(parsedEndpoint.protocol)
  const normalizedTransport = normalizeGostTransportName(protocolParts.transport)
  const isSecureProtocol = ['wss', 'mwss'].includes(normalizedTransport)
  const isSupportedTunnelProtocol = ['ws', 'wss', 'mws', 'mwss'].includes(
    normalizedTransport
  )

  if (!isSupportedTunnelProtocol) {
    return {
      ok: true,
      status: 0,
      message: `Tunnel endpoint preflight skipped for protocol ${protocolParts.protocol || parsedEndpoint.protocol
        }`,
    }
  }

  const probePath = getComfyUITunnelWebSocketPath(endpoint)
  const probeUrl = `${isSecureProtocol ? 'https:' : 'http:'}//${parsedEndpoint.host}${probePath}`
  const endpointForLog = sanitizeTunnelAddressForLog(endpoint)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)

  try {
    const response = await fetch(probeUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
      },
    })

    if (response.status === 404) {
      return {
        ok: false,
        status: response.status,
        message: `Tunnel endpoint returned 404: ${endpointForLog}`,
      }
    }

    // Many valid WS endpoints respond 400/426/401 for plain probes; treat non-404 as reachable.
    return {
      ok: true,
      status: response.status,
      message: `Tunnel endpoint probe HTTP ${response.status}: ${endpointForLog}`,
    }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      message: `Tunnel endpoint probe failed: ${endpointForLog} (${error instanceof Error ? error.message : String(error)
        })`,
    }
  } finally {
    clearTimeout(timeout)
  }
}

async function probeComfyUITunnelProxy(
  proxyUrl,
  { targetHost = COMFYUI_TUNNEL_DIAGNOSTIC_TARGET, targetPort = 443, timeoutMs = 6000 } = {}
) {
  let parsedProxyUrl
  try {
    parsedProxyUrl = new URL(String(proxyUrl || '').trim())
  } catch {
    return { ok: false, error: `Invalid proxy URL for probe: ${proxyUrl}` }
  }

  const proxyHost = parsedProxyUrl.hostname
  const proxyPort = Number(parsedProxyUrl.port || 80)

  if (!proxyHost || !proxyPort) {
    return { ok: false, error: `Invalid proxy endpoint for probe: ${proxyUrl}` }
  }

  return await new Promise((resolve) => {
    const socket = net.createConnection({ host: proxyHost, port: proxyPort })
    let settled = false
    let responseBuffer = ''

    const finish = (result) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(result)
    }

    socket.setTimeout(timeoutMs)

    socket.on('connect', () => {
      const connectRequest = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        'Proxy-Connection: Keep-Alive',
        '',
        '',
      ].join('\r\n')
      socket.write(connectRequest)
    })

    socket.on('data', (data) => {
      responseBuffer += String(data || '')
      if (!responseBuffer.includes('\r\n\r\n')) return

      const statusLine = String(responseBuffer.split('\r\n')[0] || '').trim()
      const statusCodeMatch = statusLine.match(/^HTTP\/\d+\.\d+\s+(\d{3})/i)
      const statusCode = statusCodeMatch ? Number(statusCodeMatch[1]) : 0

      if (statusCode >= 200 && statusCode < 300) {
        finish({
          ok: true,
          statusCode,
          statusLine,
        })
        return
      }

      finish({
        ok: false,
        statusCode,
        statusLine,
        error: `CONNECT probe failed with status: ${statusLine || 'unknown response'}`,
      })
    })

    socket.on('timeout', () => {
      finish({
        ok: false,
        error: `CONNECT probe timeout after ${timeoutMs}ms`,
      })
    })

    socket.on('error', (error) => {
      finish({
        ok: false,
        error: `CONNECT probe socket error: ${error.message}`,
      })
    })

    socket.on('end', () => {
      if (settled) return
      finish({
        ok: false,
        error: 'CONNECT probe ended before complete response',
      })
    })
  })
}

function parseHttpStatusCode(statusLine) {
  const line = String(statusLine || '').trim()
  const match = line.match(/^HTTP\/\d+\.\d+\s+(\d{3})/i)
  return match ? Number(match[1]) : 0
}

function normalizeHttpMethod(method, fallback = 'GET') {
  const normalized = String(method || '').trim().toUpperCase()
  if (['GET', 'HEAD'].includes(normalized)) return normalized
  return String(fallback || 'GET').trim().toUpperCase() || 'GET'
}

function classifyComfyUITunnelError(result = {}) {
  const statusCode = Number(result?.statusCode || 0)
  const errorText = String(result?.error || '').toLowerCase()
  const statusLineText = String(result?.statusLine || '').toLowerCase()
  const combinedText = `${errorText} ${statusLineText}`

  if (
    statusCode === 403 ||
    combinedText.includes('status 5') ||
    combinedText.includes('forbidden') ||
    combinedText.includes('acl')
  ) {
    return 'acl_denied'
  }
  if (combinedText.includes('timeout')) return 'timeout'
  if (
    combinedText.includes('tls') ||
    combinedText.includes('ssl') ||
    combinedText.includes('schannel')
  ) {
    return 'tls_error'
  }
  if (combinedText.includes('connect')) return 'connect_error'
  if (combinedText.includes('socket') || combinedText.includes('econn')) {
    return 'socket_error'
  }
  if (statusCode >= 400) return 'http_error'
  return 'other_error'
}

function percentile(values, p) {
  if (!Array.isArray(values) || !values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((Math.max(0, Math.min(100, p)) / 100) * sorted.length) - 1)
  )
  return toFiniteMs(sorted[index])
}

function formatPercentFraction(value) {
  if (!Number.isFinite(value)) return '0.00%'
  return `${(value * 100).toFixed(2)}%`
}

function extractHostFromTargetUrl(targetUrl) {
  try {
    const parsed = new URL(String(targetUrl || '').trim())
    return String(parsed.hostname || '').trim()
  } catch {
    return ''
  }
}

function trimComfyUITunnelMetricsEvents(now = Date.now()) {
  const keepAfterTs = now - Math.max(COMFYUI_TUNNEL_METRICS_WINDOW_MS * 2, 2 * 60 * 1000)
  const events = comfyUITunnelMetricsState.events.filter((event) => event.ts >= keepAfterTs)
  if (events.length > COMFYUI_TUNNEL_METRICS_MAX_EVENTS) {
    comfyUITunnelMetricsState.events = events.slice(
      events.length - COMFYUI_TUNNEL_METRICS_MAX_EVENTS
    )
    return
  }
  comfyUITunnelMetricsState.events = events
}

function buildComfyUITunnelMetricsSnapshot(now = Date.now()) {
  trimComfyUITunnelMetricsEvents(now)

  const windowStartTs = now - COMFYUI_TUNNEL_METRICS_WINDOW_MS
  const windowEvents = comfyUITunnelMetricsState.events.filter(
    (event) => event.ts >= windowStartTs
  )

  const requests = windowEvents.length
  const success = windowEvents.filter((event) => event.success).length
  const failure = requests - success
  const fallback = windowEvents.filter((event) => event.usedCurlFallback).length
  const timeout = windowEvents.filter((event) => event.errorClass === 'timeout').length
  const latencyValues = windowEvents
    .map((event) => toFiniteMs(event.latencyMs))
    .filter((value) => value > 0)
  const byErrorClass = windowEvents.reduce((acc, event) => {
    if (!event.errorClass) return acc
    acc[event.errorClass] = (acc[event.errorClass] || 0) + 1
    return acc
  }, {})

  const p50 = percentile(latencyValues, 50)
  const p95 = percentile(latencyValues, 95)
  const p99 = percentile(latencyValues, 99)
  const avgLatencyMs =
    latencyValues.length > 0
      ? toFiniteMs(
        latencyValues.reduce((sum, value) => sum + value, 0) / latencyValues.length
      )
      : 0
  const maxLatencyMs =
    latencyValues.length > 0 ? toFiniteMs(Math.max(...latencyValues)) : 0

  const successRate = requests > 0 ? success / requests : 1
  const timeoutRate = requests > 0 ? timeout / requests : 0
  const fallbackRate = requests > 0 ? fallback / requests : 0

  const activeAlerts = Array.from(comfyUITunnelMetricsState.alertState.values())
    .filter((alert) => alert.active)
    .map((alert) => ({ ...alert }))

  return {
    generatedAt: now,
    startedAt: comfyUITunnelMetricsState.startedAt,
    updatedAt: comfyUITunnelMetricsState.updatedAt,
    windowMs: COMFYUI_TUNNEL_METRICS_WINDOW_MS,
    totals: {
      ...comfyUITunnelMetricsState.totals,
    },
    window: {
      requests,
      success,
      failure,
      fallback,
      timeout,
      successRate,
      timeoutRate,
      fallbackRate,
      byErrorClass,
      latencyMs: {
        avg: avgLatencyMs,
        p50,
        p95,
        p99,
        max: maxLatencyMs,
      },
    },
    thresholds: {
      minSamples: COMFYUI_TUNNEL_ALERT_MIN_SAMPLES,
      ...COMFYUI_TUNNEL_ALERT_THRESHOLDS,
    },
    activeAlerts,
    alertHistory: comfyUITunnelMetricsState.alertHistory.slice(-50),
  }
}

function pushComfyUITunnelAlertHistory(entry) {
  comfyUITunnelMetricsState.alertHistory.push(entry)
  if (comfyUITunnelMetricsState.alertHistory.length > 200) {
    comfyUITunnelMetricsState.alertHistory = comfyUITunnelMetricsState.alertHistory.slice(-200)
  }
}

function evaluateComfyUITunnelAlerts(now = Date.now()) {
  const snapshot = buildComfyUITunnelMetricsSnapshot(now)
  const requests = snapshot.window.requests
  const enoughSamples = requests >= COMFYUI_TUNNEL_ALERT_MIN_SAMPLES

  const checks = [
    {
      id: 'success_rate_low',
      severity: 'critical',
      title: 'Success rate below threshold',
      breach:
        enoughSamples &&
        snapshot.window.successRate < COMFYUI_TUNNEL_ALERT_THRESHOLDS.successRateMin,
      currentValue: snapshot.window.successRate,
      thresholdValue: COMFYUI_TUNNEL_ALERT_THRESHOLDS.successRateMin,
      detail: `successRate=${formatPercentFraction(snapshot.window.successRate)} threshold=${formatPercentFraction(
        COMFYUI_TUNNEL_ALERT_THRESHOLDS.successRateMin
      )} samples=${requests}`,
    },
    {
      id: 'p95_latency_high',
      severity: 'warning',
      title: 'P95 latency above threshold',
      breach:
        enoughSamples &&
        snapshot.window.latencyMs.p95 > COMFYUI_TUNNEL_ALERT_THRESHOLDS.p95LatencyMsMax,
      currentValue: snapshot.window.latencyMs.p95,
      thresholdValue: COMFYUI_TUNNEL_ALERT_THRESHOLDS.p95LatencyMsMax,
      detail: `p95=${Math.round(snapshot.window.latencyMs.p95)}ms threshold=${Math.round(
        COMFYUI_TUNNEL_ALERT_THRESHOLDS.p95LatencyMsMax
      )}ms samples=${requests}`,
    },
    {
      id: 'timeout_rate_high',
      severity: 'critical',
      title: 'Timeout rate above threshold',
      breach:
        enoughSamples &&
        snapshot.window.timeoutRate > COMFYUI_TUNNEL_ALERT_THRESHOLDS.timeoutRateMax,
      currentValue: snapshot.window.timeoutRate,
      thresholdValue: COMFYUI_TUNNEL_ALERT_THRESHOLDS.timeoutRateMax,
      detail: `timeoutRate=${formatPercentFraction(snapshot.window.timeoutRate)} threshold=${formatPercentFraction(
        COMFYUI_TUNNEL_ALERT_THRESHOLDS.timeoutRateMax
      )} samples=${requests}`,
    },
    {
      id: 'fallback_rate_high',
      severity: 'warning',
      title: 'Fallback rate above threshold',
      breach:
        enoughSamples &&
        snapshot.window.fallbackRate > COMFYUI_TUNNEL_ALERT_THRESHOLDS.fallbackRateMax,
      currentValue: snapshot.window.fallbackRate,
      thresholdValue: COMFYUI_TUNNEL_ALERT_THRESHOLDS.fallbackRateMax,
      detail: `fallbackRate=${formatPercentFraction(snapshot.window.fallbackRate)} threshold=${formatPercentFraction(
        COMFYUI_TUNNEL_ALERT_THRESHOLDS.fallbackRateMax
      )} samples=${requests}`,
    },
  ]

  for (const check of checks) {
    const previous = comfyUITunnelMetricsState.alertState.get(check.id) || {
      id: check.id,
      active: false,
      lastTriggeredAt: 0,
      lastResolvedAt: 0,
    }

    if (check.breach) {
      const shouldEmit =
        !previous.active ||
        now - Number(previous.lastTriggeredAt || 0) >= COMFYUI_TUNNEL_ALERT_COOLDOWN_MS
      const nextState = {
        ...previous,
        id: check.id,
        severity: check.severity,
        title: check.title,
        detail: check.detail,
        currentValue: check.currentValue,
        thresholdValue: check.thresholdValue,
        active: true,
        lastTriggeredAt: shouldEmit ? now : previous.lastTriggeredAt,
      }
      comfyUITunnelMetricsState.alertState.set(check.id, nextState)

      if (shouldEmit) {
        const entry = {
          id: check.id,
          severity: check.severity,
          title: check.title,
          detail: check.detail,
          status: 'firing',
          ts: now,
          currentValue: check.currentValue,
          thresholdValue: check.thresholdValue,
        }
        pushComfyUITunnelAlertHistory(entry)
        emitComfyUILog({
          level: 'error',
          stream: 'status',
          message: `[ComfyUITunnel][alert][${check.severity}] ${check.title}: ${check.detail}`,
        })
      }
      continue
    }

    if (previous.active) {
      const resolvedState = {
        ...previous,
        active: false,
        detail: '',
        currentValue: check.currentValue,
        thresholdValue: check.thresholdValue,
        lastResolvedAt: now,
      }
      comfyUITunnelMetricsState.alertState.set(check.id, resolvedState)
      pushComfyUITunnelAlertHistory({
        id: check.id,
        severity: check.severity,
        title: check.title,
        detail: `resolved with ${check.detail}`,
        status: 'resolved',
        ts: now,
        currentValue: check.currentValue,
        thresholdValue: check.thresholdValue,
      })
      emitComfyUILog({
        level: 'info',
        stream: 'status',
        message: `[ComfyUITunnel][alert][resolved] ${check.title}: ${check.detail}`,
      })
    }
  }
}

function recordComfyUITunnelTestMetric({
  targetUrl = '',
  method = 'GET',
  timeoutMs = 0,
  durationMs = 0,
  result = {},
} = {}) {
  const now = Date.now()
  const success = !!result?.ok
  const usedCurlFallback = success && result?.via === 'curl'
  const errorClass = success ? '' : classifyComfyUITunnelError(result)

  comfyUITunnelMetricsState.updatedAt = now
  comfyUITunnelMetricsState.totals.requests += 1
  if (success) {
    comfyUITunnelMetricsState.totals.success += 1
  } else {
    comfyUITunnelMetricsState.totals.failure += 1
  }
  if (usedCurlFallback) {
    comfyUITunnelMetricsState.totals.fallback += 1
  }

  if (!success) {
    if (errorClass === 'timeout') comfyUITunnelMetricsState.totals.timeout += 1
    else if (errorClass === 'tls_error') comfyUITunnelMetricsState.totals.tlsError += 1
    else if (errorClass === 'connect_error') comfyUITunnelMetricsState.totals.connectError += 1
    else if (errorClass === 'socket_error') comfyUITunnelMetricsState.totals.socketError += 1
    else if (errorClass === 'http_error') comfyUITunnelMetricsState.totals.httpError += 1
    else if (errorClass === 'acl_denied') comfyUITunnelMetricsState.totals.aclDenied += 1
    else comfyUITunnelMetricsState.totals.otherError += 1
  }

  comfyUITunnelMetricsState.events.push({
    ts: now,
    success,
    usedCurlFallback,
    via: String(result?.via || '').trim() || 'node',
    method: normalizeHttpMethod(method, 'GET'),
    targetHost: extractHostFromTargetUrl(targetUrl),
    timeoutMs: toFiniteMs(timeoutMs),
    latencyMs: toFiniteMs(durationMs),
    statusCode: Number(result?.statusCode || 0),
    errorClass,
  })

  trimComfyUITunnelMetricsEvents(now)
  evaluateComfyUITunnelAlerts(now)
}

function getComfyUITunnelMetrics() {
  return buildComfyUITunnelMetricsSnapshot(Date.now())
}

function resetComfyUITunnelMetrics() {
  comfyUITunnelMetricsState.startedAt = Date.now()
  comfyUITunnelMetricsState.updatedAt = comfyUITunnelMetricsState.startedAt
  comfyUITunnelMetricsState.totals = {
    requests: 0,
    success: 0,
    failure: 0,
    fallback: 0,
    timeout: 0,
    tlsError: 0,
    connectError: 0,
    socketError: 0,
    httpError: 0,
    aclDenied: 0,
    otherError: 0,
  }
  comfyUITunnelMetricsState.events = []
  comfyUITunnelMetricsState.alertState = new Map()
  comfyUITunnelMetricsState.alertHistory = []

  emitComfyUILog({
    level: 'info',
    stream: 'status',
    message: '[ComfyUITunnel] Metrics reset',
  })

  return getComfyUITunnelMetrics()
}

function parseHttpResponse(rawBuffer) {
  const data = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(String(rawBuffer || ''))
  const delimiter = Buffer.from('\r\n\r\n')
  const headerEndIndex = data.indexOf(delimiter)
  const headerBuffer = headerEndIndex >= 0 ? data.subarray(0, headerEndIndex) : data
  const bodyBuffer = headerEndIndex >= 0 ? data.subarray(headerEndIndex + delimiter.length) : Buffer.alloc(0)
  const headerText = headerBuffer.toString('latin1')
  const statusLine = String(headerText.split('\r\n')[0] || '').trim()
  const statusCode = parseHttpStatusCode(statusLine)
  const bodyPreview = bodyBuffer
    .subarray(0, 1024)
    .toString('utf8')
    .replace(/\s+/g, ' ')
    .trim()

  return {
    statusLine,
    statusCode,
    bodyPreview,
    bytesRead: data.length,
  }
}

async function establishHttpConnectTunnel(
  proxyUrl,
  { targetHost, targetPort, timeoutMs = 12000 } = {}
) {
  let parsedProxyUrl
  try {
    parsedProxyUrl = new URL(String(proxyUrl || '').trim())
  } catch {
    return { ok: false, error: `Invalid proxy URL: ${proxyUrl}` }
  }

  const proxyHost = String(parsedProxyUrl.hostname || '').trim()
  const proxyPort = Number(parsedProxyUrl.port || 80)
  if (!proxyHost || !proxyPort) {
    return { ok: false, error: `Invalid proxy endpoint: ${proxyUrl}` }
  }
  if (!targetHost || !targetPort) {
    return { ok: false, error: 'CONNECT target host/port is missing' }
  }

  return await new Promise((resolve) => {
    const socket = net.createConnection({ host: proxyHost, port: proxyPort })
    let settled = false
    let responseBuffer = ''

    const cleanup = () => {
      socket.removeAllListeners('connect')
      socket.removeAllListeners('data')
      socket.removeAllListeners('timeout')
      socket.removeAllListeners('error')
      socket.removeAllListeners('end')
    }

    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      if (!result?.ok) {
        socket.destroy()
      }
      resolve(result)
    }

    socket.setTimeout(timeoutMs)

    socket.on('connect', () => {
      const connectRequest = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        'Proxy-Connection: Keep-Alive',
        '',
        '',
      ].join('\r\n')
      socket.write(connectRequest)
    })

    socket.on('data', (data) => {
      responseBuffer += String(data || '')
      if (!responseBuffer.includes('\r\n\r\n')) return

      const statusLine = String(responseBuffer.split('\r\n')[0] || '').trim()
      const statusCode = parseHttpStatusCode(statusLine)

      if (statusCode >= 200 && statusCode < 300) {
        socket.setTimeout(0)
        finish({
          ok: true,
          socket,
          statusCode,
          statusLine,
        })
        return
      }

      finish({
        ok: false,
        statusCode,
        statusLine,
        error: `CONNECT rejected: ${statusLine || 'unknown response'}`,
      })
    })

    socket.on('timeout', () => {
      finish({
        ok: false,
        error: `CONNECT timeout after ${timeoutMs}ms`,
      })
    })

    socket.on('error', (error) => {
      finish({
        ok: false,
        error: `CONNECT socket error: ${error.message}`,
      })
    })

    socket.on('end', () => {
      finish({
        ok: false,
        error: 'CONNECT socket ended before handshake response',
      })
    })
  })
}

async function sendHttpRequestOverSocket(
  socket,
  {
    hostHeader,
    requestTarget = '/',
    method = 'GET',
    timeoutMs = 12000,
  } = {}
) {
  if (!socket) {
    return { ok: false, error: 'Missing socket for HTTP request' }
  }

  return await new Promise((resolve) => {
    let settled = false
    const chunks = []
    let totalBytes = 0
    const MAX_CAPTURE_BYTES = 256 * 1024

    const cleanup = () => {
      socket.removeAllListeners('data')
      socket.removeAllListeners('timeout')
      socket.removeAllListeners('error')
      socket.removeAllListeners('end')
      socket.removeAllListeners('close')
    }

    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      resolve(result)
    }

    socket.setTimeout(timeoutMs)

    socket.on('data', (chunk) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''))
      totalBytes += data.length
      if (totalBytes <= MAX_CAPTURE_BYTES) {
        chunks.push(data)
      }
    })

    socket.on('timeout', () => {
      finish({
        ok: false,
        error: `HTTP request timeout after ${timeoutMs}ms`,
      })
    })

    socket.on('error', (error) => {
      finish({
        ok: false,
        error: `HTTP request socket error: ${error.message}`,
      })
    })

    socket.on('end', () => {
      const raw = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)
      const parsed = parseHttpResponse(raw)
      finish({
        ok: parsed.statusCode >= 200 && parsed.statusCode < 400,
        statusCode: parsed.statusCode,
        statusLine: parsed.statusLine,
        bodyPreview: parsed.bodyPreview,
        bytesRead: parsed.bytesRead,
      })
    })

    const requestLines = [
      `${String(method || 'GET').toUpperCase()} ${requestTarget || '/'} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'User-Agent: EVAI-Tunnel-Test/1.0',
      'Accept: */*',
      'Connection: close',
      '',
      '',
    ]
    socket.write(requestLines.join('\r\n'))
  })
}

async function requestTargetViaProxy(
  proxyUrl,
  targetUrl,
  { timeoutMs = 12000, method = 'GET' } = {}
) {
  let parsedTarget
  try {
    parsedTarget = new URL(String(targetUrl || '').trim())
  } catch {
    return { ok: false, error: `Invalid target URL: ${targetUrl}` }
  }

  if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
    return {
      ok: false,
      error: `Unsupported target protocol: ${parsedTarget.protocol}`,
    }
  }

  const targetHost = String(parsedTarget.hostname || '').trim()
  const targetPort = Number(
    parsedTarget.port || (parsedTarget.protocol === 'https:' ? 443 : 80)
  )
  const requestTarget = `${parsedTarget.pathname || '/'}${parsedTarget.search || ''}`
  const hostHeader = parsedTarget.host || targetHost
  const requestMethod = normalizeHttpMethod(method, 'GET')

  const tunnelResult = await establishHttpConnectTunnel(proxyUrl, {
    targetHost,
    targetPort,
    timeoutMs,
  })
  if (!tunnelResult.ok || !tunnelResult.socket) {
    return {
      ok: false,
      error: tunnelResult.error || 'Failed to establish proxy CONNECT tunnel',
      connectStatusCode: tunnelResult.statusCode || 0,
      connectStatusLine: tunnelResult.statusLine || '',
    }
  }

  let requestSocket = tunnelResult.socket
  if (parsedTarget.protocol === 'https:') {
    requestSocket = await new Promise((resolve, reject) => {
      const secureSocket = tls.connect({
        socket: tunnelResult.socket,
        servername: targetHost,
        rejectUnauthorized: true,
      })

      const onError = (error) => {
        secureSocket.destroy()
        reject(error)
      }

      secureSocket.setTimeout(timeoutMs)
      secureSocket.once('secureConnect', () => {
        secureSocket.setTimeout(0)
        secureSocket.removeListener('error', onError)
        resolve(secureSocket)
      })
      secureSocket.once('timeout', () => onError(new Error('TLS handshake timeout')))
      secureSocket.once('error', onError)
    }).catch((error) => {
      return { __tlsError: error instanceof Error ? error.message : String(error) }
    })

    if (requestSocket && requestSocket.__tlsError) {
      return {
        ok: false,
        error: `TLS handshake failed: ${requestSocket.__tlsError}`,
      }
    }
  }

  const requestResult = await sendHttpRequestOverSocket(requestSocket, {
    hostHeader,
    requestTarget,
    method: requestMethod,
    timeoutMs,
  })

  return {
    ...requestResult,
    targetUrl: parsedTarget.toString(),
  }
}

async function runCurlCommandWithCandidates(args, { timeoutMs = 15000 } = {}) {
  const commandCandidates =
    process.platform === 'win32' ? ['curl.exe', 'curl'] : ['curl']

  for (const command of commandCandidates) {
    const result = await new Promise((resolve) => {
      let settled = false
      let timedOut = false
      const stdoutChunks = []
      const stderrChunks = []

      const finish = (payload) => {
        if (settled) return
        settled = true
        resolve(payload)
      }

      const child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      })

      const timeout = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, 600)
      }, Math.max(1000, Number(timeoutMs) || 15000))

      child.stdout.on('data', (chunk) => {
        stdoutChunks.push(Buffer.from(chunk))
      })
      child.stderr.on('data', (chunk) => {
        stderrChunks.push(Buffer.from(chunk))
      })

      child.on('error', (error) => {
        clearTimeout(timeout)
        finish({
          ok: false,
          code: -1,
          signal: '',
          timedOut,
          error,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        })
      })

      child.on('close', (code, signal) => {
        clearTimeout(timeout)
        finish({
          ok: !timedOut && code === 0,
          code: Number.isFinite(code) ? code : -1,
          signal: signal || '',
          timedOut,
          error: null,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        })
      })
    })

    if (result?.error?.code === 'ENOENT') {
      continue
    }

    return {
      ...result,
      command,
      notFound: false,
    }
  }

  return {
    ok: false,
    code: -1,
    signal: '',
    timedOut: false,
    error: null,
    stdout: '',
    stderr: 'curl executable not found',
    command: '',
    notFound: true,
  }
}

async function requestTargetViaProxyWithCurl(
  proxyUrl,
  targetUrl,
  { timeoutMs = 12000, method = 'GET' } = {}
) {
  const normalizedTarget = String(targetUrl || '').trim()
  const normalizedProxy = String(proxyUrl || '').trim()
  const requestMethod = normalizeHttpMethod(method, 'GET')
  if (!normalizedTarget) {
    return { ok: false, error: 'Invalid target URL for curl fallback' }
  }
  if (!normalizedProxy) {
    return { ok: false, error: 'Invalid proxy URL for curl fallback' }
  }

  const timeoutMsNumber = Number(timeoutMs)
  const timeoutSeconds = Math.max(
    5,
    Math.ceil(
      (Number.isFinite(timeoutMsNumber) && timeoutMsNumber > 0
        ? timeoutMsNumber
        : 12000) / 1000
    )
  )
  const marker = '__EVAI_CURL_STATUS__:'
  const args = [
    '--silent',
    '--show-error',
    '--location',
    '--noproxy',
    '',
    '--proxy',
    normalizedProxy,
    '--request',
    requestMethod,
    '--connect-timeout',
    String(Math.min(timeoutSeconds, 10)),
    '--max-time',
    String(timeoutSeconds),
    '--write-out',
    `\n${marker}%{http_version} %{http_code}`,
    normalizedTarget,
  ]

  const runResult = await runCurlCommandWithCandidates(args, {
    timeoutMs: timeoutSeconds * 1000 + 2000,
  })

  if (runResult.notFound) {
    return {
      ok: false,
      unsupported: true,
      error: 'curl executable not found for fallback test',
    }
  }

  if (runResult.timedOut) {
    return {
      ok: false,
      error: `curl fallback timeout after ${timeoutSeconds}s`,
    }
  }

  const stdoutText = String(runResult.stdout || '')
  const stderrText = String(runResult.stderr || '').trim()
  const markerIndex = stdoutText.lastIndexOf(marker)
  const responseBody = markerIndex >= 0 ? stdoutText.slice(0, markerIndex) : stdoutText
  const bodyPreview = responseBody.replace(/\s+/g, ' ').trim().slice(0, 1024)
  const bytesRead = Buffer.byteLength(responseBody || '', 'utf8')

  let statusCode = 0
  let statusLine = ''
  if (markerIndex >= 0) {
    const statusText = stdoutText.slice(markerIndex + marker.length).trim()
    const [httpVersionRaw = '', codeRaw = ''] = statusText.split(/\s+/)
    const parsedCode = Number(codeRaw)
    statusCode = Number.isFinite(parsedCode) ? parsedCode : 0
    if (statusCode) {
      const normalizedVersion = String(httpVersionRaw || '1.1').replace(/^HTTP\//i, '')
      statusLine = `HTTP/${normalizedVersion} ${statusCode}`
    }
  }

  if (runResult.code === 0 && statusCode >= 200 && statusCode < 400) {
    return {
      ok: true,
      statusCode,
      statusLine,
      bodyPreview,
      bytesRead,
      targetUrl: normalizedTarget,
      via: 'curl',
    }
  }

  const errorParts = []
  if (stderrText) errorParts.push(stderrText)
  if (statusCode) errorParts.push(`HTTP ${statusCode}`)
  if (!errorParts.length) errorParts.push(`curl exited with code ${runResult.code}`)

  return {
    ok: false,
    statusCode,
    statusLine,
    bodyPreview,
    bytesRead,
    targetUrl: normalizedTarget,
    error: errorParts.join(' | '),
    via: 'curl',
  }
}

async function requestTargetViaProxyFastRace(
  proxyUrl,
  targetUrl,
  { timeoutMs = 12000, method = 'GET' } = {}
) {
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 12000

  const nodePromise = requestTargetViaProxy(proxyUrl, targetUrl, {
    timeoutMs: normalizedTimeoutMs,
    method,
  }).then((result) => ({ ...result, via: 'node' }))

  const curlPromise = requestTargetViaProxyWithCurl(proxyUrl, targetUrl, {
    timeoutMs: normalizedTimeoutMs,
    method,
  })

  return await new Promise((resolve) => {
    let settled = false
    let nodeResult = null
    let curlResult = null

    const normalizeError = (reason, via) => ({
      ok: false,
      via,
      error:
        reason instanceof Error
          ? reason.message
          : String(reason || `${via} request failed`),
    })

    const maybeResolveFailure = () => {
      if (settled) return
      if (!nodeResult || !curlResult) return

      settled = true
      if (!curlResult.unsupported) {
        const primaryError = nodeResult.error || nodeResult.statusLine || '未返回具体错误原因'
        const fallbackError =
          curlResult.error || curlResult.statusLine || '未返回具体错误原因'
        resolve({
          ...nodeResult,
          error: `${primaryError}; curl fallback: ${fallbackError}`,
          fromFallback: false,
        })
        return
      }

      resolve({ ...nodeResult, fromFallback: false })
    }

    nodePromise
      .then((result) => {
        if (settled) return
        if (result.ok) {
          settled = true
          resolve({ ...result, fromFallback: false })
          return
        }
        nodeResult = result
        maybeResolveFailure()
      })
      .catch((error) => {
        if (settled) return
        nodeResult = normalizeError(error, 'node')
        maybeResolveFailure()
      })

    curlPromise
      .then((result) => {
        if (settled) return
        if (result.ok) {
          settled = true
          resolve({ ...result, fromFallback: true })
          return
        }
        curlResult = result
        maybeResolveFailure()
      })
      .catch((error) => {
        if (settled) return
        curlResult = normalizeError(error, 'curl')
        maybeResolveFailure()
      })
  })
}

async function ensureComfyUITunnelProxyForRequest({
  rawTunnelEndpoint = '',
  autoStartTunnel = true,
} = {}) {
  const hasLiveProcess = isProcessAlive(comfyUITunnelProcess)
  const currentProxyUrl = comfyUITunnelProxyUrl
  if (hasLiveProcess && currentProxyUrl) {
    const reachable = await isComfyUITunnelProxyReachable(currentProxyUrl)
    if (reachable) {
      return { success: true, proxyUrl: currentProxyUrl, started: false }
    }

    emitComfyUILog({
      level: 'error',
      stream: 'status',
      message: `[ComfyUITunnel] Existing proxy is not reachable: ${currentProxyUrl}, restarting...`,
    })
  }

  if (!autoStartTunnel) {
    return {
      success: false,
      proxyUrl: '',
      message: 'Tunnel proxy is not running. Start ComfyUI or enable autoStartTunnel.',
    }
  }

  const tunnelStartResult = await startComfyUITunnelProxy(rawTunnelEndpoint)
  if (!tunnelStartResult.success || !tunnelStartResult.proxyUrl) {
    return {
      success: false,
      proxyUrl: '',
      message: `Failed to start tunnel for test: ${tunnelStartResult.message}`,
    }
  }

  return {
    success: true,
    proxyUrl: tunnelStartResult.proxyUrl,
    started: true,
  }
}

async function testComfyUITunnel(options = {}) {
  try {
    await refreshComfyUITunnelRuntimeConfig({ emitLog: false })
  } catch (error) {
    return {
      success: false,
      message: `Tunnel config unavailable: ${error.message || String(error)}`,
    }
  }

  const rawTargetUrl = String(options?.targetUrl || '').trim()
  const targetUrl =
    rawTargetUrl ||
    'https://raw.githubusercontent.com/ltdrdata/ComfyUI-Manager/main/model-list.json'
  const rawTunnelEndpoint = normalizeComfyUITunnelEndpointInput(
    options?.tunnelEndpoint
  )
  const timeoutMs = Number(options?.timeoutMs || 12000)
  const autoStartTunnel = options?.autoStartTunnel !== false
  const method = normalizeHttpMethod(options?.method, 'HEAD')

  if (!targetUrl) {
    return { success: false, message: 'Target URL is empty' }
  }

  const ensuredProxy = await ensureComfyUITunnelProxyForRequest({
    rawTunnelEndpoint,
    autoStartTunnel,
  })
  if (!ensuredProxy.success || !ensuredProxy.proxyUrl) {
    return {
      success: false,
      message: ensuredProxy.message || 'Tunnel proxy unavailable',
    }
  }
  const proxyUrl = ensuredProxy.proxyUrl

  emitComfyUILog({
    level: 'info',
    stream: 'status',
    message: `Running real tunnel request test: ${method} ${targetUrl} via ${proxyUrl}`,
  })

  const normalizedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 12000
  const testStartedAt = Date.now()
  const result = await requestTargetViaProxyFastRace(proxyUrl, targetUrl, {
    timeoutMs: normalizedTimeoutMs,
    method,
  })
  const durationMs = Date.now() - testStartedAt
  recordComfyUITunnelTestMetric({
    targetUrl,
    method,
    timeoutMs: normalizedTimeoutMs,
    durationMs,
    result,
  })
  const usedCurlFallback = result.ok && result.via === 'curl'

  if (result.ok) {
    if (usedCurlFallback) {
      emitComfyUILog({
        level: 'info',
        stream: 'status',
        message: `Tunnel test recovered by curl fallback: ${targetUrl} (${result.statusLine || result.statusCode})`,
      })
    }

    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `Tunnel real request success: ${targetUrl} (${result.statusLine || result.statusCode})${usedCurlFallback ? ' [curl fallback]' : ''
        }`,
    })
    return {
      success: true,
      proxyUrl,
      targetUrl,
      statusCode: result.statusCode || 0,
      statusLine: result.statusLine || '',
      bodyPreview: result.bodyPreview || '',
      bytesRead: result.bytesRead || 0,
      message: `Request succeeded via tunnel: ${result.statusLine || result.statusCode || 'HTTP ok'
        }${usedCurlFallback ? ' (curl fallback)' : ''}`,
    }
  }

  emitComfyUILog({
    level: 'error',
    stream: 'status',
    message: `Tunnel real request failed: ${targetUrl} (${result.error || result.statusLine || '未返回具体错误原因'})`,
  })
  return {
    success: false,
    proxyUrl,
    targetUrl,
    statusCode: result.statusCode || 0,
    statusLine: result.statusLine || '',
    bodyPreview: result.bodyPreview || '',
    bytesRead: result.bytesRead || 0,
    message: result.error || result.statusLine || 'Tunnel request failed',
  }
}

async function startComfyUIDomainRoutingProxyRuntime() {
  if (comfyUIDomainRoutingProxyStartPromise) {
    return await comfyUIDomainRoutingProxyStartPromise
  }

  const startPromise = (async () => {
    if (comfyUIDomainRoutingProxy?.server?.listening && comfyUIDomainRoutingProxyUrl) {
      return {
        success: true,
        proxyUrl: comfyUIDomainRoutingProxyUrl,
        message: 'ComfyUI domain routing proxy is already running',
      }
    }

    const runtime = await startComfyUIDomainRoutingProxy({
      host: COMFYUI_TUNNEL_HOST,
      getTunnelHosts: () => COMFYUI_TUNNEL_WHITELIST,
      getUpstreamProxyUrl: () => comfyUITunnelProxyUrl,
      onLog: ({ level = 'error', message = '' } = {}) => {
        if (!message) return
        emitComfyUILog({
          level,
          stream: 'status',
          message: `[ComfyUIProxyRouter] ${message}`,
        })
      },
    })

    runtime.server.on('close', () => {
      clearComfyUIDomainRoutingProxyRefIfSame(runtime)
    })

    setComfyUIDomainRoutingProxyRef(runtime, runtime.proxyUrl)
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `ComfyUI domain routing proxy ready at ${runtime.proxyUrl}`,
    })
    return {
      success: true,
      proxyUrl: runtime.proxyUrl,
      message: 'ComfyUI domain routing proxy started',
    }
  })()

  comfyUIDomainRoutingProxyStartPromise = startPromise.finally(() => {
    comfyUIDomainRoutingProxyStartPromise = null
  })

  return await comfyUIDomainRoutingProxyStartPromise
}

async function stopComfyUIDomainRoutingProxyRuntime() {
  const targetRuntime = comfyUIDomainRoutingProxy
  if (!targetRuntime) {
    return {
      success: true,
      stopped: false,
      message: 'ComfyUI domain routing proxy is not running',
    }
  }

  try {
    const stopResult = await stopComfyUIDomainRoutingProxy(targetRuntime)
    if (stopResult.success) clearComfyUIDomainRoutingProxyRefIfSame(targetRuntime)
    if (stopResult.success && stopResult.stopped) {
      emitComfyUILog({
        level: 'info',
        stream: 'status',
        message: 'ComfyUI domain routing proxy stopped',
      })
    }
    return stopResult
  } catch (error) {
    return {
      success: false,
      stopped: false,
      message: `Failed to stop ComfyUI domain routing proxy: ${error.message}`,
    }
  }
}

async function stopComfyUITunnelProxy(options = {}) {
  const intentionalStop = options?.intentional !== false
  const stopRoutingProxy = options?.stopRoutingProxy !== false
  let routingProxyStopResult = null
  try {
    if (intentionalStop) {
      comfyUITunnelStopIntent = true
      resetComfyUITunnelAutoHealState()
    }

    if (stopRoutingProxy) {
      routingProxyStopResult = await stopComfyUIDomainRoutingProxyRuntime()
    }

    if (!isProcessAlive(comfyUITunnelProcess)) {
      setComfyUITunnelProcessRef(null)
      if (routingProxyStopResult && !routingProxyStopResult.success) {
        return {
          success: false,
          stopped: false,
          message: `ComfyUI tunnel is not running, but routing proxy cleanup failed: ${routingProxyStopResult.message}`,
        }
      }
      return {
        success: true,
        stopped: Boolean(routingProxyStopResult?.stopped),
        message: 'ComfyUI tunnel is not running',
      }
    }

    const targetProcess = comfyUITunnelProcess
    await terminateProcessTree(targetProcess)

    clearComfyUITunnelProcessRefIfSame(targetProcess)
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: 'ComfyUI tunnel proxy stopped',
    })
    if (routingProxyStopResult && !routingProxyStopResult.success) {
      return {
        success: false,
        stopped: true,
        message: `ComfyUI tunnel proxy stopped, but routing proxy cleanup failed: ${routingProxyStopResult.message}`,
      }
    }
    return { success: true, stopped: true, message: 'ComfyUI tunnel proxy stopped' }
  } catch (error) {
    return {
      success: false,
      stopped: false,
      message: `Failed to stop ComfyUI tunnel proxy: ${error.message}`,
    }
  }
}

async function startComfyUITunnelProxy(rawTunnelEndpointOverride = '') {
  if (comfyUITunnelStartPromise) {
    return await comfyUITunnelStartPromise
  }

  const startPromise = (async () => {
    if (isProcessAlive(comfyUITunnelProcess) && comfyUITunnelProxyUrl) {
      const reachable = await isComfyUITunnelProxyReachable(comfyUITunnelProxyUrl)
      if (reachable) {
        return {
          success: true,
          proxyUrl: comfyUITunnelProxyUrl,
          message: 'ComfyUI tunnel proxy is already running',
        }
      }

      emitComfyUILog({
        level: 'error',
        stream: 'status',
        message: `[ComfyUITunnel] existing proxy ${comfyUITunnelProxyUrl} is unreachable, restarting`,
      })
      await stopComfyUITunnelProxy({ intentional: true, stopRoutingProxy: false })
    }

    if (process.platform !== 'win32') {
      return {
        success: false,
        proxyUrl: '',
        message: 'ComfyUI tunnel proxy currently supports Windows gost.exe only',
      }
    }

    const gostExecutablePath = getGostExecutablePath()
    if (!gostExecutablePath) {
      return {
        success: false,
        proxyUrl: '',
        message: 'ComfyUI 网络代理组件未找到，请重新安装或修复应用文件',
      }
    }

    const tunnelEndpoint = resolveComfyUITunnelEndpoint(rawTunnelEndpointOverride)
    comfyUITunnelLastEndpoint = tunnelEndpoint
    const forwardAddressBase = normalizeComfyUITunnelForwardAddress(tunnelEndpoint)
    if (!forwardAddressBase) {
      return {
        success: false,
        proxyUrl: '',
        message: `Invalid ComfyUI tunnel endpoint: ${sanitizeTunnelAddressForLog(tunnelEndpoint)}`,
      }
    }

    const endpointPreflight = await preflightComfyUITunnelEndpoint(tunnelEndpoint)
    emitComfyUILog({
      level: endpointPreflight.ok ? 'info' : 'error',
      stream: 'status',
      message: endpointPreflight.message,
    })
    if (!endpointPreflight.ok && endpointPreflight.status === 404) {
      return {
        success: false,
        proxyUrl: '',
        message: endpointPreflight.message,
      }
    }

    let portSelection
    try {
      portSelection = await resolveComfyUITunnelLocalPort()
    } catch (error) {
      return {
        success: false,
        proxyUrl: '',
        message: `Failed to allocate local tunnel port: ${error.message}`,
      }
    }

    const localPort = portSelection.port
    const listenAddress = `http://${COMFYUI_TUNNEL_HOST}:${localPort}`
    const forwardAddress = forwardAddressBase
    const args = ['-L', listenAddress, '-F', forwardAddress]

    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `Starting ComfyUI tunnel proxy on ${listenAddress} (${portSelection.source}), target ${sanitizeTunnelAddressForLog(
        forwardAddressBase
      )}`,
    })
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `ComfyUI tunnel whitelist domains: ${COMFYUI_TUNNEL_WHITELIST.join(', ')}`,
    })
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message:
        COMFYUI_TUNNEL_ENABLE_BYPASS_QUERY && COMFYUI_TUNNEL_WHITELIST.length
          ? 'ComfyUI tunnel bypass-query mode: ignored (routing handled by local domain router)'
          : 'ComfyUI tunnel bypass-query mode: disabled (routing handled by local domain router)',
    })

    comfyUITunnelStopIntent = false
    clearComfyUITunnelAutoHealTimer()
    comfyUITunnelLastKnownPort = localPort

    const tunnelProcess = spawn(gostExecutablePath, args, {
      cwd: path.dirname(gostExecutablePath),
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    })

    const localProxyUrl = `http://${COMFYUI_TUNNEL_HOST}:${localPort}`
    setComfyUITunnelProcessRef(tunnelProcess, localProxyUrl)

    const handleUnexpectedTunnelStop = (reason) => {
      clearComfyUITunnelProcessRefIfSame(tunnelProcess)

      if (comfyUITunnelStopIntent) {
        return
      }

      scheduleComfyUITunnelAutoHeal(reason)
    }

    tunnelProcess.stdout.on('data', (data) => {
      const output = String(data || '').trim()
      if (!output) return
      if (shouldSuppressComfyUITunnelLine(output, 'info')) return
      emitComfyUILog({
        level: 'info',
        stream: 'status',
        message: `[ComfyUITunnel] ${output}`,
      })
    })

    tunnelProcess.stderr.on('data', (data) => {
      const output = String(data || '').trim()
      if (!output) return
      output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .forEach((line) => {
          const level = getComfyUITunnelLogLevel(line)
          if (shouldSuppressComfyUITunnelLine(line, level)) return
          emitComfyUILog({
            level,
            stream: 'status',
            message: `[ComfyUITunnel] ${line}`,
          })
        })
    })

    tunnelProcess.on('exit', (code, signal) => {
      emitComfyUILog({
        level: code === 0 ? 'info' : 'error',
        stream: 'status',
        message: `ComfyUI tunnel exited with code ${code}, signal ${signal}`,
      })
      handleUnexpectedTunnelStop(`exit code=${code ?? 'unknown'} signal=${signal || 'none'}`)
    })

    tunnelProcess.on('error', (error) => {
      emitComfyUILog({
        level: 'error',
        stream: 'status',
        message: `ComfyUI tunnel error: ${error.message}`,
      })
      handleUnexpectedTunnelStop(`process error: ${error.message}`)
    })

    const readyResult = await waitForComfyUITunnelReady({
      host: COMFYUI_TUNNEL_HOST,
      port: localPort,
      processRef: tunnelProcess,
    })
    if (!readyResult.ok) {
      await stopComfyUITunnelProxy({ intentional: false, stopRoutingProxy: false })
      return {
        success: false,
        proxyUrl: '',
        message: readyResult.error,
      }
    }

    comfyUITunnelAutoHealAttempt = 0
    comfyUITunnelAutoHealInProgress = false
    clearComfyUITunnelAutoHealTimer()

    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `ComfyUI tunnel proxy is ready at ${localProxyUrl}`,
    })

    return {
      success: true,
      proxyUrl: localProxyUrl,
      message: 'ComfyUI tunnel proxy started',
    }
  })()

  comfyUITunnelStartPromise = startPromise
  try {
    return await startPromise
  } finally {
    if (comfyUITunnelStartPromise === startPromise) {
      comfyUITunnelStartPromise = null
    }
  }
}

function emitComfyUILog(payload = {}) {
  const message = String(payload?.message || '').trim()
  if (!message) return

  comfyUILogEmitter.emit(COMFYUI_LOG_EVENT, {
    ts: Date.now(),
    level: payload?.level || 'info',
    stream: payload?.stream || 'status',
    message,
  })
}

function onComfyUILog(listener) {
  if (typeof listener !== 'function') {
    return () => { }
  }

  comfyUILogEmitter.on(COMFYUI_LOG_EVENT, listener)
  return () => {
    comfyUILogEmitter.off(COMFYUI_LOG_EVENT, listener)
  }
}

function getComfyUITunnelLogLevel(line) {
  const text = String(line || '').toLowerCase()
  if (!text) return 'info'

  const errorPatterns = [
    ' failed',
    ' error',
    ' timeout',
    'unauthorized',
    'status 2',
    'no node available',
    'bad handshake',
    'connection refused',
    'listen tcp',
    'address already in use',
    'panic:',
    'fatal',
    'status 5',
  ]

  return errorPatterns.some((pattern) => text.includes(pattern))
    ? 'error'
    : 'info'
}

function shouldSuppressComfyUITunnelLine(line, level = 'info') {
  if (COMFYUI_TUNNEL_VERBOSE_LOG) return false
  if (String(level || '').toLowerCase() === 'error') return false

  const text = String(line || '')
  if (!text) return false

  // gost per-connection traces are too noisy for end users.
  if (/\bhttp\.go:(162|257|308|310):/i.test(text)) {
    return true
  }

  return false
}

// Setup cleanup handlers for main process exit
if (!isWorkerProcess) {
  const setupCleanupHandlers = () => {
    const cleanup = async () => {
      if (
        isProcessAlive(comfyUIProcess) ||
        hasManagedComfyUILease() ||
        readComfyUIManagedSession()
      ) {
        console.log('🦄 Main process exiting, cleaning up ComfyUI process...')
        await stopComfyUIProcess()
        return
      }

      if (isProcessAlive(comfyUITunnelProcess)) {
        console.log('🦄 Main process exiting, cleaning up ComfyUI tunnel proxy...')
        await stopComfyUITunnelProxy()
      }
    }

    // Handle different exit scenarios
    process.on('exit', cleanup)
    process.on('SIGINT', cleanup)
    process.on('SIGTERM', cleanup)
    process.on('uncaughtException', cleanup)

  }

  // Setup cleanup handlers when this module is loaded
  setupCleanupHandlers()
}

/**
 * Get user data directory
 * @returns {string} - User data directory path
 */
function getUserDataDir() {
  if (isWorkerProcess) {
    // In worker process, use environment variable
    return process.env.USER_DATA_DIR
  } else {
    // In main process, use app.getPath
    return app.getPath('userData')
  }
}

function getActiveManagedEnvironmentStartOptions({ validate = false } = {}) {
  const userDataDir = getUserDataDir()
  if (!userDataDir) return null
  try {
    const { ComfyUIEnvironmentManager } = require('./comfyUIEnvironmentManager')
    const manager = new ComfyUIEnvironmentManager({ userDataDir })
    return validate ? manager.validateActiveEnvironment() : manager.getActiveStartOptions()
  } catch (error) {
    if (error?.code === 'NOT_FOUND') return null
    throw error
  }
}

function normalizePathForMatch(value) {
  return String(value || '')
    .trim()
    .replace(/\//g, '\\')
    .toLowerCase()
}

function getComfyUIProcessLeasePath() {
  const userDataDir = getUserDataDir()
  if (!userDataDir) return ''
  return path.join(userDataDir, 'comfyui-environments', 'process-lease.json')
}

function readComfyUIProcessLease() {
  if (comfyUIManagedLeaseCache) {
    return { ...comfyUIManagedLeaseCache }
  }

  const leasePath = getComfyUIProcessLeasePath()
  if (!leasePath || !fs.existsSync(leasePath)) {
    return null
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(leasePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object') {
      return null
    }

    comfyUIManagedLeaseCache = parsed
    return { ...parsed }
  } catch {
    return null
  }
}

function writeComfyUIProcessLease(lease) {
  const leasePath = getComfyUIProcessLeasePath()
  if (!leasePath) return null

  const nextLease = {
    version: COMFYUI_PROCESS_LEASE_VERSION,
    owner: 'app',
    mode: 'local-managed',
    apiUrl: normalizeComfyUIApiUrl(lease?.apiUrl, COMFYUI_DEFAULT_LOCAL_API_URL),
    port: Number(lease?.port) || extractPortFromApiUrl(lease?.apiUrl, COMFYUI_DEFAULT_LOCAL_PORT),
    pid: Number(lease?.pid) || null,
    scriptPath: String(lease?.scriptPath || '').trim(),
    scriptHint: String(lease?.scriptHint || COMFYUI_MANAGED_SCRIPT_HINT).trim(),
    usingCmdWrapper: lease?.usingCmdWrapper === true,
    startedAt: Number(lease?.startedAt) || Date.now(),
    updatedAt: Date.now(),
  }

  try {
    ensureDirectorySync(path.dirname(leasePath))
    fs.writeFileSync(leasePath, JSON.stringify(nextLease, null, 2), 'utf8')
    comfyUIManagedLeaseCache = nextLease
    return { ...nextLease }
  } catch {
    return null
  }
}

function clearComfyUIProcessLease() {
  const leasePath = getComfyUIProcessLeasePath()
  comfyUIManagedLeaseCache = null
  if (!leasePath) return

  try {
    if (fs.existsSync(leasePath)) {
      fs.unlinkSync(leasePath)
    }
  } catch {
    // ignore
  }
}

function hasManagedComfyUILease() {
  return !!readComfyUIProcessLease()
}

function setComfyUIManagedSession(session) {
  if (!session || typeof session !== 'object') {
    comfyUIManagedSession = null
    return null
  }

  const nextSession = {
    owner: 'app',
    mode: 'local-managed',
    apiUrl: normalizeComfyUIApiUrl(session.apiUrl, COMFYUI_DEFAULT_LOCAL_API_URL),
    port: Number(session.port) || extractPortFromApiUrl(session.apiUrl, COMFYUI_DEFAULT_LOCAL_PORT),
    pid: Number(session.pid) || null,
    scriptPath: String(session.scriptPath || '').trim(),
    scriptHint: getManagedComfyUIScriptHint(session),
    usingCmdWrapper: session.usingCmdWrapper === true,
    startedAt: Number(session.startedAt) || Date.now(),
    updatedAt: Date.now(),
  }

  comfyUIManagedSession = nextSession
  return { ...nextSession }
}

function readComfyUIManagedSession() {
  return comfyUIManagedSession ? { ...comfyUIManagedSession } : null
}

function clearComfyUIManagedSession() {
  comfyUIManagedSession = null
}

function getComfyUIStartCapability() {
  return Boolean(getActiveManagedEnvironmentStartOptions({ validate: true }))
}

function getManagedComfyUIScriptHint(leaseOrParsedCommand = {}) {
  const explicitHint = String(leaseOrParsedCommand?.scriptHint || '').trim()
  if (explicitHint) return explicitHint

  const mainScriptPath = String(leaseOrParsedCommand?.mainScriptPath || '').trim()
  if (mainScriptPath) return mainScriptPath

  return COMFYUI_MANAGED_SCRIPT_HINT
}

function getConfiguredManagedScriptHints(options = {}) {
  const hints = new Set()
  try {
    const active = getActiveManagedEnvironmentStartOptions()
    if (active?.batPath) {
      const parsed = parseBatFile(active.batPath)
      const hint = getManagedComfyUIScriptHint(parsed || { mainScriptPath: active.mainPath })
      if (hint) hints.add(normalizePathForMatch(hint))
      if (parsed?.pythonPath) hints.add(normalizePathForMatch(parsed.pythonPath))
      else if (active.pythonPath) hints.add(normalizePathForMatch(active.pythonPath))
    }
  } catch {
    // A missing or broken registry yields no managed process hint.
  }

  return Array.from(hints).filter(Boolean)
}

function isComfyUICommandLineMatch(commandLine, scriptHint) {
  const normalizedCommandLine = normalizePathForMatch(commandLine)
  if (!normalizedCommandLine) return false

  const normalizedHint = normalizePathForMatch(scriptHint)
  return Boolean(normalizedHint && normalizedHint !== normalizePathForMatch(COMFYUI_MANAGED_SCRIPT_HINT) && normalizedCommandLine.includes(normalizedHint))
}

function isComfyUICommandLineMatchAnyHint(commandLine, scriptHints = []) {
  const normalizedCommandLine = normalizePathForMatch(commandLine)
  if (!normalizedCommandLine) return false

  for (const hint of scriptHints) {
    const normalizedHint = normalizePathForMatch(hint)
    if (normalizedHint && normalizedHint !== normalizePathForMatch(COMFYUI_MANAGED_SCRIPT_HINT) && normalizedCommandLine.includes(normalizedHint)) {
      return true
    }
  }

  return false
}

function runCommandCapture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    })

    let stdout = ''
    let stderr = ''

    child.stdout?.on('data', (data) => {
      stdout += data.toString()
    })
    child.stderr?.on('data', (data) => {
      stderr += data.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({
        code: Number.isInteger(code) ? code : 0,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      })
    })
  })
}

async function findPidListeningOnPort(port) {
  if (!Number.isInteger(port) || port <= 0) return null

  if (process.platform === 'win32') {
    const command = [
      '$conn = Get-NetTCPConnection -State Listen -LocalPort',
      String(port),
      '-ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess;',
      'if ($conn) { Write-Output $conn }',
    ].join(' ')

    try {
      const result = await runCommandCapture(
        'powershell.exe',
        ['-NoProfile', '-Command', command],
        { shell: false }
      )
      const parsedPid = Number.parseInt(String(result.stdout || '').trim(), 10)
      return Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null
    } catch {
      return null
    }
  }

  return null
}

async function getWindowsProcessCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return ''
  if (process.platform !== 'win32') return ''

  const command = [
    `$process = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue;`,
    'if ($process) { Write-Output $process.CommandLine }',
  ].join(' ')

  try {
    const result = await runCommandCapture(
      'powershell.exe',
      ['-NoProfile', '-Command', command],
      { shell: false }
    )
    return String(result.stdout || '').trim()
  } catch {
    return ''
  }
}
const managedRecoveryPrimitives = createComfyUIManagedRecoveryPrimitives({
  readComfyUIProcessLease,
  readComfyUIManagedSession,
  writeComfyUIProcessLease,
  setComfyUIManagedSession,
  setProcessRef: setComfyUIProcessRef,
  extractPortFromApiUrl,
  findPidListeningOnPort,
  getWindowsProcessCommandLine,
  isComfyUICommandLineMatch,
  getManagedComfyUIScriptHint,
  delay,
  recoveryAttempts: COMFYUI_MANAGED_RECOVERY_ATTEMPTS,
  recoveryIntervalMs: COMFYUI_MANAGED_RECOVERY_INTERVAL_MS,
})
const {
  isRecoveredComfyUIProcessRef,
  isAlivePid,
  recoverManagedComfyUIProcess,
  recoverManagedComfyUIProcessWithRetry,
  recoverManagedComfyUIProcessFromSession,
  recoverManagedComfyUIProcessFromSessionWithRetry,
} = managedRecoveryPrimitives

const runtimeResolver = createComfyUIRuntimeResolver({
  isProcessAlive,
  getProcessRef: () => comfyUIProcess,
  getProcessPid: () => comfyUIProcessPid,
  isRecoveredComfyUIProcessRef,
  isAlivePid,
  clearProcessRef: () => setComfyUIProcessRef(null),
  readComfyUIProcessLease,
  recoverManagedComfyUIProcess,
  clearComfyUIProcessLease,
  readComfyUIManagedSession,
  recoverManagedComfyUIProcessFromSession,
  buildComfyUIProcessStatusResponse,
  getComfyUIStartCapability,
  isValidHttpUrl,
  isLocalComfyUIUrl,
  normalizeComfyUIApiUrl,
  defaultLocalApiUrl: COMFYUI_DEFAULT_LOCAL_API_URL,
  extractPortFromApiUrl,
  findPidListeningOnPort,
  getWindowsProcessCommandLine,
  getConfiguredManagedScriptHints,
  isComfyUICommandLineMatchAnyHint,
  managedRecoveryGraceMs: COMFYUI_MANAGED_RECOVERY_GRACE_MS,
})
const { getManagedComfyUIRuntimeInfo, resolveComfyUIProcessStatus } = runtimeResolver
const runtimeSnapshotResolver = createComfyUIRuntimeSnapshotResolver({
  resolveComfyUIProcessStatus,
  getProcessDiagnostics: () => {
    const diagnostics = comfyUISupervisor.getProcessDiagnostics()
    if (!diagnostics) return null
    const active = getActiveManagedEnvironmentStartOptions()
    return diagnostics && active?.batPath && normalizePathForMatch(active.batPath) === normalizePathForMatch(diagnostics.scriptPath)
      ? diagnostics : null
  },
  isValidHttpUrl,
  buildComfyUIHealthUrls: (apiUrl, options) =>
    buildComfyUIHealthUrls(apiUrl, {
      healthPath: COMFYUI_HEALTH_PATH,
      defaultLocalApiUrl: COMFYUI_DEFAULT_LOCAL_API_URL,
      ...options,
    }),
  checkComfyUIHealthOnce: (url) =>
    checkComfyUIHealthOnce(url, {
      timeoutMs: COMFYUI_SINGLE_REQUEST_TIMEOUT_MS,
    }),
  buildComfyUIRuntimeSnapshot,
})
const { getComfyUIRuntimeSnapshot } = runtimeSnapshotResolver
const supervisorPrimitives = createComfyUISupervisorPrimitives({
  buildComfyUIHealthUrls: (apiUrl) =>
    buildComfyUIHealthUrls(apiUrl, {
      healthPath: COMFYUI_HEALTH_PATH,
      defaultLocalApiUrl: COMFYUI_DEFAULT_LOCAL_API_URL,
    }),
  checkComfyUIHealthOnce: (url) =>
    checkComfyUIHealthOnce(url, {
      timeoutMs: COMFYUI_SINGLE_REQUEST_TIMEOUT_MS,
    }),
  extractPortFromApiUrl,
  findPidListeningOnPort,
  getProcessRef: () => comfyUIProcess,
  emitComfyUILog,
  delay,
  healthTimeoutMs: COMFYUI_HEALTH_TIMEOUT_MS,
  healthRetryIntervalMs: COMFYUI_HEALTH_RETRY_INTERVAL_MS,
  processExitGraceMs: COMFYUI_PROCESS_EXIT_GRACE_MS,
  portReleaseTimeoutMs: COMFYUI_PORT_RELEASE_TIMEOUT_MS,
  portReleaseRetryIntervalMs: COMFYUI_PORT_RELEASE_RETRY_INTERVAL_MS,
  isAlivePid,
  spawn,
  platform: process.platform,
})
const {
  waitForComfyUIHealthCheck,
  killComfyUIProcessTreeByPid,
  waitForComfyUIPortRelease,
} = supervisorPrimitives
const comfyUISupervisor = createComfyUISupervisor({
  platform: process.platform,
  resolvePath: path.resolve,
  dirname: path.dirname,
  fsExistsSync: fs.existsSync,
  fsStatSync: fs.statSync,
  joinPath: path.join,
  getUserDataDir,
  findComfyUIMainDir,
  getPreferredStartupScript,
  parseBatFile,
  mergeBatEnvironment,
  emitComfyUILog,
  writeComfyUIProcessLease,
  setComfyUIManagedSession,
  getManagedComfyUIScriptHint,
  buildComfyUIProcessStatusResponse,
  normalizeComfyUIApiUrl,
  extractPortFromApiUrl,
  getManagedComfyUIRuntimeInfo,
  hasManagedComfyUILease,
  recoverManagedComfyUIProcessWithRetry,
  readComfyUIManagedSession,
  recoverManagedComfyUIProcessFromSessionWithRetry,
  resolveComfyUIProcessStatus,
  getProcessRef: () => comfyUIProcess,
  clearProcessRefIfSame: clearComfyUIProcessRefIfSame,
  setProcessRef: setComfyUIProcessRef,
  clearComfyUIProcessLease,
  clearComfyUIManagedSession,
  killComfyUIProcessTreeByPid,
  waitForComfyUIPortRelease,
  stopComfyUITunnelProxy,
})

/**
 * Find ComfyUI main directory (may be in subdirectory after extraction)
 * @param {string} comfyUIDir - ComfyUI installation directory
 * @returns {string|null} - Main directory path or null if not found
 */
function findComfyUIMainDir(comfyUIDir) {
  const possibleDirs = ['ComfyUI_windows_portable']

  for (const dir of possibleDirs) {
    const dirPath = path.join(comfyUIDir, dir)
    if (fs.existsSync(dirPath)) {
      return dirPath
    }
  }

  return null
}

/**
 * Find run script
 * @param {string} comfyUIDir - ComfyUI directory
 * @returns {string|null} - Script path or null if not found
 */
function findRunScript(comfyUIDir) {
  const possibleScripts = [
    'run_nvidia_gpu.bat',
    'run_nvidia_gpu_fast_fp16_accumulation.bat',
    'run_cpu.bat',
    'run.bat',
  ]

  for (const script of possibleScripts) {
    const scriptPath = path.join(comfyUIDir, script)
    if (fs.existsSync(scriptPath)) {
      return scriptPath
    }
  }

  return null
}

/**
 * Detect if NVIDIA GPU is available and has drivers
 * @returns {Promise<boolean>} - True if NVIDIA GPU is available
 */
async function detectNvidiaGPU() {
  return new Promise((resolve) => {
    try {
      // Try to run nvidia-smi to check for NVIDIA GPU
      const nvidiaSmi = spawn(
        'nvidia-smi',
        ['--query-gpu=name', '--format=csv,noheader'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      )

      let hasOutput = false

      nvidiaSmi.stdout.on('data', (data) => {
        const output = data.toString().trim()
        if (output && !output.includes('No devices were found')) {
          hasOutput = true
        }
      })

      nvidiaSmi.on('close', (code) => {
        resolve(hasOutput && code === 0)
      })

      nvidiaSmi.on('error', () => {
        resolve(false)
      })

      // Timeout after 3 seconds
      setTimeout(() => {
        nvidiaSmi.kill()
        resolve(false)
      }, 3000)
    } catch (error) {
      resolve(false)
    }
  })
}

/**
 * Get preferred ComfyUI startup script based on GPU availability
 * @param {string} comfyUIMainDir - ComfyUI main directory
 * @returns {Promise<{script: string, mode: string}>}
 */
async function getPreferredStartupScript(comfyUIMainDir) {
  // Detect GPU support
  const hasNvidiaGPU = await detectNvidiaGPU()
  console.log(`🦄 NVIDIA GPU detected: ${hasNvidiaGPU}`)

  // Define script priority based on GPU availability
  const preferredScripts = hasNvidiaGPU
    ? [
      'run_nvidia_gpu.bat',
      'run_nvidia_gpu_fast_fp16_accumulation.bat',
      'run_cpu.bat',
    ]
    : [
      'run_cpu.bat',
      'run_nvidia_gpu.bat',
      'run_nvidia_gpu_fast_fp16_accumulation.bat',
    ]

  // Find the first available script
  for (const script of preferredScripts) {
    const scriptPath = path.join(comfyUIMainDir, script)
    if (fs.existsSync(scriptPath)) {
      const mode = script.includes('cpu') ? 'CPU' : 'GPU'
      console.log(`🦄 Selected startup script: ${script} (${mode} mode)`)
      return { script: scriptPath, mode }
    }
  }

  // Fallback to any available script
  const runScript = findRunScript(comfyUIMainDir)
  if (runScript) {
    const mode = runScript.includes('cpu') ? 'CPU' : 'GPU'
    console.log(`🦄 Fallback to: ${path.basename(runScript)} (${mode} mode)`)
    return { script: runScript, mode }
  }

  throw new Error('No startup script found')
}

/**
 * Check if ComfyUI is installed
 * @returns {boolean} - True if ComfyUI is installed
 */
/**
 * Parse bat file to extract Python command
 * @param {string} batFilePath - Path to the bat file
 * @returns {Object} - {pythonPath, args, workingDir}
 */
function parseBatFile(batFilePath) {
  try {
    const batContent = fs.readFileSync(batFilePath, 'utf8')
    const workingDir = path.dirname(batFilePath)
    const environment = parseBatEnvironment(batFilePath)

    // Find the python command line (skip pause and empty lines)
    const pythonLine = batContent
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.includes('python.exe') && line.includes('main.py'))

    if (!pythonLine) return null

    const parts = Array.from(
      pythonLine.matchAll(/"([^"]+)"|[^\s"]+/g),
      (match) => match[1] || match[0]
    )
    if (!parts.length) return null

    const pythonPath = path.join(workingDir, parts[0].replace(/\.\\/g, ''))
    const args = parts.slice(1).map((arg) => {
      if (arg.includes('\\') && !arg.startsWith('-')) {
        return path.join(workingDir, arg.replace(/\\/g, path.sep))
      }
      return arg
    })

    const mainScriptPath =
      args.find((arg) => String(arg || '').toLowerCase().includes('main.py')) || ''

    return {
      pythonPath,
      args,
      workingDir,
      mainScriptPath,
      // The running Python command line may retain a relative main.py
      // argument. Its absolute interpreter path is the stable ownership hint.
      scriptHint: pythonPath,
      environment,
    }
  } catch (error) {
    console.error('Failed to parse bat file:', error)
    return null
  }
}

/**
 * Start ComfyUI process
 * @returns {Promise<{success: boolean, message?: string, pendingHealthCheck?: boolean, mode?: string}>}
 */
async function startComfyUIProcess() {
  try {
    const managedStart = getActiveManagedEnvironmentStartOptions({ validate: true })
    if (!managedStart) {
      return { success: false, code: 'NOT_FOUND', message: '当前没有激活的 ComfyUI 环境' }
    }

    console.log('🦄 Starting ComfyUI process...')
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: 'Starting ComfyUI process...',
    })

    const startPreflight = await comfyUISupervisor.resolveStartPreflight({ entrypoint: managedStart.batPath })
    if (!startPreflight.ok) {
      return startPreflight.result
    }
    comfyUISupervisor.clearProcessDiagnostics()

    const { entrypoint } = startPreflight
    const startupScriptResult = await comfyUISupervisor.resolveStartupScript(entrypoint)
    if (!startupScriptResult.ok) {
      return startupScriptResult.result
    }

    const { script, mode, comfyUIMainDirForNetwork } = startupScriptResult

    console.log(`🦄 Startup mode: ${mode}`)
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `Startup mode: ${mode}`,
    })

    const comfyProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    // Never inherit the desktop/system proxy. A dedicated ComfyUI routing
    // proxy is added below only after it has started and passed its probe.
    clearComfyUIProxyEnvironment(comfyProcessEnv)
    let mergedNoProxy = buildComfyUINoProxyEnvWithMirrors(
      'localhost,127.0.0.1,::1'
    )
    comfyProcessEnv.NO_PROXY = mergedNoProxy
    comfyProcessEnv.no_proxy = mergedNoProxy

    // The tunnel and domain router are optional network enhancements. They
    // are opt-in because local ComfyUI health checks and execution should not
    // wait for an external VPN/proxy endpoint.
    const networkBootstrapEnabled = isComfyUIStartupNetworkBootstrapEnabled(process.env)
    let tunnelStartResult = null
    let routingProxyStartResult = null
    let networkRuntime = null
    if (!networkBootstrapEnabled) {
      emitComfyUILog({
        level: 'info',
        stream: 'status',
        message: 'ComfyUI startup network mode: direct (network bootstrap disabled)',
      })
    } else {
      try {
        await refreshComfyUITunnelRuntimeConfig({ emitLog: true })
        tunnelStartResult = await startComfyUITunnelProxy()
        if (!tunnelStartResult.success || !tunnelStartResult.proxyUrl) {
          emitComfyUILog({
            level: 'error',
            stream: 'status',
            message: `ComfyUI tunnel unavailable; continuing without tunnel: ${tunnelStartResult.message || 'unknown error'}`,
          })
        } else {
          routingProxyStartResult = await startComfyUIDomainRoutingProxyRuntime()
          if (!routingProxyStartResult.success || !routingProxyStartResult.proxyUrl) {
            emitComfyUILog({
              level: 'error',
              stream: 'status',
              message: `ComfyUI domain router unavailable; continuing without proxy: ${routingProxyStartResult.message || 'unknown error'}`,
            })
            await stopComfyUITunnelProxy({ intentional: false, stopRoutingProxy: true })
          } else {
            const tunnelProbeTargetHost = getComfyUITunnelDiagnosticTarget()
            const tunnelProbeResult = await probeComfyUITunnelProxy(tunnelStartResult.proxyUrl, {
              targetHost: tunnelProbeTargetHost,
              targetPort: 443,
              timeoutMs: 7000,
            })
            if (tunnelProbeResult.ok) {
              emitComfyUILog({
                level: 'info',
                stream: 'status',
                message: `ComfyUI tunnel CONNECT probe success: ${tunnelStartResult.proxyUrl} -> ${tunnelProbeTargetHost}:443 (${tunnelProbeResult.statusLine})`,
              })
              emitComfyUILog({
                level: 'info',
                stream: 'status',
                message: 'ComfyUI startup network mode: domain-router+tunnel-ready',
              })
            } else {
              emitComfyUILog({
                level: 'error',
                stream: 'status',
                message: `ComfyUI tunnel CONNECT probe failed: ${tunnelStartResult.proxyUrl} -> ${tunnelProbeTargetHost}:443 (${tunnelProbeResult.error || tunnelProbeResult.statusLine || '未返回具体错误原因'})`,
              })
              emitComfyUILog({
                level: 'error',
                stream: 'status',
                message:
                  'ComfyUI startup network mode: domain-router+tunnel-degraded (whitelist domains stay routed to tunnel and may fail until the tunnel recovers)',
              })
            }

            networkRuntime = prepareComfyUINetworkRuntime({
              comfyUIMainDir: comfyUIMainDirForNetwork,
              proxyUrl: routingProxyStartResult.proxyUrl,
              directHosts: [],
            })
            Object.assign(comfyProcessEnv, buildComfyUIProxyEnv(routingProxyStartResult.proxyUrl))
            Object.assign(comfyProcessEnv, networkRuntime.env)

            emitComfyUILog({
              level: 'info',
              stream: 'status',
              message: `ComfyUI proxy environment injected: ${routingProxyStartResult.proxyUrl} (upstream tunnel: ${tunnelStartResult.proxyUrl}, configured domains: ${COMFYUI_TUNNEL_WHITELIST.join(
                ', '
              )})`,
            })
            emitComfyUILog({
              level: 'info',
              stream: 'status',
              message: `ComfyUI network bootstrap applied (config_source=${comfyUITunnelConfigSource}, profile=${COMFYUI_NETWORK_PROFILE}, pip=${COMFYUI_PIP_INDEX_URL || 'default'}, hf=${COMFYUI_HF_ENDPOINT || 'default'}, no_proxy_addons=${[
                ...COMFYUI_MIRROR_BYPASS_HOSTS,
                ...COMFYUI_DIRECT_BYPASS_HOSTS,
              ].join(', ')})`,
            })
            emitComfyUILog({
              level: 'info',
              stream: 'status',
              message: `ComfyUI network runtime files: pip=${networkRuntime.pipConfigPath}, git=${networkRuntime.gitConfigPath}${networkRuntime.channelFilesPatched.length ? `, channels patched=${networkRuntime.channelFilesPatched.length}` : ''
                }`,
            })
          }
        }
      } catch (networkError) {
        emitComfyUILog({
          level: 'error',
          stream: 'status',
          message: `ComfyUI network bootstrap failed; continuing without proxy: ${networkError?.message || networkError}`,
        })
        try { await stopComfyUITunnelProxy({ intentional: false, stopRoutingProxy: true }) } catch {}
      }
    }

    if (!networkRuntime) {
      // Direct fallback must also be explicit so ComfyUI cannot discover a
      // proxy through a platform-specific environment variable or config.
      comfyProcessEnv.NO_PROXY = '*'
      comfyProcessEnv.no_proxy = '*'
      if (networkBootstrapEnabled) {
        emitComfyUILog({
          level: 'info',
          stream: 'status',
          message: 'ComfyUI startup network mode: direct (tunnel unavailable)',
        })
      }
    }

    const effectiveApiUrl = COMFYUI_DEFAULT_LOCAL_API_URL
    const {
      command,
      args,
      spawnOptions,
      parsedCommand,
      usingCmdWrapper,
    } = comfyUISupervisor.buildSpawnPlan({
      script,
      comfyProcessEnv,
      modelRoot: managedStart.modelRoot,
    })

    console.log(`🦄 Executing command: ${command} ${args.join(' ')}`)
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `Executing command: ${command} ${args.join(' ')}`,
    })

    const spawnedProcess = spawn(command, args, spawnOptions)
    setComfyUIProcessRef(spawnedProcess)
    comfyUISupervisor.registerManagedProcessRuntime({
      spawnedProcess,
      effectiveApiUrl,
      script,
      parsedCommand,
      usingCmdWrapper,
    })
    console.log(`🦄 ComfyUI process started with PID: ${comfyUIProcessPid}`)
    comfyUISupervisor.attachManagedProcessObservers({
      spawnedProcess,
      script,
      usingCmdWrapper,
      effectiveApiUrl,
    })
    const healthCheck = await waitForComfyUIHealthCheck({
      apiUrl: effectiveApiUrl,
      treatProcessExitAsFatal: !usingCmdWrapper,
    })
    if (!healthCheck.ok) {
      const stopResult = await comfyUISupervisor.stopComfyUIProcess({ preserveDiagnostics: true })
      const error = new Error(healthCheck.error || 'ComfyUI 健康检查失败')
      error.code = stopResult?.success === false ? 'IO' : healthCheck.code || 'STARTUP_FAILED'
      throw error
    }
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `ComfyUI health check passed via ${healthCheck.checkedUrl}`,
    })
    return comfyUISupervisor.buildManagedStartSuccessResult({
      mode,
      spawnedProcess,
      effectiveApiUrl,
      usingCmdWrapper,
    })
  } catch (error) {
    console.error('🦄 Failed to start ComfyUI process:', error)
    emitComfyUILog({
      level: 'error',
      stream: 'status',
      message: `Failed to start ComfyUI process: ${error.message}`,
    })
    setComfyUIProcessRef(null)
    clearComfyUIProcessLease()
    clearComfyUIManagedSession()
    const tunnelStopResult = await stopComfyUITunnelProxy()
    if (!tunnelStopResult.success) {
      emitComfyUILog({
        level: 'error',
        stream: 'status',
        message: tunnelStopResult.message,
      })
    }
    return {
      success: false,
      code: error?.code || 'IO',
      message: error.code === 'CONFLICT' ? error.message : `Failed to start ComfyUI: ${error.message}`,
      ...(error?.details ? { details: error.details } : {}),
    }
  }
}

/**
 * Stop ComfyUI process
 * @returns {Promise<{success: boolean, message?: string}>}
 */
async function stopComfyUIProcess() {
  return await comfyUISupervisor.stopComfyUIProcess()
}

/**
 * Check if ComfyUI process is running
 * @returns {boolean} - True if ComfyUI process is running
 */
function isComfyUIProcessRunning() {
  return comfyUIProcess && !comfyUIProcess.killed
}

/**
 * Get ComfyUI process status
 * @returns {{running: boolean, pid?: number}}
 */
async function getComfyUIProcessStatus() {
  return await comfyUISupervisor.getComfyUIProcessStatus()
}

async function waitForManagedPortRelease() {
  return await comfyUISupervisor.waitForManagedPortRelease()
}

module.exports = {
  startComfyUIProcess,
  stopComfyUIProcess,
  waitForManagedPortRelease,
  isComfyUIProcessRunning,
  getComfyUIProcessStatus,
  getComfyUIRuntimeSnapshot,
  detectNvidiaGPU,
  getPreferredStartupScript,
  findComfyUIMainDir,
  findRunScript,
  onComfyUILog,
  testComfyUITunnel,
  getComfyUITunnelMetrics,
  resetComfyUITunnelMetrics,
}
