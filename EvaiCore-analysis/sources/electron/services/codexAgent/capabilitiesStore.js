const fs = require('fs')
const path = require('path')
const { getCapabilitiesPath, ensureDir } = require('./paths')

const CAPABILITIES_VERSION = 1
const MCP_TRANSPORTS = new Set(['stdio', 'streamable_http'])

function asString(value) {
  return String(value || '').trim()
}

function isLikelySseMcpUrl(value) {
  const url = asString(value)
  if (!url) return false
  try {
    return new URL(url).pathname.toLowerCase().replace(/\/+$/, '').endsWith('/sse')
  } catch {
    return /\/sse\/?(\?|#)?$/i.test(url)
  }
}

function asStringArray(value) {
  if (Array.isArray(value)) return value.map(asString).filter(Boolean)
  return String(value || '')
    .split(/\r?\n|,/)
    .map(asString)
    .filter(Boolean)
}

function asEnv(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, entryValue]) => [asString(key), String(entryValue || '')])
      .filter(([key]) => key)
  )
}

function normalizeMcpServer(server) {
  const name = asString(server?.name)
  const transport = MCP_TRANSPORTS.has(server?.transport) ? server.transport : 'stdio'
  const normalized = {
    name,
    enabled: server?.enabled !== false,
    transport,
    disabledTools: asStringArray(server?.disabledTools),
  }

  if (transport === 'streamable_http') {
    normalized.url = asString(server?.url)
    normalized.bearerToken = String(server?.bearerToken || '')
    normalized.bearerTokenEnvVar = asString(server?.bearerTokenEnvVar)
  } else {
    normalized.command = asString(server?.command)
    normalized.args = asStringArray(server?.args)
    normalized.cwd = asString(server?.cwd)
    normalized.env = asEnv(server?.env)
  }

  return normalized
}

function normalizeSkillConfig(skill) {
  return {
    path: asString(skill?.path),
    name: asString(skill?.name),
    enabled: skill?.enabled !== false,
  }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key)
}

function normalizeBundledMcpOverride(override) {
  const normalized = {
    name: asString(override?.name),
  }
  if (hasOwn(override, 'enabled')) normalized.enabled = override?.enabled !== false
  if (hasOwn(override, 'disabledTools')) {
    normalized.disabledTools = asStringArray(override?.disabledTools)
  }
  return normalized
}

function normalizeCapabilities(value = {}) {
  const seenMcp = new Set()
  const mcpServers = []
  for (const rawServer of value?.mcpServers || []) {
    const server = normalizeMcpServer(rawServer)
    const key = server.name.toLowerCase()
    if (!server.name || seenMcp.has(key)) continue
    seenMcp.add(key)
    mcpServers.push(server)
  }

  const seenSkills = new Set()
  const skills = []
  for (const rawSkill of value?.skills || []) {
    const skill = normalizeSkillConfig(rawSkill)
    const key = `${skill.path || ''}:${skill.name || ''}`.toLowerCase()
    if ((!skill.path && !skill.name) || seenSkills.has(key)) continue
    seenSkills.add(key)
    skills.push(skill)
  }

  const seenBundledMcp = new Set()
  const bundledMcpOverrides = []
  for (const rawOverride of value?.bundledMcpOverrides || []) {
    const override = normalizeBundledMcpOverride(rawOverride)
    const key = override.name.toLowerCase()
    if (!override.name || seenBundledMcp.has(key)) continue
    seenBundledMcp.add(key)
    bundledMcpOverrides.push(override)
  }

  return {
    version: CAPABILITIES_VERSION,
    mcpServers,
    bundledMcpOverrides,
    skills,
  }
}

function readCapabilities({ userDataDir }) {
  const filePath = getCapabilitiesPath(userDataDir)
  if (!fs.existsSync(filePath)) return normalizeCapabilities()
  try {
    return normalizeCapabilities(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } catch {
    return normalizeCapabilities()
  }
}

function writeCapabilities({ userDataDir, capabilities }) {
  const filePath = getCapabilitiesPath(userDataDir)
  ensureDir(path.dirname(filePath))
  const normalized = normalizeCapabilities(capabilities)
  fs.writeFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  return normalized
}

function upsertMcpServer(capabilities, server) {
  const nextServer = normalizeMcpServer(server)
  if (!nextServer.name) throw new Error('请填写 MCP 名称。')
  if (nextServer.transport === 'streamable_http' && !nextServer.url) {
    throw new Error('请填写 MCP URL。')
  }
  if (nextServer.transport === 'streamable_http' && isLikelySseMcpUrl(nextServer.url)) {
    throw new Error('当前 HTTP MCP 仅支持 Streamable HTTP 地址，不支持 SSE endpoint。')
  }
  if (nextServer.transport === 'stdio' && !nextServer.command) {
    throw new Error('请填写 MCP 启动命令。')
  }

  const next = normalizeCapabilities(capabilities)
  const key = nextServer.name.toLowerCase()
  const index = next.mcpServers.findIndex((item) => item.name.toLowerCase() === key)
  if (index >= 0) next.mcpServers[index] = nextServer
  else next.mcpServers.push(nextServer)
  return next
}

function removeMcpServer(capabilities, name) {
  const key = asString(name).toLowerCase()
  const next = normalizeCapabilities(capabilities)
  next.mcpServers = next.mcpServers.filter((server) => server.name.toLowerCase() !== key)
  return next
}

function upsertBundledMcpOverride(capabilities, override) {
  const nextOverride = normalizeBundledMcpOverride(override)
  if (!nextOverride.name) throw new Error('缺少内置 MCP 名称。')

  const next = normalizeCapabilities(capabilities)
  const key = nextOverride.name.toLowerCase()
  const index = next.bundledMcpOverrides.findIndex((item) => item.name.toLowerCase() === key)
  if (index >= 0) {
    next.bundledMcpOverrides[index] = normalizeBundledMcpOverride({
      ...next.bundledMcpOverrides[index],
      ...nextOverride,
    })
  } else {
    next.bundledMcpOverrides.push(nextOverride)
  }
  return next
}

function upsertSkillConfig(capabilities, skill) {
  const nextSkill = normalizeSkillConfig(skill)
  if (!nextSkill.path && !nextSkill.name) throw new Error('缺少 Skill 标识。')

  const next = normalizeCapabilities(capabilities)
  const key = `${nextSkill.path || ''}:${nextSkill.name || ''}`.toLowerCase()
  const index = next.skills.findIndex((item) => (
    `${item.path || ''}:${item.name || ''}`.toLowerCase() === key
  ))
  if (index >= 0) next.skills[index] = nextSkill
  else next.skills.push(nextSkill)
  return next
}

module.exports = {
  isLikelySseMcpUrl,
  normalizeCapabilities,
  readCapabilities,
  removeMcpServer,
  upsertBundledMcpOverride,
  upsertMcpServer,
  upsertSkillConfig,
  writeCapabilities,
}
