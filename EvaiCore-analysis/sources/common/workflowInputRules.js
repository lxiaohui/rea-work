const { workflowParameterExecutionValue } = require('./workflowPromptDefaults')
const isMissing = value => value === undefined || value === null || typeof value === 'string' && !value.trim()
const matches = (rule, values) => rule.values.includes(values[rule.parameterId])

function workflowParameterActive(parameter, values) {
  // Legacy text rules only governed validation. Explicit checkbox values opt in
  // to display conditions for other input types without changing old workflows.
  return parameter.type !== 'image' && !parameter.requiredWhen?.some(rule => rule.required !== undefined) || !parameter.requiredWhen?.length || parameter.required === true || parameter.requiresMask === true || parameter.requiredWhen.some(rule => matches(rule, values))
}

function workflowParameterRequired(parameter, values, parameters = []) {
  return parameter.required === true || parameter.requiresMask === true || Boolean(parameter.requiredWhen?.some(rule =>
    rule.required !== false && matches(rule, values) && (!rule.anyOf?.length || rule.anyOf.every(id => {
      const member = parameters.find(item => item.id === id)
      return isMissing(member ? workflowParameterExecutionValue(member, values[id]) : values[id]) || member && !workflowParameterActive(member, values)
    }))
  ))
}

function workflowInputRulesError(parameters) {
  const byId = new Map(parameters.map(parameter => [parameter.id, parameter]))
  for (const parameter of parameters) {
    if (parameter.requiredWhen === undefined) continue
    if (!Array.isArray(parameter.requiredWhen) || !parameter.requiredWhen.length) return '条件显示规则不能为空'
    for (const rule of parameter.requiredWhen) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule) || Object.keys(rule).some(key => !['parameterId', 'values', 'anyOf', 'required'].includes(key))) return '条件显示规则格式无效'
      if (rule.required !== undefined && typeof rule.required !== 'boolean') return '条件显示的是否必填必须为布尔值'
      const selector = byId.get(rule.parameterId)
      if (!selector || selector.id === parameter.id || !['enum', 'integer'].includes(selector.type) || !selector.validation?.values?.length) return '条件显示规则请选择有可选项的其他参数'
      if (!parameter.frontendOnly && selector.frontendOnly) return '工作流参数的显示条件不能依赖不会提交到 ComfyUI 的额外前端输入'
      if (!Array.isArray(rule.values) || !rule.values.length || new Set(rule.values).size !== rule.values.length || rule.values.some(value => !selector.validation.values.includes(value))) return '条件显示规则包含无效的条件选项'
      if (rule.anyOf !== undefined && (!Array.isArray(rule.anyOf) || rule.anyOf.length < 2 || new Set(rule.anyOf).size !== rule.anyOf.length || !rule.anyOf.includes(parameter.id) || rule.anyOf.some(id => !byId.has(id) || byId.get(id).type !== parameter.type))) return '至少一项规则请选择含当前参数的两个或更多同类型参数'
      if (!parameter.frontendOnly && rule.anyOf?.some(id => byId.get(id).frontendOnly)) return '工作流参数的至少一项规则不能由额外前端输入满足'
    }
  }
}

module.exports = { isMissing, workflowParameterActive, workflowParameterRequired, workflowInputRulesError }
