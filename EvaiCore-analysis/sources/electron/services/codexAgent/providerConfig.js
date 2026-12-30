const fs = require('fs')
const path = require('path')
const toml = require('@iarna/toml')
const { evaiOfficialLlmProviderConfig } = require('../evaiOfficialLlmConfig')

const CODEX_PROVIDER_KEY = 'codex_coding_llm'
const CONTEXT_WINDOW_FIELDS = [
  'model_context_window',
  'context_window',
  'contextWindow',
  'context_length',
  'max_context_tokens',
  'max_input_tokens',
]

function trim(value) {
  return String(value || '').trim()
}

function modelNames(providerConfig) {
  const models = providerConfig && typeof providerConfig.models === 'object' ? providerConfig.models : {}
  return Object.keys(models || {}).map(trim).filter(Boolean)
}

function modelMetadata(providerConfig) {
  const models = providerConfig && typeof providerConfig.models === 'object' ? providerConfig.models : {}
  return Object.fromEntries(Object.entries(models).map(([id, value]) => [id, {
    enabled: value?.enabled !== false,
    disabledReason: trim(value?.disabled_reason || value?.disabledReason),
    contextWindowTokens: resolveContextWindow(providerConfig, id),
  }]))
}

function firstModelName(providerConfig) {
  const names = modelNames(providerConfig)
  const defaultModel = trim(providerConfig?.default_model)
  const metadata = modelMetadata(providerConfig)
  const isEnabled = (name) => metadata[name]?.enabled !== false
  return names.includes(defaultModel) && isEnabled(defaultModel)
    ? defaultModel
    : names.find(isEnabled) || ''
}

function positiveInteger(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

function contextWindowFrom(source) {
  if (!source || typeof source !== 'object') return 0
  for (const field of CONTEXT_WINDOW_FIELDS) {
    const value = positiveInteger(source[field])
    if (value) return value
  }
  return 0
}

function resolveContextWindow(providerConfig, model) {
  const models = providerConfig && typeof providerConfig.models === 'object' ? providerConfig.models : {}
  const modelConfig = model ? models?.[model] : null
  return contextWindowFrom(modelConfig) || contextWindowFrom(providerConfig)
}

function normalizeCodexProvider(providerConfig) {
  if (!providerConfig || typeof providerConfig !== 'object') return null

  const baseUrl = trim(providerConfig.url)
  const apiKey = trim(providerConfig.api_key)
  const model = trim(firstModelName(providerConfig))
  const providerType = trim(providerConfig.provider_type || 'openai-compatible')
  const providerKey = trim(providerConfig.provider_key || CODEX_PROVIDER_KEY)

  if (!baseUrl || !apiKey || !model) return null

  return {
    providerKey,
    providerType,
    baseUrl,
    ...(trim(providerConfig.standby_url) ? { standbyBaseUrl: trim(providerConfig.standby_url) } : {}),
    apiKey,
    model,
    models: modelNames(providerConfig),
    modelMetadata: modelMetadata(providerConfig),
    contextWindowTokens: resolveContextWindow(providerConfig, model),
    providerContextWindowTokens: contextWindowFrom(providerConfig),
    displayName: trim(providerConfig.display_name || 'Codex Agent'),
  }
}

function uniquePaths(paths) {
  const seen = new Set()
  const result = []
  for (const filePath of paths) {
    const normalized = trim(filePath)
    if (!normalized) continue
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized
    if (seen.has(key)) continue
    seen.add(key)
    result.push(normalized)
  }
  return result
}

function getConfigPathCandidates(options = {}) {
  const userDataDir = trim(options.userDataDir)
  const cwd = options.cwd || process.cwd()
  return uniquePaths([
    options.configPath,
    process.env.CONFIG_PATH,
    userDataDir ? path.join(userDataDir, 'config.toml') : '',
    path.join(cwd, 'server', 'user_data', 'config.toml'),
  ])
}

function readProviderFromConfig(configPath) {
  if (!configPath || !fs.existsSync(configPath)) return null
  const parsed = toml.parse(fs.readFileSync(configPath, 'utf8'))
  return normalizeCodexProvider(parsed[CODEX_PROVIDER_KEY])
}

function appendProvider(result, provider, configPath) {
  if (!provider) return
  const key = [
    provider.providerKey,
    provider.baseUrl,
    provider.model,
    (provider.models || []).join('\n'),
  ].map(trim).join('\n')
  if (result.some((item) => item.key === key)) return
  result.push({ key, provider, configPath })
}

function readCodexProviderConfig(options = {}) {
  const candidates = getConfigPathCandidates(options)
  const providers = []

  for (const configPath of candidates) {
    const provider = readProviderFromConfig(configPath)
    if (provider) {
      appendProvider(providers, provider, configPath)
      break
    }
  }

  const official = evaiOfficialLlmProviderConfig()
  const officialProvider = normalizeCodexProvider(official.providerConfig)
  // Identify the official channel by its source, never a mutable URL or key.
  if (officialProvider) officialProvider.networkPolicy = 'direct'
  appendProvider(providers, officialProvider, official.configPath)

  if (providers.length > 0) {
    const primary = providers[0]
    return {
      configured: true,
      provider: primary.provider,
      providers: providers.map((item) => item.provider),
      configPath: primary.configPath,
    }
  }

  return {
    configured: false,
    provider: null,
    providers: [],
    configPath: candidates[0] || '',
  }
}

module.exports = {
  CODEX_PROVIDER_KEY,
  getConfigPathCandidates,
  modelNames,
  normalizeCodexProvider,
  readCodexProviderConfig,
  resolveContextWindow,
}
