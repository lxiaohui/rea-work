const bundledCatalog = require('../../../common/evaiImageModelCatalog.json')
const { dynamicImageSize } = require('../../../common/imageDynamicSize')
const { readEvaiOfficialLlmConfig } = require('../evaiOfficialLlmConfig')

const PRICE_KEYS = ['oneK', 'twoK', 'fourK']

function asString(value) {
  return String(value || '').trim()
}

function asStringArray(value) {
  return Array.isArray(value) ? value.map(asString).filter(Boolean) : []
}

function normalizedOptions(value, fallback = []) {
  const options = asStringArray(value).map((item) => item.toLowerCase())
  return options.length > 0 ? [...new Set(options)] : fallback
}

function normalizePricing(value, fallback) {
  const source = value && typeof value === 'object' ? value : {}
  const base = fallback && typeof fallback === 'object' ? fallback : {}
  const pricing = { unit: 'quota_per_image' }
  for (const key of PRICE_KEYS) {
    const numeric = Number(source[key] ?? base[key])
    if (Number.isFinite(numeric) && numeric >= 0) pricing[key] = numeric
  }
  return pricing
}

function normalizeImageModel(value, fallback = {}) {
  const id = asString(value?.id || fallback?.id)
  if (!id) return null
  return {
    ...fallback,
    ...value,
    id,
    displayName: asString(value?.displayName || fallback?.displayName || id),
    description: asString(value?.description || fallback?.description),
    capabilities: asStringArray(value?.capabilities).length > 0
      ? asStringArray(value.capabilities)
      : asStringArray(fallback?.capabilities),
    aspectRatios: normalizedOptions(value?.aspectRatios, normalizedOptions(fallback?.aspectRatios)),
    resolutions: normalizedOptions(value?.resolutions, normalizedOptions(fallback?.resolutions)),
    pricing: normalizePricing(value?.pricing, fallback?.pricing),
  }
}

function mergeImageModelCatalog(remoteModels) {
  const fallbackById = new Map(bundledCatalog.map((model) => [model.id, model]))
  // A synchronized imageModels array is the complete runtime catalog, including
  // an explicitly empty one. The bundled JSON only keeps first launch and
  // unavailable remote configuration functional.
  if (!Array.isArray(remoteModels)) {
    return bundledCatalog.map((model) => normalizeImageModel(model)).filter(Boolean)
  }
  const remote = remoteModels
  const seen = new Set()
  const result = []

  for (const model of remote) {
    const id = asString(model?.id)
    if (!id || seen.has(id)) continue
    const normalized = normalizeImageModel(model, fallbackById.get(id))
    if (!normalized) continue
    seen.add(id)
    result.push(normalized)
  }

  // The remote array controls display order; bundled metadata only fills missing fields.
  return result
}

function readImageModelCatalog() {
  const { config } = readEvaiOfficialLlmConfig()
  return mergeImageModelCatalog(config?.imageModels)
}

function imageModelById(modelId, catalog = readImageModelCatalog()) {
  const id = asString(modelId)
  return catalog.find((model) => model.id === id) || null
}

function imageModelParameterOptions(model = {}, parameters = {}) {
  const options = {
    aspectRatios: normalizedOptions(model.aspectRatios, ['auto']),
    resolutions: normalizedOptions(model.resolutions, ['1k']),
  }
  const ratio = asString(parameters.aspectRatio).toLowerCase()
  const resolution = parameters.resolution || (options.resolutions.includes('1k') ? '1k' : options.resolutions[0])
  if (ratio && !options.aspectRatios.includes(ratio) && dynamicImageSize(model, ratio, resolution)) options.aspectRatios.push(ratio)
  return options
}

function commonOptions(rows) {
  if (rows.length === 0) return []
  return rows[0].filter((value) => rows.every((row) => row.includes(value)))
}

function autoImageModelParameterOptions(catalog = readImageModelCatalog()) {
  catalog = catalog.filter(model => !model.local && model.protocol !== 'configured_comfyui_workflow' && model.enabled !== false && model.available !== false)
  const eligible = catalog.filter((model) => (
    normalizedOptions(model.aspectRatios).includes('auto')
  ))
  const source = eligible.length > 0 ? eligible : catalog
  return {
    aspectRatios: commonOptions(
      source.map((model) => imageModelParameterOptions(model).aspectRatios)
    ),
    resolutions: commonOptions(
      source.map((model) => imageModelParameterOptions(model).resolutions)
    ),
  }
}

function parametersFromOptions(options, value = {}, defaults = {}, requirements = {}) {
  const requestedAspectRatio = asString(requirements.aspectRatio).toLowerCase()
  const requestedResolution = asString(requirements.resolution).toLowerCase()
  const preferredAspectRatio = asString(value.aspectRatio).toLowerCase()
  const preferredResolution = asString(value.resolution).toLowerCase()
  const defaultAspectRatio = asString(defaults.aspectRatio).toLowerCase()
  const defaultResolution = asString(defaults.resolution).toLowerCase()
  const aspectRatio = requestedAspectRatio || preferredAspectRatio || defaultAspectRatio
  const resolution = requestedResolution || preferredResolution || defaultResolution
  return {
    aspectRatio: options.aspectRatios.includes(aspectRatio) ? aspectRatio : options.aspectRatios[0] || 'auto',
    resolution: options.resolutions.includes(resolution) ? resolution : options.resolutions[0] || '1k',
  }
}

function imageModelParameters(model, value = {}, requirements = {}) {
  const options = imageModelParameterOptions(model, {
    aspectRatio: requirements.aspectRatio || value.aspectRatio,
    resolution: requirements.resolution || value.resolution,
  })
  return parametersFromOptions(options, value, {
    aspectRatio: options.aspectRatios.includes('auto') ? 'auto' : options.aspectRatios[0],
    resolution: options.resolutions.includes('1k') ? '1k' : options.resolutions[0],
  }, requirements)
}

function autoImageModelParameters(catalog = readImageModelCatalog(), value = {}, requirements = {}) {
  const options = autoImageModelParameterOptions(catalog)
  return parametersFromOptions(options, value, { aspectRatio: 'auto', resolution: '1k' }, requirements)
}

function validateParameters(options, parameters = {}) {
  const aspectRatio = asString(parameters.aspectRatio).toLowerCase()
  const resolution = asString(parameters.resolution).toLowerCase()
  const reasons = []
  if (!options.aspectRatios.includes(aspectRatio)) reasons.push(`不支持 ${aspectRatio || '空'} 画面比例`)
  if (!options.resolutions.includes(resolution)) reasons.push(`不支持 ${(resolution || '空').toUpperCase()} 分辨率`)
  return { compatible: reasons.length === 0, reasons }
}

function validateImageModelParameters(model, parameters = {}) {
  return validateParameters(imageModelParameterOptions(model, parameters), parameters)
}

function validateAutoImageModelParameters(catalog, parameters = {}) {
  return validateParameters(autoImageModelParameterOptions(catalog), parameters)
}

module.exports = {
  autoImageModelParameterOptions,
  autoImageModelParameters,
  imageModelById,
  imageModelParameterOptions,
  imageModelParameters,
  mergeImageModelCatalog,
  normalizeImageModel,
  readImageModelCatalog,
  validateAutoImageModelParameters,
  validateImageModelParameters,
}
