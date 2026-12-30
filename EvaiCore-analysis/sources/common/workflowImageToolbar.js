const IMAGE_TOOLBAR_ANCHORS = ['delete', 'download', 'replace', 'paint', 'washWorkflow', 'crop', 'split', 'compare', 'copyPrompt', 'saveAsset', 'referenceToConversation']
const IMAGE_TOOLBAR_POSITIONS = IMAGE_TOOLBAR_ANCHORS.flatMap(anchor => [`before:${anchor}`, `after:${anchor}`])
const PARAMETER_ID_RE = /^(?!(?:__proto__|prototype|constructor)$)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function workflowImageToolbarError(value) {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['enabled', 'label', 'position', 'imageParameterId'].includes(key))) return '图片工具栏配置包含无效字段'
  if (typeof value.enabled !== 'boolean') return '图片工具栏启用状态必须为布尔值'
  if (value.label !== undefined && (typeof value.label !== 'string' || value.label.trim().length > 20)) return '工具栏按钮名称请填写 20 字以内的文字'
  if (value.position !== undefined && !IMAGE_TOOLBAR_POSITIONS.includes(value.position)) return '图片工具栏显示位置无效'
  if (value.imageParameterId !== undefined && (typeof value.imageParameterId !== 'string' || !PARAMETER_ID_RE.test(value.imageParameterId.trim()))) return '图片工具栏底图参数 ID 无效'
  return null
}

function normalizeWorkflowImageToolbar(value) {
  const error = workflowImageToolbarError(value)
  if (error) throw new Error(error)
  if (value === undefined) return undefined
  const label = value.label?.trim()
  return { enabled: value.enabled, ...(label ? { label } : {}), position: value.position || 'after:paint', ...(value.imageParameterId ? { imageParameterId: value.imageParameterId.trim() } : {}) }
}

function imageToolbarInputParameters(parameters) {
  return parameters.filter(parameter => !parameter.frontendOnly && (parameter.type === 'image' || parameter.upload === 'image') && (!parameter.upload || parameter.upload === 'image'))
}

function resolveImageToolbarInput(parameters, imageParameterId) {
  const inputs = imageToolbarInputParameters(parameters)
  if (imageParameterId) return inputs.find(parameter => parameter.id === imageParameterId)
  return inputs.length === 1 ? inputs[0] : undefined
}

module.exports = { IMAGE_TOOLBAR_ANCHORS, IMAGE_TOOLBAR_POSITIONS, workflowImageToolbarError, normalizeWorkflowImageToolbar, imageToolbarInputParameters, resolveImageToolbarInput }
