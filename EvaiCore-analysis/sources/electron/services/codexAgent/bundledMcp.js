const fs = require('fs')
const path = require('path')

function asString(value) {
  return String(value || '').trim()
}

function asStringArray(value) {
  if (Array.isArray(value)) return value.map(asString).filter(Boolean)
  return String(value || '')
    .split(/\r?\n|,/)
    .map(asString)
    .filter(Boolean)
}

function asEnv(value, placeholders) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, entryValue]) => [asString(key), resolveTemplate(entryValue, placeholders)])
      .filter(([key]) => key)
  )
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function pathExists(filePath) {
  try {
    return fs.existsSync(filePath)
  } catch {
    return false
  }
}

function uniqueRoots(rootOrRoots) {
  const roots = Array.isArray(rootOrRoots) ? rootOrRoots : [rootOrRoots]
  const seen = new Set()
  const result = []
  for (const root of roots) {
    const value = asString(root)
    if (!value) continue
    try {
      const resolved = path.resolve(value)
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) continue
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
      if (seen.has(key)) continue
      seen.add(key)
      result.push(resolved)
    } catch {
      // Ignore missing optional bundled MCP roots.
    }
  }
  return result
}

function resolveTemplate(value, placeholders) {
  const text = String(value || '').trim()
  if (!text) return ''
  return text
    .replace(/\{mcpRoot\}/g, placeholders.mcpRoot)
    .replace(/\{presetDir\}/g, placeholders.presetDir)
    .replace(/\{electronExecPath\}/g, placeholders.electronExecPath)
    .replace(/\{evaiApiBaseUrl\}/g, placeholders.evaiApiBaseUrl)
}

function resolveTemplatePath(value, placeholders) {
  const resolved = resolveTemplate(value, placeholders)
  return resolved ? path.normalize(resolved) : ''
}

function normalizeBundledPreset(raw, { mcpRoot, presetDir, electronExecPath, evaiApiBaseUrl }) {
  const name = asString(raw?.name)
  if (!name) return null
  if (raw?.hidden === true) return null

  const placeholders = { mcpRoot, presetDir, electronExecPath, evaiApiBaseUrl }
  const transport = raw?.transport === 'streamable_http' ? 'streamable_http' : 'stdio'
  const visibility = asString(raw?.visibility) === 'internal' ? 'internal' : 'visible'
  const requiredFiles = asStringArray(raw?.requiredFiles).map((entry) => resolveTemplatePath(entry, placeholders))
  const server = {
    name,
    aliases: asStringArray(raw?.aliases),
    displayName: asString(raw?.displayName) || name,
    description: asString(raw?.description),
    setupHint: asString(raw?.setupHint),
    visibility,
    source: 'bundled',
    canEdit: false,
    canDelete: false,
    enabled: raw?.enabledByDefault === true,
    transport,
    disabledTools: asStringArray(raw?.disabledTools),
  }
  if (Array.isArray(raw?.dynamicTools)) {
    server.dynamicTools = raw.dynamicTools
  }

  if (transport === 'streamable_http') {
    server.url = resolveTemplate(raw?.url, placeholders)
    server.bearerTokenEnvVar = asString(raw?.bearerTokenEnvVar)
    server.available = Boolean(server.url)
  } else {
    server.command = resolveTemplatePath(raw?.command, placeholders)
    server.args = asStringArray(raw?.args).map((arg) => resolveTemplate(arg, placeholders))
    server.cwd = resolveTemplatePath(raw?.cwd, placeholders)
    server.env = asEnv(raw?.env, placeholders)
    const envVars = asStringArray(raw?.envVars)
    if (envVars.length) server.envVars = envVars
    server.available = Boolean(server.command && pathExists(server.command))
  }
  if (server.available && requiredFiles.length > 0) {
    server.available = requiredFiles.every(pathExists)
  }

  if (raw?.plugin && typeof raw.plugin === 'object') {
    const pluginPath = resolveTemplatePath(raw.plugin.path, placeholders)
    const healthCheck = raw.plugin.healthCheck && typeof raw.plugin.healthCheck === 'object'
      ? {
          type: asString(raw.plugin.healthCheck.type),
          host: asString(raw.plugin.healthCheck.host),
          port: Number(raw.plugin.healthCheck.port) || 0,
        }
      : null
    server.plugin = {
      label: asString(raw.plugin.label),
      path: pluginPath,
      downloadUrl: asString(raw.plugin.downloadUrl),
      tutorialUrl: asString(raw.plugin.tutorialUrl),
      installHint: asString(raw.plugin.installHint),
      running: null,
      healthCheck,
      available: Boolean(pluginPath && pathExists(pluginPath)),
    }
  }

  return server
}

function listBundledMcpPresets(bundledMcpRoot, options = {}) {
  const presetKeys = []
  const presetsByName = new Map()
  for (const root of uniqueRoots(bundledMcpRoot)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const presetDir = path.join(root, entry.name)
      const presetPath = path.join(presetDir, 'preset.json')
      if (!pathExists(presetPath)) continue
      const preset = normalizeBundledPreset(readJson(presetPath), {
        mcpRoot: root,
        presetDir,
        electronExecPath: asString(options.electronExecPath) || process.execPath,
        evaiApiBaseUrl: asString(options.evaiApiBaseUrl || process.env.EVAI_API_BASEURL),
      })
      const key = preset?.name?.toLowerCase()
      if (!preset || !key) continue
      if (!presetsByName.has(key)) presetKeys.push(key)
      presetsByName.set(key, mergeDuplicateBundledPreset(presetsByName.get(key), preset))
    }
  }
  return presetKeys.map((key) => presetsByName.get(key)).filter(Boolean)
}

function mergeDuplicateBundledPreset(existing, next) {
  if (!existing) return next
  if (existing.available === true || next.available !== true) return existing
  return next
}

function mergeBundledMcpServers(capabilities = {}, bundledPresets = []) {
  const userServers = (capabilities.mcpServers || []).map((server) => ({
    ...server,
    source: 'user',
    canEdit: true,
    canDelete: true,
    available: true,
  }))
  const userNames = new Set(userServers.map((server) => server.name.toLowerCase()))
  const overrides = new Map(
    (capabilities.bundledMcpOverrides || []).map((override) => [
      String(override.name || '').toLowerCase(),
      override,
    ])
  )

  const bundledServers = []
  for (const preset of bundledPresets) {
    const presetNames = [preset.name, ...(preset.aliases || [])]
      .map((name) => String(name || '').toLowerCase())
      .filter(Boolean)
    if (presetNames.some((name) => userNames.has(name))) continue
    const override = presetNames.map((name) => overrides.get(name)).find(Boolean) || {}
    bundledServers.push({
      ...preset,
      enabled: Object.prototype.hasOwnProperty.call(override, 'enabled')
        ? override.enabled !== false
        : preset.enabled,
      disabledTools: Object.prototype.hasOwnProperty.call(override, 'disabledTools')
        ? asStringArray(override.disabledTools)
        : preset.disabledTools,
    })
  }

  return {
    ...capabilities,
    mcpServers: [...bundledServers, ...userServers],
  }
}

module.exports = {
  listBundledMcpPresets,
  mergeBundledMcpServers,
}
