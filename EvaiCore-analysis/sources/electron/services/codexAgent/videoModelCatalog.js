const bundledCatalog = require('../../../common/evaiVideoModelCatalog.json')
const { readEvaiOfficialLlmConfig } = require('../evaiOfficialLlmConfig')

function asString(value) {
  return String(value || '').trim()
}

function asStringArray(value) {
  return Array.isArray(value) ? value.map(asString).filter(Boolean) : []
}

function asNonNegativeInteger(value, fallback = 0) {
  const numeric = Number(value)
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : fallback
}

function normalizeDurationRule(value) {
  const source = value && typeof value === 'object' ? value : {}
  const values = Array.isArray(source.values)
    ? source.values.map(Number).filter((item) => Number.isInteger(item) && item > 0)
    : []
  if (values.length > 0) return { values: [...new Set(values)] }
  const min = Number(source.min)
  const max = Number(source.max)
  if (!Number.isInteger(min) || !Number.isInteger(max) || min <= 0 || max < min) return null
  const step = Number(source.step)
  return { min, max, step: Number.isInteger(step) && step > 0 ? step : 1 }
}

function normalizeDurationRules(value, fallback) {
  const source = value && typeof value === 'object' ? value : {}
  const base = fallback && typeof fallback === 'object' ? fallback : {}
  const defaultRule = normalizeDurationRule(source.default) || normalizeDurationRule(base.default)
  const byReferenceMode = {}
  const sourceModes = source.byReferenceMode && typeof source.byReferenceMode === 'object'
    ? source.byReferenceMode
    : {}
  const baseModes = base.byReferenceMode && typeof base.byReferenceMode === 'object'
    ? base.byReferenceMode
    : {}
  for (const mode of new Set([...Object.keys(baseModes), ...Object.keys(sourceModes)])) {
    const rule = normalizeDurationRule(sourceModes[mode]) || normalizeDurationRule(baseModes[mode])
    if (rule) byReferenceMode[mode] = rule
  }
  return {
    ...(defaultRule ? { default: defaultRule } : {}),
    ...(Object.keys(byReferenceMode).length > 0 ? { byReferenceMode } : {}),
  }
}

function normalizePricing(value, fallback) {
  const source = value && typeof value === 'object' ? value : {}
  const base = fallback && typeof fallback === 'object' ? fallback : {}
  const unit = asString(source.unit || base.unit)
  if (unit === 'quota_per_second') {
    const raw = source.byResolution && typeof source.byResolution === 'object'
      ? source.byResolution
      : base.byResolution
    const byResolution = {}
    for (const [resolution, amount] of Object.entries(raw || {})) {
      const quota = Number(amount)
      if (Number.isFinite(quota) && quota >= 0) byResolution[asString(resolution).toLowerCase()] = quota
    }
    return Object.keys(byResolution).length > 0 ? { unit, byResolution } : undefined
  }
  if (unit === 'quota_per_generation') {
    const raw = Array.isArray(source.tiers) ? source.tiers : base.tiers
    const tiers = (raw || []).map((tier) => ({
      resolutions: asStringArray(tier?.resolutions).map((item) => item.toLowerCase()),
      durations: Array.isArray(tier?.durations)
        ? tier.durations.map(Number).filter((item) => Number.isInteger(item) && item > 0)
        : [],
      quota: Number(tier?.quota),
    })).filter((tier) => tier.resolutions.length > 0 && tier.durations.length > 0 && Number.isFinite(tier.quota) && tier.quota >= 0)
    return tiers.length > 0 ? { unit, tiers } : undefined
  }
  return undefined
}

function normalizeVideoModel(value, fallback = {}) {
  const id = asString(value?.id || fallback?.id)
  if (!id) return null
  const sourceLimits = value?.inputLimits && typeof value.inputLimits === 'object' ? value.inputLimits : {}
  const baseLimits = fallback?.inputLimits && typeof fallback.inputLimits === 'object' ? fallback.inputLimits : {}
  const defaults = {
    ...(fallback?.defaults || {}),
    ...(value?.defaults || {}),
  }
  return {
    ...fallback,
    ...value,
    id,
    displayName: asString(value?.displayName || fallback?.displayName || id),
    description: asString(value?.description || fallback?.description),
    capability: 'video',
    local: value?.local === true || fallback?.local === true,
    protocol: asString(value?.protocol || fallback?.protocol || 'openai_video_chat'),
    capabilities: asStringArray(value?.capabilities).length > 0
      ? asStringArray(value.capabilities)
      : asStringArray(fallback?.capabilities),
    aspectRatios: (asStringArray(value?.aspectRatios).length > 0
      ? asStringArray(value.aspectRatios)
      : asStringArray(fallback?.aspectRatios)).map((item) => item.toLowerCase()),
    resolutions: (asStringArray(value?.resolutions).length > 0
      ? asStringArray(value.resolutions)
      : asStringArray(fallback?.resolutions)).map((item) => item.toLowerCase()),
    durationRules: normalizeDurationRules(value?.durationRules, fallback?.durationRules),
    referenceModes: (asStringArray(value?.referenceModes).length > 0
      ? asStringArray(value.referenceModes)
      : asStringArray(fallback?.referenceModes)).map((item) => item.toLowerCase()),
    inputLimits: {
      images: asNonNegativeInteger(sourceLimits.images, asNonNegativeInteger(baseLimits.images)),
      videos: asNonNegativeInteger(sourceLimits.videos, asNonNegativeInteger(baseLimits.videos)),
      audios: asNonNegativeInteger(sourceLimits.audios, asNonNegativeInteger(baseLimits.audios)),
    },
    defaults: {
      aspectRatio: asString(defaults.aspectRatio).toLowerCase(),
      resolution: asString(defaults.resolution).toLowerCase(),
      duration: asNonNegativeInteger(defaults.duration),
    },
    pricing: normalizePricing(value?.pricing, fallback?.pricing),
    ...(typeof value?.comfyuiAvailable === 'boolean' ? { comfyuiAvailable: value.comfyuiAvailable } : {}),
    ...(asString(value?.comfyuiUnavailableReason) ? { comfyuiUnavailableReason: asString(value.comfyuiUnavailableReason) } : {}),
  }
}

function mergeVideoModelCatalog(remoteModels) {
  const fallbackById = new Map(bundledCatalog.map((model) => [model.id, model]))
  const source = Array.isArray(remoteModels) ? remoteModels : bundledCatalog
  const seen = new Set()
  const result = []
  for (const model of source) {
    const id = asString(model?.id)
    if (!id || seen.has(id)) continue
    const normalized = normalizeVideoModel(model, fallbackById.get(id))
    if (!normalized) continue
    seen.add(id)
    result.push(normalized)
  }
  return result
}

function readVideoModelCatalog() {
  const { config } = readEvaiOfficialLlmConfig()
  return mergeVideoModelCatalog(config?.videoModels)
}

function videoModelById(modelId, catalog = readVideoModelCatalog()) {
  const id = asString(modelId)
  return catalog.find((model) => model.id === id) || null
}

function durationAllowed(rule, duration) {
  if (!rule || !duration) return true
  if (Array.isArray(rule.values)) return rule.values.includes(duration)
  return duration >= rule.min && duration <= rule.max && (duration - rule.min) % (rule.step || 1) === 0
}

function videoDurationValues(model, referenceMode = '') {
  const mode = asString(referenceMode).toLowerCase()
  const rule = model?.durationRules?.byReferenceMode?.[mode] || model?.durationRules?.default
  if (!rule) return []
  if (Array.isArray(rule.values)) return [...rule.values]
  const values = []
  for (let value = rule.min; value <= rule.max; value += rule.step || 1) values.push(value)
  return values
}

function videoModelParameterOptions(model, requirements = {}) {
  const referenceMode = asString(requirements.referenceMode ?? requirements.reference_mode).toLowerCase()
  const imageCount = asNonNegativeInteger(requirements.imageCount ?? requirements.image_count)
  const restrictedResolutions = imageCount > 0 && Array.isArray(model?.resolutionRules?.withImages)
    ? model.resolutionRules.withImages.map((value) => asString(value).toLowerCase())
    : null
  const resolutions = (model?.resolutions || []).filter((value) => (
    !restrictedResolutions || restrictedResolutions.includes(value)
  ))
  return {
    aspectRatios: [...(model?.aspectRatios || [])],
    resolutions,
    durations: videoDurationValues(model, referenceMode),
  }
}

function videoModelParameters(model, value = {}, requirements = {}) {
  if (!model) return { aspectRatio: '', resolution: '', duration: 0 }
  const referenceMode = asString(requirements.referenceMode ?? requirements.reference_mode).toLowerCase()
  const modeDefaults = referenceMode ? model.defaultsByReferenceMode?.[referenceMode] || {} : {}
  const defaults = { ...(model.defaults || {}), ...modeDefaults }
  const source = { ...defaults, ...(value || {}) }
  const options = videoModelParameterOptions(model, requirements)
  const requiredAspectRatio = asString(requirements.aspectRatio ?? requirements.aspect_ratio).toLowerCase()
  const requiredResolution = asString(requirements.resolution).toLowerCase()
  const requiredDuration = asNonNegativeInteger(requirements.duration)
  const aspectRatio = requiredAspectRatio || asString(source.aspectRatio ?? source.aspect_ratio).toLowerCase()
  const resolution = requiredResolution || asString(source.resolution).toLowerCase()
  const duration = requiredDuration || asNonNegativeInteger(source.duration)
  const defaultAspectRatio = asString(defaults.aspectRatio).toLowerCase()
  const defaultResolution = asString(defaults.resolution).toLowerCase()
  const defaultDuration = asNonNegativeInteger(defaults.duration)
  return {
    aspectRatio: options.aspectRatios.includes(aspectRatio)
      ? aspectRatio
      : options.aspectRatios.includes(defaultAspectRatio) ? defaultAspectRatio : options.aspectRatios[0] || '',
    resolution: options.resolutions.includes(resolution)
      ? resolution
      : options.resolutions.includes(defaultResolution) ? defaultResolution : options.resolutions[0] || '',
    duration: options.durations.includes(duration)
      ? duration
      : options.durations.includes(defaultDuration) ? defaultDuration : options.durations[0] || 0,
  }
}

function validateVideoModelParameters(model, value = {}, requirements = {}) {
  const parameters = {
    aspectRatio: asString(value.aspectRatio ?? value.aspect_ratio).toLowerCase(),
    resolution: asString(value.resolution).toLowerCase(),
    duration: asNonNegativeInteger(value.duration),
  }
  const options = videoModelParameterOptions(model, requirements)
  const reasons = []
  if (!parameters.aspectRatio || !options.aspectRatios.includes(parameters.aspectRatio)) {
    reasons.push(`不支持 ${parameters.aspectRatio || '空'} 比例`)
  }
  if (!parameters.resolution || !options.resolutions.includes(parameters.resolution)) {
    reasons.push(`不支持 ${(parameters.resolution || '空').toUpperCase()} 清晰度`)
  }
  if (!parameters.duration || !options.durations.includes(parameters.duration)) {
    reasons.push(`不支持 ${parameters.duration || '空'} 秒时长`)
  }
  const required = videoModelParameters(model, parameters, requirements)
  const hardAspectRatio = asString(requirements.aspectRatio ?? requirements.aspect_ratio).toLowerCase()
  const hardResolution = asString(requirements.resolution).toLowerCase()
  const hardDuration = asNonNegativeInteger(requirements.duration)
  if (hardAspectRatio && parameters.aspectRatio !== required.aspectRatio) reasons.push(`本次任务要求 ${hardAspectRatio} 比例`)
  if (hardResolution && parameters.resolution !== required.resolution) reasons.push(`本次任务要求 ${hardResolution.toUpperCase()} 清晰度`)
  if (hardDuration && parameters.duration !== required.duration) reasons.push(`本次任务要求 ${hardDuration} 秒时长`)
  return { compatible: reasons.length === 0, reasons: [...new Set(reasons)], parameters }
}

function videoModelCompatibility(model, requirements = {}) {
  if (!model) return { compatible: false, reasons: ['模型当前不可用'] }
  const reasons = []
  const imageCount = asNonNegativeInteger(requirements.imageCount ?? requirements.image_count)
  const videoCount = asNonNegativeInteger(requirements.videoCount ?? requirements.video_count)
  const audioCount = asNonNegativeInteger(requirements.audioCount ?? requirements.audio_count)
  const referenceMode = asString(requirements.referenceMode ?? requirements.reference_mode).toLowerCase()
  const aspectRatio = asString(requirements.aspectRatio ?? requirements.aspect_ratio).toLowerCase()
  const resolution = asString(requirements.resolution).toLowerCase()
  const duration = asNonNegativeInteger(requirements.duration)
  const generateAudio = requirements.generateAudio === true || requirements.generate_audio === true
  const realPersonMode = requirements.realPersonMode === true || requirements.real_person_mode === true
  const returnLastFrame = requirements.returnLastFrame === true || requirements.return_last_frame === true
  const capabilities = new Set(model.capabilities || [])
  const limits = model.inputLimits || {}

  if (imageCount > (limits.images || 0)) reasons.push(`最多支持 ${limits.images || 0} 张图片`)
  if (videoCount > (limits.videos || 0)) reasons.push(limits.videos ? `最多支持 ${limits.videos} 个视频` : '不支持视频参考')
  if (audioCount > (limits.audios || 0)) reasons.push(limits.audios ? `最多支持 ${limits.audios} 个音频` : '不支持音频参考')
  if (videoCount > 0 && !capabilities.has('video-reference')) reasons.push('不支持视频参考')
  if (audioCount > 0 && !capabilities.has('audio-reference')) reasons.push('不支持音频参考')
  if (referenceMode && !(model.referenceModes || []).includes(referenceMode)) reasons.push(`不支持 ${referenceMode} 模式`)
  if (referenceMode === 'frame') {
    if (imageCount < 1 || imageCount > 2) reasons.push('首尾帧模式需要 1 至 2 张图片')
    if (imageCount === 2 && !capabilities.has('start-end-frame')) reasons.push('不支持尾帧')
    if (videoCount > 0 || audioCount > 0) reasons.push('首尾帧模式不能使用视频或音频')
  }
  if (referenceMode === 'reference' && imageCount + videoCount + audioCount === 0) {
    reasons.push('参考模式至少需要一项素材')
  }
  if (imageCount === 0 && videoCount === 0 && audioCount === 0 && !capabilities.has('text-to-video')) {
    reasons.push('需要至少一张参考图片')
  }
  if (aspectRatio && aspectRatio !== 'auto' && !(model.aspectRatios || []).includes(aspectRatio)) {
    reasons.push(`不支持 ${aspectRatio} 比例`)
  }
  if (resolution && resolution !== 'auto' && !(model.resolutions || []).includes(resolution)) {
    reasons.push(`不支持 ${resolution.toUpperCase()} 清晰度`)
  }
  const imageResolutions = model.resolutionRules?.withImages
  if (imageCount > 0 && resolution && Array.isArray(imageResolutions) && !imageResolutions.includes(resolution)) {
    reasons.push(`图生视频仅支持 ${imageResolutions.map((item) => item.toUpperCase()).join('、')}`)
  }
  const durationRule = model.durationRules?.byReferenceMode?.[referenceMode] || model.durationRules?.default
  if (duration && !durationAllowed(durationRule, duration)) reasons.push(`不支持 ${duration} 秒时长`)
  if (generateAudio && !capabilities.has('audio-generation')) reasons.push('不支持生成音频')
  if (realPersonMode && !capabilities.has('real-person-mode')) reasons.push('不支持真人模式')
  if (returnLastFrame && !capabilities.has('return-last-frame')) reasons.push('不支持返回尾帧')

  return { compatible: reasons.length === 0, reasons: [...new Set(reasons)] }
}

module.exports = {
  mergeVideoModelCatalog,
  normalizeVideoModel,
  readVideoModelCatalog,
  validateVideoModelParameters,
  videoModelById,
  videoModelCompatibility,
  videoModelParameterOptions,
  videoModelParameters,
  videoDurationValues,
}
