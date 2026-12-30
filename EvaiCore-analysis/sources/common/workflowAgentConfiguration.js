const WORKFLOW_AGENT_CAPABILITIES = ['text-to-image', 'image-edit', 'upscale', 'cutout', 'text-to-video', 'image-to-video', 'start-end-frame']
const WORKFLOW_AGENT_ROLES = ['prompt', 'negative_prompt', 'reference_image', 'first_frame', 'last_frame', 'mask', 'width', 'height', 'duration', 'seed', 'aspect_ratio', 'resolution', 'reference_video', 'reference_audio']
const roleTypes = {
  prompt: ['prompt', 'string'], negative_prompt: ['prompt', 'string'],
  reference_image: ['image'], first_frame: ['image'], last_frame: ['image'], mask: ['image'],
  width: ['integer', 'number', 'enum'], height: ['integer', 'number', 'enum'], duration: ['integer', 'number', 'enum'],
  seed: ['seed', 'integer'], aspect_ratio: ['string', 'enum'], resolution: ['string', 'integer', 'enum'],
  reference_video: ['string'], reference_audio: ['string'],
}
const capabilityRoles = {
  'text-to-image': [['prompt']], 'image-edit': [['reference_image']], 'upscale': [['reference_image']], 'cutout': [['reference_image']],
  'text-to-video': [['prompt']], 'image-to-video': [['first_frame', 'reference_image']], 'start-end-frame': [['first_frame'], ['last_frame']],
}
const capabilityLabels = { 'text-to-image': '文生图', 'image-edit': '图片编辑', upscale: '高清放大', cutout: '抠图', 'text-to-video': '文生视频', 'image-to-video': '图生视频', 'start-end-frame': '首尾帧视频' }
const roleLabels = { prompt: '提示词', reference_image: '参考图片', first_frame: '首帧图片', last_frame: '尾帧图片' }
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))

function workflowAgentRoleAcceptsType(role, type) {
  return Boolean(roleTypes[role]?.includes(type))
}

function workflowAgentConfigurationError(agent, parameters) {
  if (agent === undefined) return null
  if (!object(agent) || Object.keys(agent).some(key => !['enabled', 'displayName', 'outputType', 'capabilities', 'parameterRoles'].includes(key))) return 'EvaiX 工作流配置包含无效字段'
  if (typeof agent.enabled !== 'boolean') return 'EvaiX 工作流启用状态必须为布尔值'
  if (agent.displayName !== undefined && (typeof agent.displayName !== 'string' || agent.displayName.trim().length > 80)) return '模型下拉显示名称请填写 80 字以内的文字'
  if (!['image', 'video'].includes(agent.outputType)) return 'EvaiX 工作流请选择图片或视频输出'
  if (!Array.isArray(agent.capabilities) || new Set(agent.capabilities).size !== agent.capabilities.length || agent.capabilities.some(item => !WORKFLOW_AGENT_CAPABILITIES.includes(item))) return 'EvaiX 工作流用途无效或重复'
  if (agent.capabilities.some(item => (item.endsWith('video') || item === 'start-end-frame') !== (agent.outputType === 'video'))) return 'EvaiX 工作流用途与输出类型不匹配'
  if (!object(agent.parameterRoles)) return 'EvaiX 参数用途必须为对象'
  const mappedRoles = Object.values(agent.parameterRoles)
  const byId = parameters === undefined ? null : new Map(parameters.map(item => [item.id, item]))
  for (const [id, role] of Object.entries(agent.parameterRoles)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) return 'EvaiX 参数用途包含无效参数 ID'
    if (!WORKFLOW_AGENT_ROLES.includes(role)) return `EvaiX 参数 ${id} 的用途无效`
    if (byId && !byId.has(id)) return `EvaiX 参数 ${id} 已不存在，请重新绑定用途`
    if (byId && !workflowAgentRoleAcceptsType(role, byId.get(id).type)) return `EvaiX 参数 ${id} 的类型不支持 ${role}`
    if (role !== 'reference_image' && mappedRoles.filter(item => item === role).length > 1) return `EvaiX 参数用途 ${role} 只能绑定一个参数`
  }
  if (agent.enabled) {
    if (!agent.capabilities.length) return '请为 EvaiX 工作流至少选择一种用途'
    for (const capability of agent.capabilities) {
      for (const alternatives of capabilityRoles[capability]) {
        if (!alternatives.some(role => mappedRoles.includes(role))) return `EvaiX 用途“${capabilityLabels[capability]}”需要绑定${alternatives.map(role => roleLabels[role]).join(' / ')}参数`
      }
    }
  }
  return null
}

function normalizeWorkflowAgentConfiguration(agent, parameters) {
  const error = workflowAgentConfigurationError(agent, parameters)
  if (error) throw new Error(error)
  if (agent === undefined) return undefined
  const displayName = agent.displayName?.trim()
  return { enabled: agent.enabled, ...(displayName ? { displayName } : {}), outputType: agent.outputType, capabilities: [...agent.capabilities], parameterRoles: { ...agent.parameterRoles } }
}

module.exports = { WORKFLOW_AGENT_CAPABILITIES, WORKFLOW_AGENT_ROLES, workflowAgentRoleAcceptsType, workflowAgentConfigurationError, normalizeWorkflowAgentConfiguration }
