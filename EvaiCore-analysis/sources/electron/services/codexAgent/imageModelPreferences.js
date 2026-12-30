const fs = require('fs')
const path = require('path')
const { getImageModelPreferencesPath, ensureDir } = require('./paths')
const {
  autoImageModelParameters,
  imageModelById,
  imageModelParameters,
  readImageModelCatalog,
} = require('./imageModelCatalog')

const STORE_VERSION = 2
const PREFERENCE_MODES = new Set(['unset', 'auto', 'fixed'])
const REQUEST_STATUSES = new Set(['pending', 'resolved', 'cancelled'])
const MAX_REQUESTS = 80

function asString(value) {
  return String(value || '').trim()
}

function normalizePreference(value = {}, catalog = readImageModelCatalog()) {
  const mode = PREFERENCE_MODES.has(value?.mode) ? value.mode : 'unset'
  const modelId = mode === 'fixed' ? asString(value?.modelId) : ''
  if (mode === 'fixed' && !modelId) return { mode: 'unset', modelId: '' }
  if (modelId === 'comfyui-flux2') return { mode: 'unset', modelId: '' }
  if (mode === 'unset') return { mode, modelId: '' }
  if (mode === 'auto') {
    return { mode, modelId: '', parameters: autoImageModelParameters(catalog, value?.parameters) }
  }
  const model = imageModelById(modelId, catalog)
  return {
    mode,
    modelId,
    ...(modelId.startsWith('comfyui-workflow:')
      ? { parameters: { aspectRatio: '', resolution: '' } }
      : model ? { parameters: imageModelParameters(model, value?.parameters) } : {}),
  }
}

function normalizeRequest(value = {}) {
  const requestId = asString(value?.requestId)
  const threadId = asString(value?.threadId)
  if (!requestId || !threadId) return null
  const status = REQUEST_STATUSES.has(value?.status) ? value.status : 'pending'
  return {
    requestId,
    threadId,
    turnId: asString(value?.turnId),
    reason: asString(value?.reason) || 'first_use',
    status,
    step: value?.step === 'parameters' ? 'parameters' : 'model',
    requirements: value?.requirements && typeof value.requirements === 'object'
      ? { ...value.requirements }
      : {},
    selection: asString(value?.selection),
    parameters: value?.parameters && typeof value.parameters === 'object'
      ? {
        aspectRatio: asString(value.parameters.aspectRatio).toLowerCase(),
        resolution: asString(value.parameters.resolution).toLowerCase(),
      }
      : undefined,
    remember: value?.remember === true,
    createdAt: Number(value?.createdAt) || Date.now(),
    resolvedAt: Number(value?.resolvedAt) || 0,
    error: asString(value?.error),
  }
}

function normalizeState(value = {}) {
  const requests = []
  const seen = new Set()
  for (const raw of Array.isArray(value?.requests) ? value.requests : []) {
    const request = normalizeRequest(raw)
    if (!request || seen.has(request.requestId)) continue
    seen.add(request.requestId)
    requests.push(request)
  }
  return {
    version: STORE_VERSION,
    preference: normalizePreference(value?.preference),
    requests: requests
      .sort((left, right) => left.createdAt - right.createdAt)
      .slice(-MAX_REQUESTS),
  }
}

function readImageModelPreferences(userDataDir) {
  const filePath = getImageModelPreferencesPath(userDataDir)
  if (!fs.existsSync(filePath)) return normalizeState()
  try {
    return normalizeState(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } catch {
    return normalizeState()
  }
}

function writeImageModelPreferences(userDataDir, value) {
  const filePath = getImageModelPreferencesPath(userDataDir)
  ensureDir(path.dirname(filePath))
  const state = normalizeState(value)
  const tempPath = `${filePath}.tmp`
  fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  fs.renameSync(tempPath, filePath)
  return state
}

function updateImageModelPreferences(userDataDir, updater) {
  const current = readImageModelPreferences(userDataDir)
  return writeImageModelPreferences(userDataDir, updater(current) || current)
}

function setImageModelPreference(userDataDir, preference) {
  return updateImageModelPreferences(userDataDir, (state) => ({
    ...state,
    preference: normalizePreference(preference),
  }))
}

function upsertImageModelRequest(userDataDir, request) {
  const normalized = normalizeRequest(request)
  if (!normalized) throw new Error('图片模型选择请求格式不正确。')
  return updateImageModelPreferences(userDataDir, (state) => ({
    ...state,
    requests: [
      ...state.requests.filter((item) => item.requestId !== normalized.requestId),
      normalized,
    ],
  }))
}

function resolveImageModelRequest(userDataDir, requestId, patch = {}) {
  const id = asString(requestId)
  let resolved = null
  const state = updateImageModelPreferences(userDataDir, (current) => ({
    ...current,
    requests: current.requests.map((request) => {
      if (request.requestId !== id || request.status !== 'pending') return request
      resolved = normalizeRequest({
        ...request,
        ...patch,
        status: patch.status === 'cancelled' ? 'cancelled' : 'resolved',
        resolvedAt: Number(patch.resolvedAt) || Date.now(),
      })
      return resolved
    }),
  }))
  return { state, request: resolved }
}

function updateImageModelRequest(userDataDir, requestId, patch = {}) {
  const id = asString(requestId)
  let updated = null
  const state = updateImageModelPreferences(userDataDir, (current) => ({
    ...current,
    requests: current.requests.map((request) => {
      if (request.requestId !== id || request.status !== 'pending') return request
      updated = normalizeRequest({ ...request, ...patch, status: 'pending' })
      return updated
    }),
  }))
  return { state, request: updated }
}

function cancelPendingImageModelRequests(userDataDir, error = 'app_restarted') {
  const cancelled = []
  const state = updateImageModelPreferences(userDataDir, (current) => ({
    ...current,
    requests: current.requests.map((request) => {
      if (request.status !== 'pending') return request
      const next = normalizeRequest({
        ...request,
        status: 'cancelled',
        resolvedAt: Date.now(),
        error,
      })
      cancelled.push(next)
      return next
    }),
  }))
  return { state, cancelled }
}

module.exports = {
  cancelPendingImageModelRequests,
  normalizePreference,
  readImageModelPreferences,
  resolveImageModelRequest,
  setImageModelPreference,
  updateImageModelRequest,
  upsertImageModelRequest,
  writeImageModelPreferences,
}
