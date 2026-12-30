const http = require('http')
const https = require('https')

const COMFYUI_TUNNEL_CONFIG_URL =
  'https://eva-1313581156.cos.ap-nanjing.myqcloud.com/Eva%E7%9B%B8%E5%85%B3/client_2026/comfyui-tunnel-config.json'
const CONFIG_REQUEST_TIMEOUT_MS = 10000
const CONFIG_CACHE_TTL_MS = 30000

function splitCsv(input, { lower = false } = {}) {
  return String(input || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (lower ? item.toLowerCase() : item))
}

function normalizeUrl(input) {
  return String(input || '')
    .trim()
    .replace(/\/+$/, '')
}

function normalizeHostList(input) {
  if (Array.isArray(input)) {
    return input
      .map((item) => String(item || '').trim().toLowerCase())
      .filter(Boolean)
  }
  return splitCsv(input, { lower: true })
}

function normalizeDomainList(input) {
  if (Array.isArray(input)) {
    return input.map((item) => String(item || '').trim()).filter(Boolean)
  }
  return splitCsv(input)
}

function validateNonEmpty(value, key) {
  if (!String(value || '').trim()) {
    throw new Error(`Remote config missing required field: ${key}`)
  }
}

function validateNonEmptyList(value, key) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Remote config missing required list: ${key}`)
  }
}

function normalizeRemoteConfig(rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw new Error('Remote config payload must be a JSON object')
  }

  const networkProfile = String(rawConfig.networkProfile || '').trim().toLowerCase()
  const pipIndexUrl = normalizeUrl(rawConfig.pipIndexUrl)
  const pipExtraIndexUrl = normalizeUrl(rawConfig.pipExtraIndexUrl)
  const hfEndpoint = normalizeUrl(rawConfig.hfEndpoint)
  const managerChannelBaseUrl = normalizeUrl(rawConfig.managerChannelBaseUrl)
  const mirrorBypassHosts = normalizeHostList(rawConfig.mirrorBypassHosts)
  const directBypassHosts = normalizeHostList(rawConfig.directBypassHosts)
  const tunnelEndpoint = String(rawConfig.tunnelEndpoint || '').trim()
  const tunnelWhitelist = normalizeDomainList(rawConfig.tunnelWhitelist)

  validateNonEmpty(networkProfile, 'networkProfile')
  validateNonEmpty(pipIndexUrl, 'pipIndexUrl')
  validateNonEmpty(hfEndpoint, 'hfEndpoint')
  validateNonEmpty(managerChannelBaseUrl, 'managerChannelBaseUrl')
  validateNonEmpty(tunnelEndpoint, 'tunnelEndpoint')
  validateNonEmptyList(mirrorBypassHosts, 'mirrorBypassHosts')
  validateNonEmptyList(tunnelWhitelist, 'tunnelWhitelist')

  return {
    networkProfile,
    pipIndexUrl,
    pipExtraIndexUrl,
    hfEndpoint,
    managerChannelBaseUrl,
    mirrorBypassHosts: Array.from(new Set(mirrorBypassHosts)),
    directBypassHosts: Array.from(new Set(directBypassHosts)),
    tunnelEndpoint,
    tunnelWhitelist: Array.from(new Set(tunnelWhitelist)),
  }
}

function requestJson(url, timeoutMs = CONFIG_REQUEST_TIMEOUT_MS, redirectLeft = 3) {
  return new Promise((resolve, reject) => {
    const target = String(url || '').trim()
    if (!target) {
      reject(new Error('Empty config URL'))
      return
    }

    const lib = target.startsWith('https://') ? https : http
    const req = lib.get(
      target,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'evai-comfyui/1.0',
          'Cache-Control': 'no-cache',
        },
      },
      (res) => {
        const statusCode = Number(res.statusCode || 0)
        const location = String(res.headers.location || '').trim()
        if (statusCode >= 300 && statusCode < 400 && location && redirectLeft > 0) {
          res.resume()
          requestJson(location, timeoutMs, redirectLeft - 1).then(resolve).catch(reject)
          return
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.resume()
          reject(new Error(`Remote config request failed: HTTP ${statusCode}`))
          return
        }

        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          try {
            const body = Buffer.concat(chunks).toString('utf8')
            resolve(JSON.parse(body))
          } catch (error) {
            reject(new Error(`Remote config JSON parse failed: ${error.message}`))
          }
        })
      }
    )

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Remote config request timeout (${timeoutMs}ms)`))
    })
    req.on('error', reject)
  })
}

let cachedResolved = null
let cachedAt = 0

function getComfyUITunnelRuntimeConfigSync() {
  if (cachedResolved?.config) {
    return {
      config: cachedResolved.config,
      source: cachedResolved.source || 'url-cache',
      error: '',
    }
  }
  return {
    config: {
      networkProfile: '',
      pipIndexUrl: '',
      pipExtraIndexUrl: '',
      hfEndpoint: '',
      managerChannelBaseUrl: '',
      mirrorBypassHosts: [],
      directBypassHosts: [],
      tunnelEndpoint: '',
      tunnelWhitelist: [],
    },
    source: 'url:not_loaded',
    error: '',
  }
}

async function resolveComfyUITunnelRuntimeConfig(options = {}) {
  const force = options?.force === true
  const now = Date.now()

  if (!force && cachedResolved?.config && now - cachedAt < CONFIG_CACHE_TTL_MS) {
    return cachedResolved
  }

  try {
    const remotePayload = await requestJson(COMFYUI_TUNNEL_CONFIG_URL, CONFIG_REQUEST_TIMEOUT_MS)
    const config = normalizeRemoteConfig(remotePayload)
    const resolved = {
      config,
      source: `url:${COMFYUI_TUNNEL_CONFIG_URL}`,
      error: '',
    }
    cachedResolved = resolved
    cachedAt = now
    return resolved
  } catch (error) {
    const message = error?.message || String(error)
    if (cachedResolved?.config) {
      return {
        config: cachedResolved.config,
        source: `${cachedResolved.source || 'url-cache'} (stale-cache)`,
        error: message,
      }
    }
    throw new Error(
      `Failed to load ComfyUI tunnel remote config: ${message} (url=${COMFYUI_TUNNEL_CONFIG_URL})`
    )
  }
}

module.exports = {
  getComfyUITunnelRuntimeConfigSync,
  resolveComfyUITunnelRuntimeConfig,
}
