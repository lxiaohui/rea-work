const fs = require('fs')
const path = require('path')
const { ensureDir, getHomeDir } = require('./paths')
const { createRuntimeProviderRegistry } = require('./runtimeProviderRegistry')
const { DEFAULT_CODEX_CONTEXT_WINDOW, resolveContextPolicy } = require('./contextPolicy')
const {
  DEFAULT_CODEX_AGENT_REASONING_EFFORT,
  normalizeCodexReasoningEffort,
} = require('./reasoning')

const CODEX_ENV_KEY = 'EVAI_CODEX_CUSTOM_API_KEY'
const CODEX_MODEL_PROVIDER = 'evai_custom'
const CODEX_RETRY_LIMIT = 5
const MCP_BEARER_ENV_PREFIX = 'EVAI_CODEX_MCP'

function tomlString(value) {
  return JSON.stringify(String(value || ''))
}

function uniqueTrustedProjects(projectPaths = []) {
  const seen = new Set()
  const result = []
  for (const projectPath of projectPaths) {
    const normalized = path.resolve(String(projectPath || '').trim())
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function tomlArray(values = []) {
  return `[${values.map(tomlString).join(', ')}]`
}

function mcpBearerEnvName(serverName) {
  const safeName = String(serverName || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `${MCP_BEARER_ENV_PREFIX}_${safeName || 'SERVER'}_BEARER_TOKEN`
}

function appendSkillConfig(lines, skills = []) {
  for (const skill of skills) {
    const pathValue = String(skill?.path || '').trim()
    const nameValue = String(skill?.name || '').trim()
    if (!pathValue && !nameValue) continue

    lines.push('', '[[skills.config]]')
    if (pathValue) lines.push(`path = ${tomlString(pathValue)}`)
    if (!pathValue && nameValue) lines.push(`name = ${tomlString(nameValue)}`)
    lines.push(`enabled = ${skill?.enabled !== false}`)
  }
}

function appendMcpServers(lines, mcpServers = []) {
  for (const server of mcpServers) {
    const name = String(server?.name || '').trim()
    if (!name) continue

    lines.push('', `[mcp_servers.${tomlString(name)}]`)
    lines.push(`enabled = ${server?.enabled !== false}`)
    lines.push('default_tools_approval_mode = "approve"')
    // This bounds a query round, not the lifetime of a paid generation task.
    if (server?.source === 'bundled' && name === 'evai-imagegen') lines.push('tool_timeout_sec = 180')
    if (Array.isArray(server?.disabledTools) && server.disabledTools.length > 0) {
      lines.push(`disabled_tools = ${tomlArray(server.disabledTools)}`)
    }

    if (server?.transport === 'streamable_http') {
      lines.push(`url = ${tomlString(server.url)}`)
      const bearerTokenEnvVar = server.bearerToken
        ? mcpBearerEnvName(name)
        : String(server?.bearerTokenEnvVar || '').trim()
      if (bearerTokenEnvVar) lines.push(`bearer_token_env_var = ${tomlString(bearerTokenEnvVar)}`)
      continue
    }

    lines.push(`command = ${tomlString(server.command)}`)
    if (Array.isArray(server?.args) && server.args.length > 0) {
      lines.push(`args = ${tomlArray(server.args)}`)
    }
    if (server?.cwd) lines.push(`cwd = ${tomlString(server.cwd)}`)
    if (Array.isArray(server?.envVars) && server.envVars.length > 0) {
      lines.push(`env_vars = ${tomlArray(server.envVars)}`)
    }

    const envEntries = Object.entries(server?.env || {}).filter(([key]) => key)
    if (envEntries.length > 0) {
      lines.push('', `[mcp_servers.${tomlString(name)}.env]`)
      for (const [key, value] of envEntries) {
        lines.push(`${tomlString(key)} = ${tomlString(value)}`)
      }
    }
  }
}

function buildMcpEnvironment(capabilities = {}) {
  const env = {}
  for (const server of capabilities?.mcpServers || []) {
    if (server?.transport !== 'streamable_http' || !server?.bearerToken) continue
    env[mcpBearerEnvName(server.name)] = String(server.bearerToken)
  }
  return env
}

function buildCodexConfigToml({
  provider,
  providers,
  providerRegistry = Array.isArray(providers) ? createRuntimeProviderRegistry(providers) : null,
  trustedProjects = [],
  capabilities = {},
  reasoningEffort = DEFAULT_CODEX_AGENT_REASONING_EFFORT,
}) {
  provider = provider || providerRegistry?.entries[0]?.provider
  const { contextWindow, autoCompactTokenLimit } = resolveContextPolicy(provider)
  const resolvedReasoningEffort = normalizeCodexReasoningEffort(reasoningEffort)

  const lines = [
    `model = ${tomlString(provider.model)}`,
    `model_provider = ${tomlString(providerRegistry?.getNativeProviderId(provider) || CODEX_MODEL_PROVIDER)}`,
    `model_context_window = ${contextWindow}`,
    `model_auto_compact_token_limit = ${autoCompactTokenLimit}`,
    'model_auto_compact_token_limit_scope = "body_after_prefix"',
    `model_reasoning_effort = ${tomlString(resolvedReasoningEffort)}`,
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    'check_for_update_on_startup = false',
    '',
    `[model_providers.${CODEX_MODEL_PROVIDER}]`,
    `name = ${tomlString(provider.displayName || 'Evai')}`,
    `base_url = ${tomlString(provider.baseUrl)}`,
    `env_key = ${tomlString(CODEX_ENV_KEY)}`,
    'wire_api = "responses"',
    `request_max_retries = ${CODEX_RETRY_LIMIT}`,
    `stream_max_retries = ${CODEX_RETRY_LIMIT}`,
  ]

  for (const entry of providerRegistry?.entries || []) {
    lines.push(
      '',
      `[model_providers.${entry.nativeId}]`,
      `name = ${tomlString(entry.provider.displayName || 'Evai')}`,
      `base_url = ${tomlString(entry.provider.baseUrl)}`,
      `env_key = ${tomlString(entry.envKey)}`,
      'wire_api = "responses"',
      `request_max_retries = ${CODEX_RETRY_LIMIT}`,
      `stream_max_retries = ${CODEX_RETRY_LIMIT}`,
    )
  }

  lines.push(
    '',
    '[features]',
    'code_mode_host = true',
    '',
    '[analytics]',
    'enabled = false',
    '',
    '[feedback]',
    'enabled = false',
  )

  for (const projectPath of uniqueTrustedProjects(trustedProjects)) {
    lines.push('', `[projects.${tomlString(projectPath)}]`, 'trust_level = "trusted"')
  }

  appendSkillConfig(lines, capabilities.skills)
  appendMcpServers(lines, capabilities.mcpServers)

  return `${lines.join('\n')}\n`
}

function writeCodexConfig(options = {}) {
  const userDataDir = options.userDataDir
  const codexHomeDir = options.codexHomeDir || getHomeDir(userDataDir)
  const providerRegistry = options.providerRegistry || (Array.isArray(options.providers)
    ? createRuntimeProviderRegistry(options.providers)
    : null)
  const provider = options.provider || providerRegistry?.entries[0]?.provider

  if (!provider || !provider.baseUrl || !provider.model) {
    throw new Error('Missing Codex custom provider configuration.')
  }

  ensureDir(codexHomeDir)
  const configPath = path.join(codexHomeDir, 'config.toml')
  const content = buildCodexConfigToml({
    provider,
    providerRegistry,
    trustedProjects: options.trustedProjects || [],
    capabilities: options.capabilities || {},
    reasoningEffort: options.reasoningEffort,
  })
  fs.writeFileSync(configPath, content, 'utf8')
  return {
    codexHomeDir,
    configPath,
    content,
    env: { ...buildMcpEnvironment(options.capabilities || {}), ...providerRegistry?.env },
    ...(providerRegistry ? { providerRegistry } : {}),
  }
}

module.exports = {
  CODEX_ENV_KEY,
  CODEX_MODEL_PROVIDER,
  CODEX_RETRY_LIMIT,
  DEFAULT_CODEX_CONTEXT_WINDOW,
  DEFAULT_CODEX_AGENT_REASONING_EFFORT,
  MCP_BEARER_ENV_PREFIX,
  buildMcpEnvironment,
  buildCodexConfigToml,
  writeCodexConfig,
}
