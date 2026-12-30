const fs = require('fs')
const path = require('path')
const { getVideoModelPreferencesPath, ensureDir } = require('./paths')
const { readVideoModelCatalog, videoModelById, videoModelParameters } = require('./videoModelCatalog')

const STORE_VERSION = 2
const PREFERENCE_MODES = new Set(['unset', 'fixed'])
const REQUEST_STATUSES = new Set(['pending', 'resolved', 'cancelled'])
const MAX_REQUESTS = 80

function asString(value) {
  return String(value || '').trim()
}

function normalizePreference(value = {}, catalog = readVideoModelCatalog()) {
  const mode = PREFERENCE_MODES.has(value?.mode) ? value.mode : 'unset'
  const modelId = mode === 'fixed' ? asString(value?.modelId) : ''
  if (mode === 'fixed' && !modelId) return { mode: 'unset', modelId: '' }
  if (modelId === 'comfyui-minimax-h3') return { mode: 'unset', modelId: '' }
  if (mode !== 'fixed') return { mode: 'unset', modelId: '' }
  const model = videoModelById(modelId, catalog)
  return {
    mode,
    modelId,
    ...(modelId.startsWith('comfyui-workflow:') ? { parameters: { aspectRatio: '', resolution: '', duration: 0 } } : model ? { parameters: videoModelParameters(model, value?.parameters) } : {}),
  }
}

function normalizeRequest(value = {}) {
  const requestId = asString(value?.requestId)
  const threadId = asString(value?.threadId)
  if (!requestId || !threadId) return null
  return {
    requestId,
    threadId,
    turnId: asString(value?.turnId),
    reason: asString(value?.reason) || 'first_use',
    status: REQUEST_STATUSES.has(value?.status) ? value.status : 'pending',
    step: value?.step === 'parameters' ? 'parameters' : 'model',
    requirements: value?.requirements && typeof value.requirements === 'object'
      ? { ...value.requirements }
      : {},
    selection: asString(value?.selection),
    parameters: value?.parameters && typeof value.parameters === 'object'
      ? {
        aspectRatio: asString(value.parameters.aspectRatio),
        resolution: asString(value.parameters.resolution),
        duration: Number(value.parameters.duration) || 0,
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
    requests: requests.sort((left, right) => left.createdAt - right.createdAt).slice(-MAX_REQUESTS),
  }
}

function readVideoModelPreferences(userDataDir) {
  const filePath = getVideoModelPreferencesPath(userDataDir)
  if (!fs.existsSync(filePath)) return normalizeState()
  try {
    return normalizeState(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } catch {
    return normalizeState()
  }
}

function writeVideoModelPreferences(userDataDir, value) {
  const filePath = getVideoModelPreferencesPath(userDataDir)
  ensureDir(path.dirname(filePath))
  const state = normalizeState(value)
  const tempPath = `${filePath}.tmp`
  fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  fs.renameSync(tempPath, filePath)
  return state
}

function updateVideoModelPreferences(userDataDir, updater) {
  const current = readVideoModelPreferences(userDataDir)
  return writeVideoModelPreferences(userDataDir, updater(current) || current)
}

function setVideoModelPreference(userDataDir, preference) {
  return updateVideoModelPreferences(userDataDir, (state) => ({
    ...state,
    preference: normalizePreference(preference),
  }))
}

function upsertVideoModelRequest(userDataDir, request) {
  const normalized = normalizeRequest(request)
  if (!normalized) throw new Error('视频模型选择请求格式不正确。')
  return updateVideoModelPreferences(userDataDir, (state) => ({
    ...state,
    requests: [...state.requests.filter((item) => item.requestId !== normalized.requestId), normalized],
  }))
}

function resolveVideoModelRequest(userDataDir, requestId, patch = {}) {
  const id = asString(requestId)
  let resolved = null
  const state = updateVideoModelPreferences(userDataDir, (current) => ({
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

function updateVideoModelRequest(userDataDir, requestId, patch = {}) {
  const id = asString(requestId)
  let updated = null
  const state = updateVideoModelPreferences(userDataDir, (current) => ({
    ...current,
    requests: current.requests.map((request) => {
      if (request.requestId !== id || request.status !== 'pending') return request
      updated = normalizeRequest({ ...request, ...patch, status: 'pending' })
      return updated
    }),
  }))
  return { state, request: updated }
}

function cancelPendingVideoModelRequests(userDataDir, error = 'app_restarted') {
  const cancelled = []
  const state = updateVideoModelPreferences(userDataDir, (current) => ({
    ...current,
    requests: current.requests.map((request) => {
      if (request.status !== 'pending') return request
      const next = normalizeRequest({ ...request, status: 'cancelled', resolvedAt: Date.now(), error })
      cancelled.push(next)
      return next
    }),
  }))
  return { state, cancelled }
}

module.exports = {
  cancelPendingVideoModelRequests,
  normalizePreference,
  readVideoModelPreferences,
  resolveVideoModelRequest,
  setVideoModelPreference,
  updateVideoModelRequest,
  upsertVideoModelRequest,
  writeVideoModelPreferences,
}
