const READ_METHODS = new Set(['list_apps', 'list_windows', 'get_window', 'get_window_state'])
const HIGH_RISK_METHODS = new Set(['launch_app', 'type_text', 'set_value', 'perform_secondary_action'])

function evaluateComputerUseAction(method, payload = {}, options = {}) {
  if (READ_METHODS.has(method)) return { allowed: true, requiresApproval: false, reason: '' }
  if (options.allowAll === true) return { allowed: true, requiresApproval: false, reason: '' }
  if (payload.approved === true || options.approved === true) return { allowed: true, requiresApproval: true, reason: '' }
  return {
    allowed: false,
    requiresApproval: true,
    highRisk: HIGH_RISK_METHODS.has(method),
    reason: `Computer Use action requires explicit approval: ${method}`,
  }
}

module.exports = { READ_METHODS, HIGH_RISK_METHODS, evaluateComputerUseAction }
