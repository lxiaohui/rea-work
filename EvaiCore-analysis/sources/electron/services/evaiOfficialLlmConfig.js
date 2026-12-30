let runtimeConfig = null

function trim(value) {
  return String(value || '').trim()
}

function formatOpenAiCompatibleBaseUrl(baseUrl) {
  const normalized = trim(baseUrl).replace(/\/+$/, '')
  if (!normalized) return ''
  if (/\/v\d+(?:alpha|beta)?$/i.test(normalized)) return normalized
  return `${normalized}/v1`
}

function normalizeOfficialApiKey(apiKey) {
  const value = trim(apiKey)
  // 账号接口返回裸 key，Electron runtime 侧也做一次防御归一化。
  if (!value || value.startsWith('sk-')) return value
  return `sk-${value}`
}

function normalizeRuntimeConfig(config) {
  if (!config || typeof config !== 'object') return null
  const normalized = structuredClone(config)
  normalized.apiKey = normalizeOfficialApiKey(normalized.apiKey)
  return normalized
}

function setEvaiOfficialLlmConfig(config) {
  runtimeConfig = normalizeRuntimeConfig(config)
}

function readEvaiOfficialLlmConfig(options = {}) {
  const config = options.config || runtimeConfig
  return {
    config: config && typeof config === 'object' ? structuredClone(config) : null,
    configPath: config ? 'runtime://evai-official-llm' : '',
  }
}

function evaiOfficialLlmProviderConfig(options = {}) {
  const { config, configPath } = readEvaiOfficialLlmConfig(options)
  if (!config) return { providerConfig: null, configPath }

  const models = {}
  for (const model of config.models || []) {
    const id = trim(model?.id)
    if (!id) continue
    models[id] = { type: 'model', enabled: model?.enabled !== false }
    const contextWindow = Math.floor(Number(model?.contextWindowTokens))
    if (Number.isFinite(contextWindow) && contextWindow > 0) models[id].context_window = contextWindow
    if (trim(model?.disabledReason)) models[id].disabled_reason = trim(model.disabledReason)
    const displayName = trim(model?.displayName)
    if (displayName && displayName !== id) {
      models[id].display_name = displayName
    }
  }

  const providerType = trim(config.providerType) || 'openai-compatible'
  const baseUrl =
    providerType === 'openai' || providerType === 'openai-compatible'
      ? formatOpenAiCompatibleBaseUrl(config.baseUrl)
      : trim(config.baseUrl)
  const apiKey = trim(config.apiKey)
  const contextWindow = Math.floor(Number(config.contextWindowTokens))
  if (!baseUrl || !apiKey || Object.keys(models).length === 0) {
    return { providerConfig: null, configPath }
  }

  return {
    configPath,
    providerConfig: {
      provider_key: trim(config.providerKey) || 'evai',
      display_name: trim(config.displayName) || 'Evai官方渠道',
      url: baseUrl,
      ...(trim(config['baseUrl-standby']) ? { standby_url: formatOpenAiCompatibleBaseUrl(config['baseUrl-standby']) } : {}),
      api_key: apiKey,
      provider_type: providerType,
      default_model: trim(config.defaultModel),
      ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { context_window: contextWindow } : {}),
      models,
    },
  }
}

module.exports = {
  evaiOfficialLlmProviderConfig,
  normalizeOfficialApiKey,
  readEvaiOfficialLlmConfig,
  setEvaiOfficialLlmConfig,
}
