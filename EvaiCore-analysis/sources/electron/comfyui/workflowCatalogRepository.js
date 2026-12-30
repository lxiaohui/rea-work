const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { ModelScopeClient } = require('../modelscope/modelScopeClient')
const { normalizeWorkflowAgentConfiguration } = require('../../common/workflowAgentConfiguration')
const { normalizeWorkflowImageToolbar } = require('../../common/workflowImageToolbar')
const { mergeWorkflowCatalogUi, WORKFLOW_UI_FILE } = require('../../common/workflowCatalogUi')

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const INPUT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,127}$/
const SHA256_RE = /^[a-f0-9]{64}$/
const PARAMETER_TYPES = new Set(['string', 'integer', 'number', 'boolean', 'enum', 'seed', 'prompt', 'image', 'model', 'template'])
const STRING_TYPES = new Set(['string', 'prompt', 'image', 'model', 'template'])
const TEMPLATE_SOURCES = new Set(['architecture', 'landscape', 'interior', 'commercial', 'aerial', 'plan'])
const INTEGER_TYPES = new Set(['integer', 'seed'])
const DEFAULT_FETCH_TIMEOUT_MS = 10_000
const DEFAULT_CATALOG_MAX_AGE_MS = 30 * 60_000
const CATALOG_RETRY_DELAY_MS = 30_000

class ComfyUIWorkflowCatalogError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'ComfyUIWorkflowCatalogError'
    this.code = code
    this.details = details
  }
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} must be an object`)
  }
  return value
}

function allowedKeys(value, allowed, field) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} contains unsupported fields: ${unknown.join(', ')}`)
}

function string(value, field, { optional = false } = {}) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized && !optional) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} is required`)
  return normalized
}

function identifier(value, field) {
  const normalized = string(value, field)
  if (!ID_RE.test(normalized)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid ${field}`)
  return normalized
}

function nodeIdentifier(value, field) {
  const normalized = string(value, field)
  if (!NODE_ID_RE.test(normalized)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid ${field}`)
  return normalized
}

function positiveInteger(value, field) {
  const normalized = Number(value)
  if (!Number.isSafeInteger(normalized) || normalized < 1) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} must be a positive integer`)
  }
  return normalized
}

function sha256(value, field) {
  const normalized = string(value, field).replace(/^sha256:/i, '').toLowerCase()
  if (!SHA256_RE.test(normalized)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid SHA256 for ${field}`)
  return normalized
}

function httpUrl(value, field) {
  const normalized = string(value, field)
  let parsed
  try {
    parsed = new URL(normalized)
  } catch {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid URL for ${field}`)
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} must use HTTP or HTTPS`)
  }
  return normalized
}

function isoDate(value, field) {
  const normalized = string(value, field)
  if (!Number.isFinite(Date.parse(normalized))) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} must be an ISO-8601 date`)
  return normalized
}

function safeRelativePath(value, field, { allowSlash = true } = {}) {
  const normalized = string(value, field).replace(/\\/g, '/')
  const segments = normalized.split('/')
  const valid = segments.length > 0
    && (allowSlash || segments.length === 1)
    && segments.every((segment) => /^[A-Za-z0-9一-鿿][A-Za-z0-9一-鿿._ ()+-]{0,255}$/.test(segment) && segment !== '.' && segment !== '..')
  if (!valid) throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid ${field}`)
  return normalized
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function normalizeDocument(raw, field) {
  const document = object(raw, field)
  allowedKeys(document, ['url', 'sha256'], field)
  return {
    url: httpUrl(document.url, `${field}.url`),
    sha256: sha256(document.sha256, `${field}.sha256`),
  }
}

function normalizeDetailReference(raw, field) {
  const reference = object(raw, field)
  allowedKeys(reference, ['url', 'sha256'], field)
  return {
    url: httpUrl(reference.url, `${field}.url`),
    sha256: sha256(reference.sha256, `${field}.sha256`),
  }
}

function normalizeValidation(raw, type, field) {
  const validation = raw === undefined ? {} : object(raw, field)
  allowedKeys(validation, ['minimum', 'maximum', 'step', 'minLength', 'maxLength', 'pattern', 'values'], field)
  const result = {}

  if (type === 'number' || INTEGER_TYPES.has(type)) {
    if (validation.minimum !== undefined) {
      result.minimum = Number(validation.minimum)
      if (!Number.isFinite(result.minimum)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.minimum must be finite`)
    }
    if (validation.maximum !== undefined) {
      result.maximum = Number(validation.maximum)
      if (!Number.isFinite(result.maximum)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.maximum must be finite`)
    }
    if (result.minimum !== undefined && result.maximum !== undefined && result.minimum > result.maximum) {
      throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.minimum must not exceed maximum`)
    }
    if (validation.step !== undefined) {
      result.step = Number(validation.step)
      if (!Number.isFinite(result.step) || result.step <= 0) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.step must be positive`)
    }
  } else if (validation.minimum !== undefined || validation.maximum !== undefined || validation.step !== undefined) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} contains numeric rules for a non-numeric parameter`)
  }

  if (STRING_TYPES.has(type)) {
    for (const name of ['minLength', 'maxLength']) {
      if (validation[name] === undefined) continue
      result[name] = Number(validation[name])
      if (!Number.isSafeInteger(result[name]) || result[name] < 0) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.${name} must be a non-negative integer`)
    }
    if (result.minLength !== undefined && result.maxLength !== undefined && result.minLength > result.maxLength) {
      throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.minLength must not exceed maxLength`)
    }
    if (validation.pattern !== undefined) {
      result.pattern = string(validation.pattern, `${field}.pattern`)
      try { new RegExp(result.pattern) } catch { throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.pattern must be a valid regular expression`) }
    }
  } else if (validation.minLength !== undefined || validation.maxLength !== undefined || validation.pattern !== undefined) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} contains string rules for a non-string parameter`)
  }

  if (type === 'enum' || type === 'integer' && validation.values !== undefined) {
    if (!Array.isArray(validation.values) || validation.values.length === 0) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.values is required`)
    const values = [...validation.values]
    if (values.some((value) => !['string', 'number'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) || new Set(values).size !== values.length) {
      throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.values must contain unique strings or finite numbers`)
    }
    result.values = values
    if (type === 'integer') {
      if (values.some((value) => !Number.isSafeInteger(value))) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.values must contain safe integers`)
      for (const value of values) {
        validateParameterValue(value, type, result, `${field}.values`)
        if (result.step) {
          const steps = (value - (result.minimum ?? 0)) / result.step
          if (Math.abs(steps - Math.round(steps)) > 1e-8) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.values does not match step`)
        }
      }
    }
  } else if (validation.values !== undefined) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.values is only valid for enum or integer parameters`)
  }
  return result
}

function validateParameterValue(value, type, validation, field) {
  if (value === undefined) return undefined
  const typeValid = STRING_TYPES.has(type)
    ? typeof value === 'string'
    : INTEGER_TYPES.has(type)
      ? Number.isSafeInteger(value)
      : type === 'number'
        ? typeof value === 'number' && Number.isFinite(value)
        : type === 'boolean'
          ? typeof value === 'boolean'
          : type === 'enum' && validation.values.includes(value)
  if (!typeValid) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} does not match parameter type ${type}`)
  if (validation.values?.length && !validation.values.includes(value)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} is not one of the allowed values`)
  if (validation.minimum !== undefined && value < validation.minimum) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} is below minimum`)
  if (validation.maximum !== undefined && value > validation.maximum) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} exceeds maximum`)
  if (validation.minLength !== undefined && value.length < validation.minLength) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} is shorter than minLength`)
  if (validation.maxLength !== undefined && value.length > validation.maxLength) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} exceeds maxLength`)
  if (validation.pattern !== undefined && !new RegExp(validation.pattern).test(value)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} does not match pattern`)
  return value
}

function normalizeParameter(raw, index, workflowKey) {
  const field = `${workflowKey}.parameters[${index}]`
  const parameter = object(raw, field)
  allowedKeys(parameter, ['id', 'label', 'description', 'type', 'upload', 'required', 'requiredWhen', 'requiresMask', 'default', 'promptMode', 'validation', 'options', 'mappings', 'frontendOnly', 'gallery', 'templateSources'], field)
  const id = identifier(parameter.id, `${field}.id`)
  const type = string(parameter.type, `${field}.type`)
  if (!PARAMETER_TYPES.has(type)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `Unsupported parameter type for ${workflowKey}.parameters.${id}`)
  if (parameter.upload !== undefined && (!['image', 'video', 'audio'].includes(parameter.upload) || !['string', 'image'].includes(type) || type === 'image' && parameter.upload !== 'image')) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.upload must declare media on a string or matching image parameter`)
  }
  if (type === 'template') {
    if (parameter.frontendOnly !== true) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.template requires frontendOnly true`)
    if (parameter.gallery !== undefined) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.gallery is unavailable for template parameters`)
    if (!Array.isArray(parameter.templateSources) || !parameter.templateSources.length || new Set(parameter.templateSources).size !== parameter.templateSources.length || parameter.templateSources.some(source => !TEMPLATE_SOURCES.has(source))) {
      throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.templateSources must contain unique supported template libraries`)
    }
  } else if (parameter.templateSources !== undefined) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.templateSources requires a template parameter`)
  if (parameter.promptMode !== undefined && (parameter.promptMode !== 'append' || !['prompt', 'string'].includes(type) || parameter.frontendOnly)) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.promptMode must be append on a bound text parameter`)
  }
  if (parameter.required !== undefined && typeof parameter.required !== 'boolean') throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.required must be boolean`)
  if (parameter.requiresMask !== undefined && (typeof parameter.requiresMask !== 'boolean' || type !== 'image')) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.requiresMask must be a boolean on an image parameter`)
  }
  for (const flag of ['frontendOnly', 'gallery']) {
    if (parameter[flag] !== undefined && typeof parameter[flag] !== 'boolean') throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.${flag} must be boolean`)
  }
  if (parameter.gallery && type !== 'image') throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.gallery requires an image parameter`)
  if (parameter.frontendOnly && ['seed', 'model'].includes(type)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.frontendOnly does not support ${type}`)
  const validation = normalizeValidation(parameter.validation, type, `${field}.validation`)
  let options
  if (parameter.options !== undefined) {
    if (!['integer', 'enum'].includes(type) || !Array.isArray(parameter.options)) {
      throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.options must be an array on an integer or enum parameter`)
    }
    const seenValues = new Set()
    options = parameter.options.map((rawOption, optionIndex) => {
      const optionField = `${field}.options[${optionIndex}]`
      const option = object(rawOption, optionField)
      allowedKeys(option, ['value', 'label'], optionField)
      if (!validation.values?.includes(option.value) || seenValues.has(option.value)) {
        throw new ComfyUIWorkflowCatalogError('VALIDATION', `${optionField}.value must reference a unique allowed value`)
      }
      seenValues.add(option.value)
      return { value: option.value, label: string(option.label, `${optionField}.label`) }
    })
  }
  const mappings = Array.isArray(parameter.mappings) ? parameter.mappings : []
  if (!Array.isArray(parameter.mappings)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.mappings must be an array`)
  if (parameter.frontendOnly && mappings.length) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.frontendOnly cannot bind ComfyUI inputs`)
  if (!parameter.frontendOnly && mappings.length === 0) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.mappings is required`)
  const seen = new Set()
  const normalizedMappings = mappings.map((rawMapping, mappingIndex) => {
    const mappingField = `${field}.mappings[${mappingIndex}]`
    const mapping = object(rawMapping, mappingField)
    allowedKeys(mapping, ['nodeId', 'inputName', 'valueType'], mappingField)
    const nodeId = nodeIdentifier(mapping.nodeId, `${mappingField}.nodeId`)
    const inputName = string(mapping.inputName, `${mappingField}.inputName`)
    if (!INPUT_NAME_RE.test(inputName)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid ${mappingField}.inputName`)
    const valueType = string(mapping.valueType, `${mappingField}.valueType`)
    if (valueType !== type) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${mappingField}.valueType must match parameter type ${type}`)
    const key = `${nodeId}:${inputName}`
    if (seen.has(key)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `Duplicate parameter mapping ${key}`)
    seen.add(key)
    return { nodeId, inputName, valueType }
  })
  return {
    id,
    label: string(parameter.label, `${field}.label`, { optional: true }) || id,
    description: string(parameter.description, `${field}.description`, { optional: true }) || undefined,
    type,
    ...(parameter.upload !== undefined ? { upload: parameter.upload } : {}),
    required: parameter.required === true,
    ...(parameter.requiredWhen !== undefined ? { requiredWhen: structuredClone(parameter.requiredWhen) } : {}),
    ...(parameter.frontendOnly !== undefined ? { frontendOnly: parameter.frontendOnly } : {}),
    ...(parameter.gallery !== undefined ? { gallery: parameter.gallery } : {}),
    ...(type === 'template' ? { templateSources: [...parameter.templateSources] } : {}),
    ...(parameter.requiresMask !== undefined ? { requiresMask: parameter.requiresMask } : {}),
    ...(parameter.promptMode !== undefined ? { promptMode: parameter.promptMode } : {}),
    default: validateParameterValue(parameter.default, type, parameter.promptMode === 'append' ? { maxLength: validation.maxLength } : validation, `${field}.default`),
    validation,
    ...(options !== undefined ? { options } : {}),
    mappings: normalizedMappings,
  }
}

function normalizeModel(raw, index, workflowKey) {
  const field = `${workflowKey}.models[${index}]`
  const model = object(raw, field)
  allowedKeys(model, ['modelId', 'source', 'targetDirectory', 'filename', 'sizeBytes', 'sha256'], field)
  const source = object(model.source, `${field}.source`)
  allowedKeys(source, ['provider', 'repoType', 'repoId', 'revision', 'filePath'], `${field}.source`)
  if (source.provider !== 'modelscope') throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.source.provider must be modelscope`)
  if (!['model', 'dataset', 'aigc'].includes(source.repoType)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.source.repoType is invalid`)
  const repoId = string(source.repoId, `${field}.source.repoId`)
  if (!/^[^/\s]+\/[^/\s]+$/.test(repoId)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.source.repoId must be owner/repo`)
  return {
    modelId: identifier(model.modelId, `${field}.modelId`),
    source: {
      provider: 'modelscope',
      repoType: source.repoType,
      repoId,
      revision: string(source.revision, `${field}.source.revision`),
      filePath: safeRelativePath(source.filePath, `${field}.source.filePath`),
    },
    targetDirectory: safeRelativePath(model.targetDirectory, `${field}.targetDirectory`),
    filename: safeRelativePath(model.filename, `${field}.filename`, { allowSlash: false }),
    sizeBytes: positiveInteger(model.sizeBytes, `${field}.sizeBytes`),
    sha256: sha256(model.sha256, `${field}.sha256`),
  }
}

function normalizeOutput(raw, index, workflowKey) {
  const field = `${workflowKey}.outputs[${index}]`
  const output = object(raw, field)
  allowedKeys(output, ['nodeId', 'label', 'kind'], field)
  if (output.kind !== undefined && !['image', 'video', 'audio', 'text'].includes(output.kind)) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.kind is invalid`)
  }
  return {
    nodeId: nodeIdentifier(output.nodeId, `${field}.nodeId`),
    label: string(output.label, `${field}.label`, { optional: true }) || undefined,
    ...(output.kind ? { kind: output.kind } : {}),
  }
}

const VARIANT_FIELDS = ['groupId', 'groupName', 'variantName', 'recommendedVramGb', 'isDefaultVariant']

function normalizeVariantMetadata(workflow, key) {
  if (workflow.groupId === undefined) {
    if (VARIANT_FIELDS.some((field) => workflow[field] !== undefined)) {
      throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}.groupId is required for variant metadata`)
    }
    return {}
  }
  const metadata = {
    groupId: identifier(workflow.groupId, `${key}.groupId`),
    groupName: string(workflow.groupName, `${key}.groupName`),
    variantName: string(workflow.variantName, `${key}.variantName`),
  }
  if (workflow.recommendedVramGb !== undefined) {
    if (typeof workflow.recommendedVramGb !== 'number' || !Number.isFinite(workflow.recommendedVramGb) || workflow.recommendedVramGb <= 0) {
      throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}.recommendedVramGb must be a positive finite number`)
    }
    metadata.recommendedVramGb = workflow.recommendedVramGb
  }
  if (workflow.isDefaultVariant !== undefined) {
    if (typeof workflow.isDefaultVariant !== 'boolean') throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}.isDefaultVariant must be boolean`)
    metadata.isDefaultVariant = workflow.isDefaultVariant
  }
  return metadata
}

function normalizeCloudScheme(value, key) {
  if (value === undefined) return undefined
  const label = `${key}.cloudScheme`
  const scheme = object(value, label)
  allowedKeys(scheme, ['modelId', 'computeCost', 'instanceType', 'resolution'], label)
  const modelId = string(scheme.modelId, `${label}.modelId`)
  if (modelId.length > 128) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.modelId is too long`)
  const cost = (value) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.computeCost must be a finite non-negative number`)
    return value
  }
  if (scheme.instanceType !== undefined && !['default', 'plus', 'ultra'].includes(scheme.instanceType)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.instanceType is invalid`)
  const normalized = { modelId, ...(scheme.instanceType !== undefined ? { instanceType: scheme.instanceType } : {}) }
  if (scheme.computeCost !== undefined) normalized.computeCost = cost(scheme.computeCost)
  if (scheme.resolution !== undefined) {
    const rule = object(scheme.resolution, `${label}.resolution`)
    allowedKeys(rule, ['parameterId', 'options'], `${label}.resolution`)
    if (!Array.isArray(rule.options) || !rule.options.length) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.resolution.options must not be empty`)
    const seen = new Set()
    normalized.resolution = { parameterId: identifier(rule.parameterId, `${label}.resolution.parameterId`), options: rule.options.map((item) => {
      const option = object(item, `${label}.resolution.options`)
      allowedKeys(option, ['value', 'resolution', 'computeCost'], `${label}.resolution.options`)
      if (!(typeof option.value === 'string' && option.value.length > 0) && !(typeof option.value === 'number' && Number.isFinite(option.value))) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.resolution option value is invalid`)
      if (seen.has(option.value)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.resolution has duplicate values`)
      seen.add(option.value)
      return { value: option.value, resolution: string(option.resolution, `${label}.resolution.key`), computeCost: cost(option.computeCost) }
    }) }
  } else if (normalized.computeCost === undefined) cost(undefined)
  return normalized
}

function validateCloudBinding(scheme, parameters, key) {
  if (!scheme?.resolution) return
  const parameter = parameters.find((item) => item.id === scheme.resolution.parameterId)
  const values = parameter?.validation?.values
  if (!parameter || !['integer', 'enum'].includes(parameter.type) || !Array.isArray(values) || !values.length || values.some((value) => !scheme.resolution.options.some((item) => item.value === value))) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}.cloudScheme.resolution must cover every value of a discrete parameter`)
  }
}


const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
function preprocessingUrl(value, field, { optional = false } = {}) {
  const url = string(value, field, { optional })
  if (!url && optional) return ''
  if (/[\\\s]/.test(url)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid ${field}`)
  let parsed
  try { parsed = new URL(url, 'https://www.openevai.com') } catch { throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid ${field}`) }
  const relative = url.startsWith('/image/') || url.startsWith('/evai-api/')
  let decoded
  try { decoded = decodeURIComponent(url.split('?')[0]) } catch { throw new ComfyUIWorkflowCatalogError('VALIDATION', `Invalid ${field}`) }
  if ((!relative && !url.startsWith('https://')) || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash || decoded.split('/').some(part => part === '.' || part === '..') || /[\\\s]/.test(decoded)) {
    throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} must be an HTTPS URL or Evai API path without credentials or fragments`)
  }
  return url
}

function normalizePreprocessing(raw, parameters, key) {
  if (raw === undefined) return undefined
  const field = `${key}.preprocessing`
  const config = object(raw, field)
  allowedKeys(config, ['url', 'selector', 'inputs', 'outputs'], field)
  const definitions = new Map(parameters.map(parameter => [parameter.id, parameter]))
  const parameterRef = (value, label) => {
    const id = identifier(value, label)
    const parameter = definitions.get(id)
    if (!parameter) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label} references an unknown parameter`)
    return parameter
  }
  const result = { url: preprocessingUrl(config.url, `${field}.url`, { optional: config.selector !== undefined }) }
  if (config.selector !== undefined) {
    const selector = object(config.selector, `${field}.selector`)
    allowedKeys(selector, ['parameterId', 'routes'], `${field}.selector`)
    const parameter = parameterRef(selector.parameterId, `${field}.selector.parameterId`)
    if (!['enum', 'integer'].includes(parameter.type) || !parameter.validation.values?.length) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.selector requires discrete enum or integer values`)
    if (!Array.isArray(selector.routes) || selector.routes.length !== parameter.validation.values.length) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field}.selector.routes must cover all values`)
    const seen = new Set()
    result.selector = { parameterId: parameter.id, routes: selector.routes.map((rawRoute, index) => {
      const label = `${field}.selector.routes[${index}]`
      const route = object(rawRoute, label)
      allowedKeys(route, ['value', 'url'], label)
      if (!parameter.validation.values.includes(route.value) || seen.has(route.value)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.value must reference a unique allowed value`)
      seen.add(route.value)
      return { value: route.value, url: preprocessingUrl(route.url, `${label}.url`) }
    }) }
  }
  if (!Array.isArray(config.inputs) || !config.inputs.length || !Array.isArray(config.outputs) || !config.outputs.length) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${field} requires request and response mappings`)
  const names = new Set()
  result.inputs = config.inputs.map((rawInput, index) => {
    const label = `${field}.inputs[${index}]`
    const input = object(rawInput, label)
    allowedKeys(input, ['name', 'source', 'parameterId', 'value', 'templateValue'], label)
    const name = string(input.name, `${label}.name`)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || UNSAFE_KEYS.has(name) || names.has(name)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.name must be a unique safe field name`)
    names.add(name)
    if (input.source === 'parameter') {
      if (input.value !== undefined) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label} cannot combine parameter and fixed sources`)
      const parameter = parameterRef(input.parameterId, `${label}.parameterId`)
      if (parameter.type === 'template' ? !['image', 'prompt'].includes(input.templateValue) : input.templateValue !== undefined) {
        throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.templateValue must select image or prompt exclusively for a template parameter`)
      }
      return { name, source: 'parameter', parameterId: parameter.id, ...(parameter.type === 'template' ? { templateValue: input.templateValue } : {}) }
    }
    if (input.source !== 'fixed' || input.parameterId !== undefined || input.templateValue !== undefined || !['string', 'number', 'boolean'].includes(typeof input.value) || typeof input.value === 'number' && !Number.isFinite(input.value)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label} must contain a scalar fixed value`)
    return { name, source: 'fixed', value: input.value }
  })
  const targets = new Set()
  result.outputs = config.outputs.map((rawOutput, index) => {
    const label = `${field}.outputs[${index}]`
    const output = object(rawOutput, label)
    allowedKeys(output, ['path', 'parameterId'], label)
    const path = string(output.path, `${label}.path`)
    if (!path.split('.').every(part => /^(?:[A-Za-z_][A-Za-z0-9_]*|0|[1-9][0-9]*)$/.test(part) && !UNSAFE_KEYS.has(part))) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.path must be a safe dot-separated response path`)
    const parameter = parameterRef(output.parameterId, `${label}.parameterId`)
    if (parameter.frontendOnly || !parameter.mappings.length || ['image', 'model'].includes(parameter.type) || targets.has(parameter.id)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${label}.parameterId must target a unique bound scalar parameter`)
    targets.add(parameter.id)
    return { path, parameterId: parameter.id }
  })
  return result
}

function normalizeWorkflowPayload(workflow, key, { indexOnly = false, detailOnly = false } = {}) {
  let agent
  let imageToolbar
  try { agent = normalizeWorkflowAgentConfiguration(workflow.agent, indexOnly ? undefined : workflow.parameters || []) }
  catch (error) { throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}: ${error.message}`) }
  try { imageToolbar = normalizeWorkflowImageToolbar(workflow.imageToolbar) }
  catch (error) { throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}: ${error.message}`) }
  if (workflow.quickAccess !== undefined && typeof workflow.quickAccess !== 'boolean') throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}.quickAccess must be boolean`)
  if (workflow.displayOrder !== undefined && (!Number.isSafeInteger(workflow.displayOrder) || workflow.displayOrder < 1)) throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}.displayOrder must be a positive integer`)
  const quickAccess = workflow.quickAccess === undefined ? {} : { quickAccess: workflow.quickAccess }
  const displayOrder = workflow.displayOrder === undefined ? {} : { displayOrder: workflow.displayOrder }
  const variantMetadata = normalizeVariantMetadata(workflow, key)
  const cloudScheme = normalizeCloudScheme(workflow.cloudScheme, key)
  const environmentId = identifier(workflow.environmentId, `${key}.environmentId`)
  const environmentVersion = identifier(workflow.environmentVersion, `${key}.environmentVersion`)
  if (indexOnly) {
    // Ignore future optional metadata. Known fields and all execution inputs
    // are still normalized and validated below; unknown fields never reach execution.
    if (workflow.published !== undefined && typeof workflow.published !== 'boolean') throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}.published must be boolean`)
    return {
      ...(agent ? { agent } : {}), ...(imageToolbar ? { imageToolbar } : {}), ...quickAccess, ...displayOrder,
      ...variantMetadata,
      ...(cloudScheme ? { cloudScheme } : {}),
      workflowId: identifier(workflow.workflowId, `${key}.workflowId`),
      version: identifier(workflow.version, `${key}.version`),
      key,
      name: string(workflow.name, `${key}.name`),
      description: string(workflow.description, `${key}.description`),
      environment: { id: environmentId, version: environmentVersion, key: `${environmentId}@${environmentVersion}` },
      detail: normalizeDetailReference(workflow.detail, `${key}.detail`),
      ...(workflow.manifest !== undefined ? { manifest: normalizeDocument(workflow.manifest, `${key}.manifest`) } : {}),
      coverImage: httpUrl(workflow.coverImage, `${key}.coverImage`),
      published: workflow.published !== false,
      updatedAt: isoDate(workflow.updatedAt, `${key}.updatedAt`),
    }
  }
  if (workflow.published !== undefined && typeof workflow.published !== 'boolean') throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}.published must be boolean`)
  const parameters = (Array.isArray(workflow.parameters) ? workflow.parameters : []).map((item, itemIndex) => normalizeParameter(item, itemIndex, key))
  const rulesError = require('../../common/workflowInputRules').workflowInputRulesError(parameters)
  if (rulesError) throw new ComfyUIWorkflowCatalogError('VALIDATION', rulesError)
  validateCloudBinding(cloudScheme, parameters, key)
  const preprocessing = normalizePreprocessing(workflow.preprocessing, parameters, key)
  const normalizedModels = (Array.isArray(workflow.models) ? workflow.models : []).map((item, itemIndex) => normalizeModel(item, itemIndex, key))
  const models = []
  const modelsById = new Map()
  const sameModelArtifact = (left, right) => left.modelId === right.modelId &&
    left.targetDirectory === right.targetDirectory &&
    left.filename === right.filename &&
    left.sizeBytes === right.sizeBytes &&
    left.sha256 === right.sha256 &&
    left.source.provider === right.source.provider &&
    left.source.repoType === right.source.repoType &&
    left.source.repoId === right.source.repoId &&
    left.source.revision === right.source.revision &&
    left.source.filePath === right.source.filePath
  for (const model of normalizedModels) {
    const existing = modelsById.get(model.modelId)
    if (!existing) {
      modelsById.set(model.modelId, model)
      models.push(model)
      continue
    }
    // Older publisher versions could emit the same artifact once per loader.
    // Coalesce only byte-for-byte identical records; conflicting identities remain invalid.
    if (!sameModelArtifact(existing, model)) {
      throw new ComfyUIWorkflowCatalogError('CONFLICT', `Duplicate model id for ${key}`)
    }
  }
  const outputs = (Array.isArray(workflow.outputs) ? workflow.outputs : []).map((item, itemIndex) => normalizeOutput(item, itemIndex, key))
  for (const [items, property, label] of [[parameters, 'id', 'parameter id'], [models, 'modelId', 'model id'], [outputs, 'nodeId', 'output node id']]) {
    const seen = new Set()
    for (const item of items) {
      if (seen.has(item[property])) throw new ComfyUIWorkflowCatalogError('CONFLICT', `Duplicate ${label} for ${key}`)
      seen.add(item[property])
    }
  }
  return {
    ...(agent ? { agent } : {}), ...(imageToolbar ? { imageToolbar } : {}), ...quickAccess, ...displayOrder,
    ...variantMetadata,
    ...(cloudScheme ? { cloudScheme } : {}),
    workflowId: identifier(workflow.workflowId, `${key}.workflowId`),
    version: identifier(workflow.version, `${key}.version`),
    key,
    name: string(workflow.name, `${key}.name`),
    description: string(workflow.description, `${key}.description`),
    environment: { id: environmentId, version: environmentVersion, key: `${environmentId}@${environmentVersion}` },
    uiWorkflow: normalizeDocument(workflow.uiWorkflow, `${key}.uiWorkflow`),
    apiWorkflow: normalizeDocument(workflow.apiWorkflow, `${key}.apiWorkflow`),
    ...(detailOnly ? {} : { coverImage: httpUrl(workflow.coverImage, `${key}.coverImage`) }),
    ...(detailOnly ? {} : { published: workflow.published !== false }),
    updatedAt: isoDate(workflow.updatedAt, `${key}.updatedAt`),
    parameters,
    ...(preprocessing ? { preprocessing } : {}),
    models,
    outputs,
  }
}

function validateWorkflowDetail(raw) {
  const source = object(raw, 'Workflow detail')
  if (Number(source.schemaVersion) !== 1) throw new ComfyUIWorkflowCatalogError('VALIDATION', 'Unsupported workflow detail schema version')
  const workflowId = identifier(source.workflowId, 'Workflow detail.workflowId')
  const version = identifier(source.version, 'Workflow detail.version')
  const key = `${workflowId}@${version}`
  const payload = { ...source }
  delete payload.schemaVersion
  return normalizeWorkflowPayload(payload, key, { detailOnly: true })
}

function validateWorkflowCatalog(raw) {
  const source = object(raw, 'Workflow catalog')
  if (Number(source.schemaVersion) !== 1) throw new ComfyUIWorkflowCatalogError('VALIDATION', 'Unsupported workflow catalog schema version')
  if (!Array.isArray(source.workflows)) throw new ComfyUIWorkflowCatalogError('VALIDATION', 'workflows must be an array')
  const keys = new Set()
  const workflows = source.workflows.map((rawWorkflow, index) => {
    const field = `workflows[${index}]`
    const workflow = object(rawWorkflow, field)
    const workflowId = identifier(workflow.workflowId, `${field}.workflowId`)
    const version = identifier(workflow.version, `${field}.version`)
    const key = `${workflowId}@${version}`
    if (keys.has(key)) throw new ComfyUIWorkflowCatalogError('CONFLICT', `Duplicate workflow release: ${key}`)
    keys.add(key)
    const indexOnly = workflow.detail !== undefined
    return normalizeWorkflowPayload(workflow, key, { indexOnly })
  })
  return deepFreeze({
    schemaVersion: 1,
    catalogVersion: string(source.catalogVersion, 'catalogVersion'),
    updatedAt: isoDate(source.updatedAt, 'updatedAt'),
    workflows,
  })
}

async function atomicWrite(filePath, bytes, canCommit = () => true) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`
  await fs.promises.writeFile(temporary, bytes)
  if (!canCommit()) {
    await fs.promises.unlink(temporary)
    return
  }
  try {
    await fs.promises.rename(temporary, filePath)
  } catch (error) {
    if (!['EEXIST', 'EPERM'].includes(error.code)) throw error
    await fs.promises.copyFile(temporary, filePath)
    await fs.promises.unlink(temporary)
  }
}

function parseDocument(bytes, kind) {
  let document
  try {
    document = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    throw new ComfyUIWorkflowCatalogError('VERIFY', `${kind.toUpperCase()} workflow document is not valid JSON`, { cause: error })
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new ComfyUIWorkflowCatalogError('VERIFY', `${kind.toUpperCase()} workflow document must be an object`)
  }
  if (kind === 'api') {
    const invalid = Object.entries(document).find(([, node]) => !node || typeof node !== 'object' || Array.isArray(node) || typeof node.class_type !== 'string' || !node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs))
    if (invalid) throw new ComfyUIWorkflowCatalogError('VERIFY', 'API workflow contains an invalid node', { nodeId: invalid[0] })
  }
  return document
}

class ComfyUIWorkflowCatalogRepository {
  constructor(options = {}) {
    const root = string(options.root, 'root')
    if (!path.isAbsolute(root)) throw new ComfyUIWorkflowCatalogError('VALIDATION', 'Workflow catalog root must be an absolute path')
    this.root = path.resolve(root)
    this.cacheRoot = path.join(this.root, 'workflow-catalog')
    this.catalogCachePath = path.join(this.cacheRoot, 'last-verified.json')
    this.modelScope = options.modelScope || new ModelScopeClient(options.modelScopeOptions || {})
    this.manifestUrl = options.manifestUrl || process.env.COMFYUI_WORKFLOW_CATALOG_URL || null
    this.manifest = options.manifest || { repoType: 'model', repoId: 'lmh2025/evai-workflows', revision: 'master', filePath: 'workflows.json' }
    this.request = options.request || null
    this.requestUi = options.requestUi || null
    this.fetch = options.fetch || global.fetch
    this.fetchTimeoutMs = options.fetchTimeoutMs === undefined
      ? DEFAULT_FETCH_TIMEOUT_MS
      : positiveInteger(options.fetchTimeoutMs, 'fetchTimeoutMs')
    this.verified = null
    this.catalogMaxAgeMs = options.catalogMaxAgeMs === undefined ? DEFAULT_CATALOG_MAX_AGE_MS : positiveInteger(options.catalogMaxAgeMs, 'catalogMaxAgeMs')
    this.catalogRequest = null
    this.cacheRead = null
    this.invalidated = false
    this.epoch = 0
    this.lastFailure = null
    this.resourceRequests = new Map()
    this.workflowEpochs = new WeakMap()
    this.cacheIdentity = JSON.stringify({ manifestUrl: this.manifestUrl, manifest: this.manifest })
    this.catalogWrites = Promise.resolve()
  }

  async _withTimeout(operation, description, onTimeout, timeoutMs = this.fetchTimeoutMs) {
    let timer
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { onTimeout?.() } catch {}
            reject(new ComfyUIWorkflowCatalogError('NETWORK', `${description} timed out after ${timeoutMs}ms`))
          }, timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async _fetch(url, description, readBody, timeoutMs) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    return this._withTimeout(
      async () => {
        const response = await this.fetch(url, controller ? { signal: controller.signal } : undefined)
        if (!response.ok) throw new ComfyUIWorkflowCatalogError('NETWORK', `${description} failed with HTTP ${response.status}`)
        // Fetch settles at response headers. Keep the deadline and abort signal
        // alive until the complete body has been consumed too.
        return readBody(response)
      },
      description,
      () => controller?.abort(),
      timeoutMs,
    )
  }

  async _fetchRemote() {
    try {
      if (this.request) return await this._withTimeout(() => this.request(this.manifest), 'Workflow catalog request')
      const url = this.manifestUrl || await this._withTimeout(() => this.modelScope.getDownloadUrl(this.manifest), 'Workflow catalog URL resolution')
      return await this._fetch(url, 'Workflow catalog request', response => response.json())
    } catch (error) {
      if (error instanceof ComfyUIWorkflowCatalogError) throw error
      throw new ComfyUIWorkflowCatalogError('NETWORK', `Workflow catalog request failed: ${error.message}`, { cause: error })
    }
  }

  async _readCachedCatalog() {
    let saved
    try {
      saved = JSON.parse(await fs.promises.readFile(this.catalogCachePath, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw new ComfyUIWorkflowCatalogError('IO', 'Verified workflow catalog cache is unreadable', { cause: error })
    }
    const catalog = validateWorkflowCatalog(saved.manifest)
    if (saved.identity !== undefined && saved.identity !== this.cacheIdentity) return null
    if (saved.identity === undefined && (this.manifestUrl || this.manifest.repoId !== 'lmh2025/evai-workflows')) return null
    // Older caches did not record whether the optional UI request succeeded.
    // Revalidate them soon as well instead of retaining a missing button for 30 minutes.
    const uiUnavailable = saved.uiUnavailable === true
      || (saved.uiUnavailable === undefined && (!this.request || Boolean(this.requestUi)))
    return deepFreeze({ catalog, source: 'cache', checkedAt: saved.checkedAt, stale: true, invalidated: saved.invalidated === true, uiUnavailable })
  }

  async invalidate() {
    this.epoch += 1
    this.invalidated = true
    this.catalogRequest = null
    this.cacheRead = null
    this.lastFailure = null
    this.resourceRequests.clear()
    // Keep the last verified catalog for offline use, but expire it on disk too.
    const epoch = this.epoch
    await this._writeCatalog(async () => {
      try {
        const saved = JSON.parse(await fs.promises.readFile(this.catalogCachePath, 'utf8'))
        await atomicWrite(this.catalogCachePath, JSON.stringify({ ...saved, invalidated: true }), () => this.epoch === epoch && this.invalidated)
      } catch (error) {
        if (error.code !== 'ENOENT') throw new ComfyUIWorkflowCatalogError('IO', 'Unable to invalidate workflow catalog cache', { cause: error })
      }
    })
  }

  _writeCatalog(operation) {
    const write = this.catalogWrites.catch(() => undefined).then(operation)
    this.catalogWrites = write
    return write
  }

  async refresh() {
    const epoch = this.epoch
    const request = this.catalogRequest || this._refreshRemote(epoch)
    this.catalogRequest = request
    try {
      const snapshot = await request
      return this.epoch === epoch ? snapshot : this.get()
    }
    catch (error) {
      if (this.epoch !== epoch) return this.get()
      if (this.epoch === epoch) this.lastFailure = { at: Date.now(), error }
      throw error
    } finally {
      if (this.catalogRequest === request) this.catalogRequest = null
    }
  }

  async _refreshRemote(epoch) {
    const [directory, ui] = await Promise.all([this._fetchRemote(), this._fetchUi()])
    let manifest = directory
    let uiUnavailable = ui.unavailable
    if (!ui.unavailable && !ui.skipped) {
      // UI decoration must never turn an otherwise valid directory into an error.
      try { manifest = mergeWorkflowCatalogUi(directory, ui.metadata) } catch { uiUnavailable = true }
    }
    if (uiUnavailable) {
      // A transient failure must not erase a previously verified button, including
      // when the first request after restart is a forced refresh. Only reuse exact releases.
      const previous = this.verified || await this._readCachedCatalog().catch(() => null)
      const toolbarByRelease = new Map((previous?.catalog.workflows || []).map(workflow => [workflow.key, workflow.imageToolbar]))
      manifest = { ...directory, workflows: directory.workflows.map(workflow => {
        const imageToolbar = toolbarByRelease.get(`${workflow.workflowId}@${workflow.version}`)
        return workflow.imageToolbar === undefined && imageToolbar ? { ...workflow, imageToolbar } : workflow
      }) }
    }
    const catalog = validateWorkflowCatalog(manifest)
    const checkedAt = Date.now()
    try {
      await this._writeCatalog(async () => {
        if (this.epoch === epoch) await atomicWrite(this.catalogCachePath, JSON.stringify({ identity: this.cacheIdentity, checkedAt, manifest: clone(manifest), uiUnavailable }, null, 2), () => this.epoch === epoch)
      })
    } catch (error) {
      throw new ComfyUIWorkflowCatalogError('IO', 'Unable to persist verified workflow catalog', { cause: error })
    }
    const snapshot = deepFreeze({ catalog, source: 'remote', checkedAt, stale: false, uiUnavailable })
    if (this.epoch === epoch) {
      // Administrator writes happen on a different computer. A changed remote
      // catalog must invalidate pending resource reads just like a local edit.
      if (this.verified && JSON.stringify(this.verified.catalog) !== JSON.stringify(catalog)) {
        this.epoch += 1
        this.resourceRequests.clear()
      }
      this.verified = snapshot
      this.cacheRead = Promise.resolve(snapshot)
      this.invalidated = false
      this.lastFailure = null
    }
    return snapshot
  }

  async _fetchUi() {
    try {
      if (this.requestUi) return { metadata: await this._withTimeout(this.requestUi, 'Workflow UI request'), unavailable: false }
      if (this.request) return { metadata: null, unavailable: false, skipped: true } // Custom directory transports opt in explicitly.
      const url = this.manifestUrl ? new URL(WORKFLOW_UI_FILE, this.manifestUrl).href
        : this.modelScope.getDownloadUrl({ ...this.manifest, filePath: path.posix.join(path.posix.dirname(this.manifest.filePath), WORKFLOW_UI_FILE) })
      return { metadata: await this._fetch(url, 'Workflow UI request', response => response.json()), unavailable: false }
    } catch { return { metadata: null, unavailable: true } }
  }

  async get({ refresh = false } = {}) {
    if (!refresh && !this.verified && !this.invalidated) {
      if (!this.cacheRead) this.cacheRead = this._readCachedCatalog().catch(() => null)
      const epoch = this.epoch
      const cached = await this.cacheRead
      if (this.epoch === epoch) {
        if (!this.verified && cached) {
          this.verified = cached
          this.invalidated = cached.invalidated === true
        }
      }
    }
    if (!refresh) {
      const age = Date.now() - this.verified?.checkedAt
      // preferCache applies to checksum-verified resource files, never to the
      // freshness of the directory that declares their current checksums.
      const maxAge = this.verified?.uiUnavailable ? Math.min(this.catalogMaxAgeMs, CATALOG_RETRY_DELAY_MS) : this.catalogMaxAgeMs
      if (!this.invalidated && this.verified && !this.catalogRequest && age >= 0 && age < maxAge) return this.verified
      if (this.lastFailure && Date.now() - this.lastFailure.at < CATALOG_RETRY_DELAY_MS) {
        if (this.verified) return this.verified
        throw this.lastFailure.error
      }
    }
    try {
      return await this.refresh()
    } catch (remoteError) {
      if (this.verified) {
        this.verified = deepFreeze({
          catalog: this.verified.catalog,
          source: 'cache',
          checkedAt: this.verified.checkedAt,
          stale: true,
          uiUnavailable: this.verified.uiUnavailable,
        })
        return this.verified
      }
      const cached = await this._readCachedCatalog()
      if (cached) {
        this.verified = cached
        return cached
      }
      throw remoteError
    }
  }

  async _shareResource(key, load) {
    if (this.resourceRequests.has(key)) return this.resourceRequests.get(key)
    const request = load()
    this.resourceRequests.set(key, request)
    try { return await request }
    finally {
      if (this.resourceRequests.get(key) === request) this.resourceRequests.delete(key)
    }
  }

  async _getWorkflowFromCatalog(workflowId, version, { preferCache = false } = {}) {
    const key = `${identifier(workflowId, 'workflowId')}@${identifier(version, 'version')}`
    const { catalog } = await this.get({ preferCache })
    const indexed = catalog.workflows.find((item) => item.key === key)
    if (!indexed) throw new ComfyUIWorkflowCatalogError('NOT_FOUND', `Workflow release not found: ${key}`, { workflowKey: key })
    if (!indexed.detail) return indexed
    const detail = await this.getDetail(workflowId, version, { preferCache })
    for (const property of ['workflowId', 'version', 'name', 'description', 'updatedAt']) {
      if (detail[property] !== indexed[property]) {
        throw new ComfyUIWorkflowCatalogError('CONFLICT', `Workflow detail ${property} does not match catalog index`, { workflowKey: key, index: indexed[property], detail: detail[property] })
      }
    }
    if (detail.environment.key !== indexed.environment.key) {
      throw new ComfyUIWorkflowCatalogError('CONFLICT', 'Workflow detail environment does not match catalog index', { workflowKey: key, index: indexed.environment.key, detail: detail.environment.key })
    }
    const variantMetadata = Object.fromEntries([...VARIANT_FIELDS, 'agent', 'imageToolbar', 'cloudScheme', 'quickAccess', 'displayOrder'].filter((property) => indexed[property] !== undefined).map((property) => [property, indexed[property]]))
    const canonicalDetail = { ...detail }
    for (const property of [...VARIANT_FIELDS, 'agent', 'imageToolbar', 'cloudScheme', 'quickAccess', 'displayOrder']) delete canonicalDetail[property]
    try { normalizeWorkflowAgentConfiguration(indexed.agent, detail.parameters) }
    catch (error) { throw new ComfyUIWorkflowCatalogError('VALIDATION', `${key}: ${error.message}`) }
    validateCloudBinding(indexed.cloudScheme, detail.parameters, key)
    return deepFreeze({ ...canonicalDetail, ...variantMetadata, coverImage: indexed.coverImage })
  }

  async getWorkflow(workflowId, version, { preferCache = false } = {}) {
    const epoch = this.epoch
    try {
      const workflow = await this._getWorkflowFromCatalog(workflowId, version, { preferCache })
      if (this.epoch !== epoch) return this.getWorkflow(workflowId, version, { preferCache })
      this.workflowEpochs.set(workflow, epoch)
      return workflow
    } catch (error) {
      if (this.epoch !== epoch) return this.getWorkflow(workflowId, version, { preferCache })
      // A release's display metadata may change while an Electron process is
      // holding an older verified cache. Refresh once so a stale detail file
      // cannot surface as a misleading resource conflict.
      if (!preferCache || !['CONFLICT', 'VERIFY'].includes(error?.code)) throw error
      await this.invalidate()
      return this.getWorkflow(workflowId, version, { preferCache: false })
    }
  }

  _detailCachePath(workflowId, version) {
    return path.join(this.cacheRoot, 'details', identifier(workflowId, 'workflowId'), identifier(version, 'version'), 'manifest.json')
  }

  async _readCachedDetail(cachePath, indexed) {
    try {
      const bytes = await fs.promises.readFile(cachePath)
      const actual = crypto.createHash('sha256').update(bytes).digest('hex')
      if (actual !== indexed.detail.sha256) throw new ComfyUIWorkflowCatalogError('VERIFY', 'Cached workflow detail SHA-256 verification failed', { expected: indexed.detail.sha256, actual })
      const detail = validateWorkflowDetail(JSON.parse(bytes.toString('utf8')))
      return deepFreeze({ ...detail, source: 'cache', stale: true, checkedAt: Date.now() })
    } catch (error) {
      if (error.code === 'ENOENT') return null
      // Publishing an edit can keep the release id while changing its hash.
      // A cache that fails verification is a miss, never an executable fallback.
      if (error instanceof ComfyUIWorkflowCatalogError && error.code === 'VERIFY') return null
      if (error instanceof ComfyUIWorkflowCatalogError) throw error
      throw new ComfyUIWorkflowCatalogError('IO', 'Verified workflow detail cache is unreadable', { cause: error })
    }
  }

  async getDetail(workflowId, version, { preferCache = false } = {}) {
    const epoch = this.epoch
    const indexed = (await this.get({ preferCache })).catalog.workflows.find((item) => item.key === `${identifier(workflowId, 'workflowId')}@${identifier(version, 'version')}`)
    if (this.epoch !== epoch) return this.getDetail(workflowId, version, { preferCache })
    if (!indexed) throw new ComfyUIWorkflowCatalogError('NOT_FOUND', `Workflow release not found: ${workflowId}@${version}`)
    if (!indexed.detail) return indexed
    const key = JSON.stringify(['detail', indexed.key, indexed.detail.sha256, indexed.detail.url, preferCache, epoch])
    try {
      const detail = await this._shareResource(key, () => this._loadDetail(indexed, preferCache, epoch))
      return this.epoch === epoch ? detail : this.getDetail(workflowId, version, { preferCache })
    } catch (error) {
      if (this.epoch !== epoch) return this.getDetail(workflowId, version, { preferCache })
      throw error
    }
  }

  async _loadDetail(indexed, preferCache, epoch) {
    const cachePath = this._detailCachePath(indexed.workflowId, indexed.version)
    if (preferCache) {
      const cached = await this._readCachedDetail(cachePath, indexed)
      if (cached) return cached
    }
    let remoteError
    try {
      const bytes = Buffer.from(await this._fetch(indexed.detail.url, 'Workflow detail request', response => response.arrayBuffer()))
      const actual = crypto.createHash('sha256').update(bytes).digest('hex')
      if (actual !== indexed.detail.sha256) throw new ComfyUIWorkflowCatalogError('VERIFY', 'Workflow detail SHA-256 verification failed', { expected: indexed.detail.sha256, actual })
      const detail = validateWorkflowDetail(JSON.parse(bytes.toString('utf8')))
      await atomicWrite(cachePath, bytes, () => this.epoch === epoch && this.verified?.catalog.workflows.some(item => item.key === indexed.key && item.detail?.sha256 === indexed.detail.sha256))
      return deepFreeze({ ...detail, source: 'remote', stale: false, checkedAt: Date.now() })
    } catch (error) {
      remoteError = error instanceof ComfyUIWorkflowCatalogError ? error : new ComfyUIWorkflowCatalogError('NETWORK', `Workflow detail request failed: ${error.message}`, { cause: error })
    }
    try {
      const cached = await this._readCachedDetail(cachePath, indexed)
      if (cached) return cached
      throw remoteError
    } catch (cacheError) {
      if (cacheError instanceof ComfyUIWorkflowCatalogError && cacheError !== remoteError) throw cacheError
      throw remoteError
    }
  }

  _documentCachePath(workflow, kind) {
    return path.join(this.cacheRoot, 'documents', workflow.workflowId, workflow.version, `${kind}.json`)
  }

  _verifyDocument(bytes, descriptor, kind) {
    const actual = crypto.createHash('sha256').update(bytes).digest('hex')
    if (actual !== descriptor.sha256) {
      throw new ComfyUIWorkflowCatalogError('VERIFY', `${kind.toUpperCase()} workflow SHA-256 verification failed`, { expected: descriptor.sha256, actual })
    }
    return deepFreeze(parseDocument(bytes, kind))
  }

  async _readCachedDocument(cachePath, descriptor, kind) {
    try {
      const bytes = await fs.promises.readFile(cachePath)
      return this._verifyDocument(bytes, descriptor, kind)
    } catch (error) {
      if (error.code === 'ENOENT') return null
      // Let the normal download path replace obsolete/corrupt bytes, but only
      // after the new remote document passes the current descriptor's hash.
      if (error instanceof ComfyUIWorkflowCatalogError && error.code === 'VERIFY') return null
      if (error instanceof ComfyUIWorkflowCatalogError) throw error
      throw new ComfyUIWorkflowCatalogError('IO', 'Verified workflow document cache is unreadable', { cause: error })
    }
  }

  async getDocument(workflowId, version, kind, { preferCache = false } = {}) {
    const epoch = this.epoch
    if (!['ui', 'api'].includes(kind)) throw new ComfyUIWorkflowCatalogError('VALIDATION', 'Workflow document kind must be ui or api')
    const workflow = await this.getWorkflow(workflowId, version, { preferCache })
    if (this.epoch !== epoch) return this.getDocument(workflowId, version, kind, { preferCache })
    const descriptor = kind === 'ui' ? workflow.uiWorkflow : workflow.apiWorkflow
    const key = JSON.stringify(['document', workflow.key, kind, descriptor.sha256, descriptor.url, preferCache, epoch])
    try {
      const document = await this._shareResource(key, () => this._loadDocument(workflow, descriptor, kind, preferCache, epoch))
      return this.epoch === epoch ? document : this.getDocument(workflowId, version, kind, { preferCache })
    } catch (error) {
      if (this.epoch !== epoch) return this.getDocument(workflowId, version, kind, { preferCache })
      throw error
    }
  }

  async _loadDocument(workflow, descriptor, kind, preferCache, epoch) {
    const cachePath = this._documentCachePath(workflow, kind)
    if (preferCache) {
      const document = await this._readCachedDocument(cachePath, descriptor, kind)
      if (document) return deepFreeze({ workflow, kind, document, sha256: descriptor.sha256, source: 'cache', stale: true, checkedAt: Date.now() })
    }
    let remoteError
    try {
      const bytes = Buffer.from(await this._fetch(descriptor.url, 'Workflow document request', response => response.arrayBuffer()))
      const document = this._verifyDocument(bytes, descriptor, kind)
      await atomicWrite(cachePath, bytes, () => this.epoch === epoch)
      return deepFreeze({ workflow, kind, document, sha256: descriptor.sha256, source: 'remote', stale: false, checkedAt: Date.now() })
    } catch (error) {
      remoteError = error instanceof ComfyUIWorkflowCatalogError
        ? error
        : new ComfyUIWorkflowCatalogError('NETWORK', `Workflow document request failed: ${error.message}`, { cause: error })
    }
    try {
      const document = await this._readCachedDocument(cachePath, descriptor, kind)
      if (!document) throw remoteError
      return deepFreeze({ workflow, kind, document, sha256: descriptor.sha256, source: 'cache', stale: true, checkedAt: Date.now() })
    } catch (cacheError) {
      if (cacheError instanceof ComfyUIWorkflowCatalogError && cacheError !== remoteError) throw cacheError
      throw remoteError
    }
  }

  async getDocumentForWorkflow(workflow, kind) {
    if (!['ui', 'api'].includes(kind)) throw new ComfyUIWorkflowCatalogError('VALIDATION', 'Workflow document kind must be ui or api')
    const descriptor = kind === 'ui' ? workflow.uiWorkflow : workflow.apiWorkflow
    const epoch = this.workflowEpochs.get(workflow) ?? this.epoch
    const key = JSON.stringify(['snapshot-document', workflow.key, kind, descriptor.sha256, descriptor.url, epoch])
    // Use the caller's immutable release throughout this operation. An update
    // may stop an obsolete file from being cached, but must not swap its graph.
    return this._shareResource(key, () => this._loadDocument(workflow, descriptor, kind, true, epoch))
  }
}

module.exports = {
  ComfyUIWorkflowCatalogError,
  ComfyUIWorkflowCatalogRepository,
  PARAMETER_TYPES,
  validateParameterValue,
  validateWorkflowDetail,
  validateWorkflowCatalog,
}
