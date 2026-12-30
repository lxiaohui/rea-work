const DEFAULT_CODEX_CONTEXT_WINDOW = 258000
const CODEX_AUTO_COMPACT_RATIO = 0.9

function positiveInteger(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : 0
}

function resolveContextPolicy(provider) {
  const contextWindow = positiveInteger(provider?.contextWindowTokens) || DEFAULT_CODEX_CONTEXT_WINDOW
  // Keep the requested 90% default and existing explicit provider settings.
  // This is a native trigger, never a rejection or application retry loop.
  const defaultLimit = Math.max(1, Math.floor(contextWindow * CODEX_AUTO_COMPACT_RATIO))
  const configuredLimit = positiveInteger(provider?.autoCompactTokenLimit)
  return {
    contextWindow,
    autoCompactTokenLimit: configuredLimit ? Math.min(configuredLimit, contextWindow) : defaultLimit,
  }
}

module.exports = { DEFAULT_CODEX_CONTEXT_WINDOW, resolveContextPolicy }
