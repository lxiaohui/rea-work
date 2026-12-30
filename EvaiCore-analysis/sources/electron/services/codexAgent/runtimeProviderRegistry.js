const { createHash } = require('crypto')

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function providerIdentity(provider) {
  const providerKey = String(provider?.providerKey || '').trim()
  return providerKey
    ? `key:${providerKey}`
    : `endpoint:${String(provider?.baseUrl || '').trim().replace(/\/+$/, '')}`
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]))
}

function createRuntimeProviderRegistry(providers = []) {
  const entries = []
  const byIdentity = new Map()
  const byId = new Map()
  const env = {}
  for (const provider of providers) {
    if (!provider?.baseUrl || !provider?.model) continue
    const key = providerIdentity(provider)
    if (byIdentity.has(key)) continue
    const suffix = digest(key).slice(0, 24)
    const entry = {
      nativeId: `evai_provider_${suffix}`,
      envKey: `EVAI_CODEX_PROVIDER_${suffix.toUpperCase()}_API_KEY`,
      provider,
    }
    entries.push(entry)
    byIdentity.set(key, entry)
    byId.set(entry.nativeId, entry)
    if (provider.providerKey) byId.set(String(provider.providerKey).trim(), entry)
    env[entry.envKey] = String(provider.apiKey || '')
  }

  const identity = digest(JSON.stringify(entries.map(entry => ({
    nativeId: entry.nativeId,
    provider: stableValue({ ...entry.provider, apiKey: digest(String(entry.provider.apiKey || '')) }),
  })).sort((left, right) => left.nativeId.localeCompare(right.nativeId))))

  const getEntry = providerOrId => {
    if (providerOrId === 'evai_custom') return entries[0] || null
    if (typeof providerOrId === 'string') return byId.get(providerOrId) || null
    if (!providerOrId || typeof providerOrId !== 'object') return null
    return byIdentity.get(providerIdentity(providerOrId)) || null
  }

  return {
    entries,
    identity,
    env,
    getEntry,
    getNativeProviderId: providerOrId => getEntry(providerOrId)?.nativeId || '',
  }
}

module.exports = { createRuntimeProviderRegistry }
