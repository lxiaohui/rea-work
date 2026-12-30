function hasBuiltinPrompt(parameter) {
  return parameter.promptMode === 'append' && ['prompt', 'string'].includes(parameter.type) && !parameter.frontendOnly
}

/** Canvas/Agent values contain only user text. The definition owns the prefix. */
function workflowParameterDefault(parameter) {
  return hasBuiltinPrompt(parameter) ? undefined : parameter.default
}

function workflowParameterExecutionValue(parameter, value) {
  if (!hasBuiltinPrompt(parameter)) return value
  // Preserve malformed inputs so normal parameter validation rejects them.
  if (value !== undefined && value !== null && typeof value !== 'string') return value
  const prefix = typeof parameter.default === 'string' ? parameter.default : ''
  const text = typeof value === 'string' ? value : ''
  if (!prefix.trim()) return text
  return text.trim() ? `${prefix}\n\n${text}` : prefix
}

function workflowExecutionParameters(parameters, values) {
  const result = { ...values }
  for (const parameter of parameters) {
    if (hasBuiltinPrompt(parameter)) result[parameter.id] = workflowParameterExecutionValue(parameter, values[parameter.id])
  }
  return result
}

module.exports = { hasBuiltinPrompt, workflowParameterDefault, workflowParameterExecutionValue, workflowExecutionParameters }
