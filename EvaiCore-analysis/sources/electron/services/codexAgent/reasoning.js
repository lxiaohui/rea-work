const CODEX_AGENT_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh']
const DEFAULT_CODEX_AGENT_REASONING_EFFORT = 'medium'

function normalizeCodexReasoningEffort(value) {
  const effort = String(value || '').trim()
  return CODEX_AGENT_REASONING_EFFORTS.includes(effort)
    ? effort
    : DEFAULT_CODEX_AGENT_REASONING_EFFORT
}

module.exports = {
  CODEX_AGENT_REASONING_EFFORTS,
  DEFAULT_CODEX_AGENT_REASONING_EFFORT,
  normalizeCodexReasoningEffort,
}
