const { normalizeWorkflowAgentConfiguration, workflowAgentRoleAcceptsType } = require('../../../common/workflowAgentConfiguration')

function workflowAgentContract(detail) {
  const parameters = detail.parameters || []
  const declared = normalizeWorkflowAgentConfiguration(detail.agent, parameters)
  if (declared?.enabled) return declared
  const kinds = [...new Set((detail.outputs || []).map(output => output.kind).filter(kind => ['image', 'video'].includes(kind)))]
  const outputType = declared?.outputType || (kinds.length === 1 ? kinds[0] : null)
  if (!outputType) throw Object.assign(new Error('工作流输出类型未确定，请先检查已发布的图片或视频输出'), { code: 'OUTPUT_NOT_CONFIGURED' })
  const parameterRoles = { ...declared?.parameterRoles }
  const occupied = new Set(Object.values(parameterRoles))
  const add = (parameter, role) => {
    if (!parameterRoles[parameter.id] && workflowAgentRoleAcceptsType(role, parameter.type) && (role === 'reference_image' || !occupied.has(role))) {
      parameterRoles[parameter.id] = role
      occupied.add(role)
    }
  }
  for (const parameter of parameters) {
    if (parameter.frontendOnly) continue
    const label = `${parameter.id} ${parameter.label || ''}`.toLowerCase()
    if (parameter.type === 'image') {
      add(parameter, /mask|遮罩|蒙版/.test(label) ? 'mask'
        : outputType === 'video' && /last[ _-]?(?:image|frame)|尾帧|末帧/.test(label) ? 'last_frame'
          : outputType === 'video' && /first[ _-]?(?:image|frame)|首帧/.test(label) ? 'first_frame' : 'reference_image')
    } else if (parameter.type === 'prompt') {
      add(parameter, /negative|负向|反向/.test(label) ? 'negative_prompt' : 'prompt')
    } else {
      const controls = [
        ['negative_prompt', /negative[ _-]?prompt|负向提示|反向提示/],
        ['prompt', /\b(?:prompt|positive_prompt)\b|提示词/],
        ['seed', /\bseed\b|随机种子/], ['aspect_ratio', /aspect[ _-]?ratio|画面比例|宽高比/],
        ['resolution', /\bresolution\b|分辨率/], ['width', /\bwidth\b|宽度/], ['height', /\bheight\b|高度/],
        ['duration', /\bduration\b|时长/], ['reference_video', /reference[ _-]?video|参考视频/], ['reference_audio', /reference[ _-]?audio|参考音频/],
      ]
      const role = controls.find(([, pattern]) => pattern.test(label))?.[0]
      if (role) add(parameter, role)
      else if (parameter.type === 'seed') add(parameter, 'seed')
    }
  }
  const roles = Object.values(parameterRoles)
  const images = parameters.filter(parameter => ['reference_image', 'first_frame', 'last_frame'].includes(parameterRoles[parameter.id]))
  const capabilities = new Set(declared?.capabilities || [])
  if (outputType === 'image') {
    if (images.length) capabilities.add('image-edit')
    if (roles.includes('prompt') && !images.some(parameter => parameter.required)) capabilities.add('text-to-image')
    const name = `${detail.groupName || ''} ${detail.name || ''}`
    if (images.length && /抠图|背景移除|移除背景|cut[ _-]*out|rembg|remove[ _-]*background/i.test(name)) capabilities.add('cutout')
    if (images.length && /超分|放大|upscal|super.?resol/i.test(name)) capabilities.add('upscale')
  } else {
    if (roles.includes('prompt') && !images.some(parameter => parameter.required)) capabilities.add('text-to-video')
    if (images.length) capabilities.add('image-to-video')
    if (roles.includes('first_frame') && roles.includes('last_frame')) capabilities.add('start-end-frame')
  }
  // Inferred contracts can have no generic task capability. The exact published
  // parameter IDs still allow explicit workflow use; unknown strings stay unmapped.
  return { enabled: true, ...(declared?.displayName ? { displayName: declared.displayName } : {}), outputType, capabilities: [...capabilities], parameterRoles }
}

const identity = model => [model.name, model.displayName, model.workflow?.agent?.displayName].filter(Boolean).join(' ')
const isQwenImageWorkflow = model => /qwen[\s._-]*image[\s._-]*2/i.test(identity(model))
const preference = model => /flux[\s._-]*2/i.test(identity(model)) ? 2 : isQwenImageWorkflow(model) ? -1 : 0
const compareWorkflowPreference = (left, right) => Number(right.available === true) - Number(left.available === true) || preference(right) - preference(left)

module.exports = { workflowAgentContract, compareWorkflowPreference, isQwenImageWorkflow }
