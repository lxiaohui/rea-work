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

function splitCommaValue(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function normalizeHostList(values = []) {
  const input = Array.isArray(values) ? values : [values]
  return dedupeStrings(
    input
      .map((item) => String(item || '').trim().toLowerCase())
      .filter(Boolean)
  )
}

function mergeHostsIntoNoProxy(baseValue, hosts = []) {
  return dedupeStrings([...splitCommaValue(baseValue), ...normalizeHostList(hosts)]).join(',')
}

function buildGitProxyOverrideLines(proxyUrl = '', directHosts = []) {
  if (!proxyUrl) return []

  const lines = [
    '[http]',
    `\tproxy = ${proxyUrl}`,
    '\tlowSpeedLimit = 1',
    '\tlowSpeedTime = 30',
    '[https]',
    `\tproxy = ${proxyUrl}`,
  ]

  for (const host of normalizeHostList(directHosts)) {
    lines.push(`[http "https://${host}/"]`)
    lines.push('\tproxy =')
    lines.push(`[http "http://${host}/"]`)
    lines.push('\tproxy =')
  }

  return lines
}

function normalizeRouteHost(hostname = '') {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
}

function matchesHostPattern(hostname = '', pattern = '') {
  const normalizedHost = normalizeRouteHost(hostname)
  const normalizedPattern = normalizeRouteHost(pattern)

  if (!normalizedHost || !normalizedPattern) return false
  if (normalizedPattern === '*') return true

  const suffixPattern = normalizedPattern.startsWith('*.')
    ? normalizedPattern.slice(1)
    : normalizedPattern

  if (suffixPattern.startsWith('.')) {
    const bareSuffix = suffixPattern.slice(1)
    return normalizedHost === bareSuffix || normalizedHost.endsWith(suffixPattern)
  }

  return normalizedHost === normalizedPattern
}

function shouldRouteHostThroughTunnel(hostname = '', tunnelHosts = []) {
  const normalizedHost = normalizeRouteHost(hostname)
  if (!normalizedHost) return false
  return normalizeHostList(tunnelHosts).some((pattern) =>
    matchesHostPattern(normalizedHost, pattern)
  )
}

function buildComfyUIProxyEnv(proxyUrl = '') {
  if (!String(proxyUrl || '').trim()) return {}

  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    ALL_PROXY: proxyUrl,
    all_proxy: proxyUrl,
  }
}

const PROCESS_PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
]

function clearComfyUIProxyEnvironment(env = {}) {
  for (const key of PROCESS_PROXY_ENV_KEYS) delete env[key]
  return env
}

// Local ComfyUI execution must not depend on external network bootstrap.
// The tunnel is an explicit opt-in for installations that need it.
function isComfyUIStartupNetworkBootstrapEnabled(env = {}) {
  return String(env.COMFYUI_ENABLE_NETWORK_BOOTSTRAP || '').trim() === '1'
}

function buildComfyUIStartupNetworkPlan({
  tunnelEnabled = false,
  tunnelProxyUrl = '',
  routingProxyUrl = '',
} = {}) {
  const enabled = tunnelEnabled === true
  return {
    tunnelEnabled: enabled,
    shouldStartTunnel: enabled,
    shouldStartRoutingProxy: enabled,
    shouldProbeTunnel: enabled,
    tunnelProxyUrl: enabled ? String(tunnelProxyUrl || '').trim() : '',
    routingProxyUrl: enabled ? String(routingProxyUrl || '').trim() : '',
  }
}

module.exports = {
  buildComfyUIProxyEnv,
  buildGitProxyOverrideLines,
  clearComfyUIProxyEnvironment,
  isComfyUIStartupNetworkBootstrapEnabled,
  buildComfyUIStartupNetworkPlan,
  mergeHostsIntoNoProxy,
  matchesHostPattern,
  normalizeHostList,
  shouldRouteHostThroughTunnel,
}
