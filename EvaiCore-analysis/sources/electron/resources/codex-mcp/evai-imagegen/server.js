#!/usr/bin/env node

const fs = require('fs')
const path = require('path')
const readline = require('readline')
const { randomUUID, createHash } = require('crypto')
const { evaiClientHeaders } = require(fs.existsSync(path.join(__dirname, '../../common/evaiClientHeader.js'))
  ? '../../common/evaiClientHeader'
  : '../../../../common/evaiClientHeader')
const { dynamicImageSize, normalizeExactImageSize } = require(fs.existsSync(path.join(__dirname, '../../common/imageDynamicSize.js'))
  ? '../../common/imageDynamicSize'
  : '../../../../common/imageDynamicSize')

const DEFAULT_API_BASE_URL = 'http://127.0.0.1:57988'
const SERVER_INFO = {
  name: 'evai-imagegen-mcp',
  version: '1.2.0',
}

function bundledImageModels() {
  try {
    return require('../../../../common/evaiImageModelCatalog.json')
  } catch {
    return []
  }
}

function bundledVideoModels() {
  try {
    return require('../../../../common/evaiVideoModelCatalog.json')
  } catch {
    return []
  }
}

function configuredImageModels(value = process.env.EVAI_IMAGE_MODELS_JSON) {
  const text = String(value || '').trim()
  const bundled = bundledImageModels()
  const bundledById = new Map(bundled.map((model) => [asString(model?.id), model]))
  const normalizeEntry = (entry) => {
    const id = asString(entry?.id || entry)
    if (!id) return null
    const source = entry && typeof entry === 'object' ? entry : {}
    const fallback = bundledById.get(id) || {}
    const aspectRatios = asStringArray(source.aspectRatios).length > 0
      ? asStringArray(source.aspectRatios)
      : asStringArray(fallback.aspectRatios)
    const resolutions = asStringArray(source.resolutions).length > 0
      ? asStringArray(source.resolutions)
      : asStringArray(fallback.resolutions)
    return {
      ...fallback,
      ...source,
      id,
      aspectRatios: [...new Set((aspectRatios.length > 0 ? aspectRatios : ['auto']).map((item) => item.toLowerCase()))],
      resolutions: [...new Set((resolutions.length > 0 ? resolutions : ['1k']).map((item) => item.toLowerCase()))],
    }
  }
  const normalizeList = (entries) => {
    const seen = new Set()
    return entries.map(normalizeEntry).filter((model) => {
      if (!model || seen.has(model.id)) return false
      seen.add(model.id)
      return true
    })
  }
  if (!text) return normalizeList(bundled)
  try {
    const parsed = JSON.parse(text)
    if (!Array.isArray(parsed)) return normalizeList(bundled)
    return normalizeList(parsed)
  } catch {
    return normalizeList(bundled)
  }
}

function configuredVideoModels(value = process.env.EVAI_VIDEO_MODELS_JSON) {
  const text = String(value || '').trim()
  if (!text) return bundledVideoModels()
  try {
    const parsed = JSON.parse(text)
    const seen = new Set()
    return (Array.isArray(parsed) ? parsed : []).filter((entry) => {
      const id = String(entry?.id || '').trim()
      if (!id || seen.has(id)) return false
      seen.add(id)
      return true
    })
  } catch {
    return bundledVideoModels()
  }
}

const IMAGE_MODELS = configuredImageModels()
const IMAGE_MODELS_BY_ID = new Map(IMAGE_MODELS.map((model) => [model.id, model]))
const MODELS = new Set(IMAGE_MODELS_BY_ID.keys())
const ASPECT_RATIOS = [...new Set(IMAGE_MODELS.flatMap((model) => model.aspectRatios))]
const RESOLUTIONS = [...new Set(IMAGE_MODELS.flatMap((model) => model.resolutions))]
const VIDEO_MODELS = configuredVideoModels()
const VIDEO_MODELS_BY_ID = new Map(VIDEO_MODELS.map((model) => [String(model.id), model]))
const VIDEO_ASPECT_RATIOS = [...new Set(VIDEO_MODELS.flatMap((model) => model.aspectRatios || []))]
const VIDEO_RESOLUTIONS = [...new Set(VIDEO_MODELS.flatMap((model) => model.resolutions || []))]

const TOOLS = [
  {
    name: 'evai_generate_image',
    title: 'Evai Generate Image',
    description: [
      'Generate or edit images through Evai official image models using the local Evai media generation API.',
      'Models whose current catalog capabilities include exact-size support dynamic WIDTHxHEIGHT dimensions, including ratios outside their aspect_ratio presets.',
      'Use Banana-compatible models, including seedream-5.0-pro and jimeng-5.5-nofree, with aspect_ratio/resolution only.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Required visual prompt for image generation or editing.',
        },
        model: {
          type: 'string',
          enum: Array.from(MODELS),
          description: 'Required Evai official image model returned by evai_request_image_model.',
        },
        aspect_ratio: {
          type: 'string',
          description: 'Required image aspect ratio returned by evai_request_image_model. Models with exact-size also accept dynamic WIDTH:HEIGHT ratios up to 3:1; the bridge converts them to compliant size.',
        },
        resolution: {
          type: 'string',
          enum: RESOLUTIONS,
          description: 'Required image resolution returned by evai_request_image_model.',
        },
        size: {
          type: 'string',
          description: 'Optional dynamic WIDTHxHEIGHT for models with exact-size capability. Each edge must be a multiple of 16, max edge 3840px, long/short ratio <=3, total pixels 655360..8294400. Respect the selected resolution tier: 1k <1440000 pixels, 2k <4194304, 4k <=8294400. Keep returned aspect_ratio/resolution and defaults.size unchanged; invalid sizes are rejected before generation.',
        },
        input_images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local paths, Evai file_id values, /api/file URLs, remote URLs, or data URLs.',
        },
        output_path: {
          type: 'string',
          description: 'Optional local file path or directory for saving generated assets without overwriting existing files.',
        },
      },
      required: ['prompt', 'model', 'aspect_ratio', 'resolution'],
      additionalProperties: false,
    },
  },
  {
    name: 'evai_generate_video',
    title: 'Evai Generate Video',
    description: [
      'Generate a video with a selected Evai official video model.',
      'Supports model-dependent text, image, video, audio, and start/end-frame references.',
      'The upstream API uses durable asynchronous tasks; keep the original call running and recover its task_id after interruptions without submitting duplicates.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Required motion and scene prompt for video generation.',
        },
        model: {
          type: 'string',
          enum: Array.from(VIDEO_MODELS_BY_ID.keys()),
          description: 'Required model returned by evai_request_video_model.',
        },
        aspect_ratio: {
          type: 'string',
          enum: VIDEO_ASPECT_RATIOS,
          description: 'Video aspect ratio. Defaults to 16:9.',
        },
        resolution: {
          type: 'string',
          enum: VIDEO_RESOLUTIONS,
          description: 'Video resolution. Defaults to 720p.',
        },
        duration: {
          type: 'integer',
          minimum: 1,
          maximum: 60,
          description: 'Video duration in seconds. Uses the selected model default when omitted.',
        },
        reference_mode: {
          type: 'string',
          enum: ['auto', 'frame', 'reference'],
          description: 'Reference routing mode. Use frame for one/two ordered frames and reference for multi-modal material.',
        },
        input_images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional ordered image inputs as local paths, Evai file IDs, or remote URLs.',
        },
        input_videos: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional video reference paths, Evai file IDs, or public URLs.',
        },
        input_audios: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional audio reference paths, Evai file IDs, or public URLs.',
        },
        generate_audio: { type: 'boolean', description: 'Seedance only: generate audio with the video.' },
        real_person_mode: { type: 'boolean', description: 'Seedance only: enable real-person mode.' },
        return_last_frame: { type: 'boolean', description: 'Seedance only: return the generated last frame.' },
        output_path: {
          type: 'string',
          description: 'Optional local .mp4 file path or directory for saving the generated video without overwriting existing files.',
        },
      },
      required: ['prompt', 'model'],
      additionalProperties: false,
    },
  },
]

for (const tool of TOOLS) {
  tool.inputSchema.properties.canvas_id = { type: 'string', description: 'Canvas identity bound by the host, empty for standalone EvaiX.' }
  tool.inputSchema.properties.task_id = {
    type: 'string', description: 'Stable UUID prefixed with media_, created before this intentional generation. Reuse only for transport recovery; use evai_recover_media_task once submitted.',
  }
}
TOOLS.push({
  name: 'evai_recover_media_task', title: 'Recover Evai Media Task',
  description: 'Query an existing image/video task. Continue with the same ID while pending; no total waiting deadline. Only an unacknowledged local request confirmed missing may be replayed identically. Never creates another paid generation.',
  inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, output_path: { type: 'string' } }, required: ['task_id'], additionalProperties: false },
}, {
  name: 'evai_list_media_tasks', title: 'List Evai Media Tasks',
  description: 'Find persisted image/video task identities after interruption or restart. Optionally filter by canvas_id. Recover an existing task instead of generating again.',
  inputSchema: { type: 'object', properties: { canvas_id: { type: 'string' } }, additionalProperties: false },
})

function apiBaseUrl(value = process.env.EVAI_API_BASEURL) {
  return String(value || DEFAULT_API_BASE_URL).replace(/\/+$/, '')
}

function apiUrl(baseUrl, apiPath) {
  if (/^https?:\/\//i.test(String(apiPath || ''))) return apiPath
  return `${apiBaseUrl(baseUrl)}${String(apiPath || '').startsWith('/') ? '' : '/'}${apiPath}`
}

function localAuthHeaders(url, baseUrl = process.env.EVAI_API_BASEURL) {
  const token = String(process.env.EVAI_LOCAL_API_TOKEN || '').trim()
  const localBase = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!token || !localBase) return {}
  try {
    if (new URL(url).origin !== new URL(localBase).origin) return {}
  } catch {
    return {}
  }
  return { 'X-Evai-Local-Token': token }
}

function asString(value) {
  return String(value || '').trim()
}

function asStringArray(value) {
  if (Array.isArray(value)) return value.map(asString).filter(Boolean)
  const text = asString(value)
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) return parsed.map(asString).filter(Boolean)
    } catch {
      return [text]
    }
  }
  return [text]
}

function normalizeModel(value) {
  const model = asString(value)
  if (!model) {
    throw new Error('evai_generate_image requires the model returned by evai_request_image_model.')
  }
  if (!MODELS.has(model)) {
    throw new Error(`Unsupported Evai image model: ${model}`)
  }
  return model
}

function normalizeRequiredEnum(value, allowed, fallback, parameterName) {
  const normalized = asString(value).toLowerCase() || fallback
  if (!allowed.includes(normalized)) {
    throw new Error(`Unsupported video ${parameterName}: ${value}`)
  }
  return normalized
}

function normalizeImageOptions(model, args) {
  const config = IMAGE_MODELS_BY_ID.get(asString(model))
  if (!config) throw new Error(`Unsupported Evai image model: ${model}`)
  const aspectRatios = config.aspectRatios || []
  const resolutions = config.resolutions || []
  const requestedAspectRatio = asString(args.aspect_ratio).toLowerCase()
  const requestedResolution = asString(args.resolution).toLowerCase()
  if (!requestedAspectRatio) {
    throw new Error('evai_generate_image requires aspect_ratio returned by evai_request_image_model.')
  }
  if (!requestedResolution) {
    throw new Error('evai_generate_image requires resolution returned by evai_request_image_model.')
  }
  const aspectRatio = requestedAspectRatio
  const resolution = requestedResolution
  if (!aspectRatios.includes(aspectRatio) && !dynamicImageSize(config, aspectRatio, resolution)) {
    throw new Error(`Unsupported ${config.id} aspect ratio: ${args.aspect_ratio}`)
  }
  if (!resolutions.includes(resolution)) {
    throw new Error(`Unsupported ${config.id} resolution: ${args.resolution}`)
  }
  return { aspectRatio, resolution }
}

function normalizeVideoModel(value) {
  const modelId = asString(value)
  if (!modelId) throw new Error('evai_generate_video requires the model returned by evai_request_video_model.')
  const model = VIDEO_MODELS_BY_ID.get(modelId)
  if (!model) throw new Error(`Unsupported Evai video model: ${modelId}`)
  return model
}

function positiveInteger(value) {
  const numeric = Number(value)
  return Number.isInteger(numeric) && numeric > 0 ? numeric : 0
}

function durationMatches(rule, duration) {
  if (!rule) return false
  if (Array.isArray(rule.values)) return rule.values.map(Number).includes(duration)
  const min = Number(rule.min)
  const max = Number(rule.max)
  const step = positiveInteger(rule.step) || 1
  return Number.isInteger(min) && Number.isInteger(max) && duration >= min && duration <= max && (duration - min) % step === 0
}

function inferReferenceMode(requestedMode, imageCount, videoCount, audioCount) {
  const mode = asString(requestedMode).toLowerCase()
  if (mode && mode !== 'auto') return mode
  if (videoCount > 0 || audioCount > 0 || imageCount > 2) return 'reference'
  if (imageCount > 0) return 'frame'
  return ''
}

function normalizeVideoOptions(modelId, args = {}) {
  const model = normalizeVideoModel(modelId)
  const inputImages = asStringArray(args.input_images)
  const inputVideos = asStringArray(args.input_videos)
  const inputAudios = asStringArray(args.input_audios)
  const referenceMode = inferReferenceMode(
    args.reference_mode,
    inputImages.length,
    inputVideos.length,
    inputAudios.length
  )
  const modeDefaults = model.defaultsByReferenceMode?.[referenceMode] || {}
  const defaults = { ...(model.defaults || {}), ...modeDefaults }
  const aspectRatio = asString(args.aspect_ratio || defaults.aspectRatio).toLowerCase()
  const resolution = asString(args.resolution || defaults.resolution).toLowerCase()
  const duration = args.duration === undefined || args.duration === null || args.duration === ''
    ? positiveInteger(defaults.duration)
    : positiveInteger(args.duration)
  const capabilities = new Set(model.capabilities || [])
  const limits = model.inputLimits || {}

  if (!(model.aspectRatios || []).includes(aspectRatio)) {
    throw new Error(`${model.id} does not support video aspect_ratio ${aspectRatio}.`)
  }
  if (!(model.resolutions || []).includes(resolution)) {
    throw new Error(`${model.id} does not support video resolution ${resolution}.`)
  }
  if (inputImages.length > Number(limits.images || 0)) {
    throw new Error(`${model.id} accepts at most ${limits.images || 0} input images.`)
  }
  if (inputVideos.length > Number(limits.videos || 0) || (inputVideos.length > 0 && !capabilities.has('video-reference'))) {
    throw new Error(`${model.id} does not support this video reference input.`)
  }
  if (inputAudios.length > Number(limits.audios || 0) || (inputAudios.length > 0 && !capabilities.has('audio-reference'))) {
    throw new Error(`${model.id} does not support this audio reference input.`)
  }
  if (referenceMode && !(model.referenceModes || []).includes(referenceMode)) {
    throw new Error(`${model.id} does not support reference_mode ${referenceMode}.`)
  }
  if (referenceMode === 'frame' && (inputImages.length < 1 || inputImages.length > 2 || inputVideos.length > 0 || inputAudios.length > 0)) {
    throw new Error('frame mode requires one or two ordered input images and no video/audio references.')
  }
  if (referenceMode === 'frame' && inputImages.length === 2 && !capabilities.has('start-end-frame')) {
    throw new Error(`${model.id} does not support an end frame.`)
  }
  if (referenceMode === 'reference' && inputImages.length + inputVideos.length + inputAudios.length === 0) {
    throw new Error('reference mode requires at least one image, video, or audio input.')
  }
  if (!referenceMode && inputImages.length + inputVideos.length + inputAudios.length === 0 && !capabilities.has('text-to-video')) {
    throw new Error(`${model.id} requires at least one reference image.`)
  }
  const imageResolutions = model.resolutionRules?.withImages
  if (inputImages.length > 0 && Array.isArray(imageResolutions) && !imageResolutions.includes(resolution)) {
    throw new Error(`${model.id} image-to-video supports only ${imageResolutions.map((item) => item.toUpperCase()).join('/')}.`)
  }
  const durationRule = model.durationRules?.byReferenceMode?.[referenceMode] || model.durationRules?.default
  if (!duration || !durationMatches(durationRule, duration)) {
    throw new Error(`${model.id} does not support video duration ${args.duration ?? duration}.`)
  }

  for (const [field, capability] of [
    ['generate_audio', 'audio-generation'],
    ['real_person_mode', 'real-person-mode'],
    ['return_last_frame', 'return-last-frame'],
  ]) {
    if (args[field] !== undefined && !capabilities.has(capability)) {
      throw new Error(`${model.id} does not support ${field}.`)
    }
  }
  return {
    model,
    aspectRatio,
    resolution,
    duration,
    referenceMode,
    inputImages,
    inputVideos,
    inputAudios,
  }
}

function mimeTypeForFile(filePath) {
  const extension = path.extname(filePath).toLowerCase()
  if (extension === '.png') return 'image/png'
  if (extension === '.webp') return 'image/webp'
  if (extension === '.gif') return 'image/gif'
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg'
  return 'application/octet-stream'
}

function fileUrlToPath(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'file:') return ''
    const pathname = decodeURIComponent(url.pathname)
    return process.platform === 'win32' && /^\/[a-zA-Z]:/.test(pathname) ? pathname.slice(1) : pathname
  } catch {
    return ''
  }
}

function localImagePath(value) {
  const text = asString(value)
  if (!text || text.startsWith('/api/file/') || /^https?:\/\//i.test(text) || /^data:/i.test(text)) {
    return ''
  }
  const filePath = fileUrlToPath(text) || text
  if (/^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith('\\\\') || path.isAbsolute(filePath)) {
    return path.resolve(filePath)
  }
  return ''
}

async function responsePayload(response) {
  if (typeof response.text === 'function') {
    const text = await response.text()
    if (!text) return {}
    try {
      return JSON.parse(text)
    } catch {
      return { raw_message: text }
    }
  }
  if (typeof response.json === 'function') return response.json()
  return {}
}

function errorMessage(payload, fallback) {
  if (!payload || typeof payload !== 'object') return fallback
  if (typeof payload.raw_error === 'string' && payload.raw_error.trim()) return payload.raw_error.trim()
  if (typeof payload.raw_message === 'string' && payload.raw_message.trim()) return payload.raw_message.trim()
  for (const key of ['detail', 'error_detail', 'error']) {
    if (payload[key] && typeof payload[key] === 'object') {
      const nested = errorMessage(payload[key], '')
      if (nested) return nested
    }
  }
  for (const key of ['message', 'error', 'detail']) {
    if (typeof payload[key] === 'string' && payload[key].trim()) return payload[key].trim()
  }
  return fallback
}

function throwIfCancelled(signal, taskId) {
  if (!signal?.aborted) return
  throw Object.assign(new Error('Media tool wait cancelled. Recover the original task_id to continue; do not submit another generation.'), {
    name: 'AbortError', ...(taskId ? { task_id: taskId } : {}),
  })
}

function requestCancellation(signal, timeoutMs) {
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return { signal: controller.signal, dispose() { clearTimeout(timer); signal?.removeEventListener('abort', abort) } }
}

async function fetchJson(fetchImpl, url, options, fallback, timeoutMs = 10000) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this MCP runtime.')
  throwIfCancelled(options?.signal)
  const cancellation = requestCancellation(options?.signal, timeoutMs)
  try {
    const response = await fetchImpl(url, { ...options, signal: cancellation.signal, headers: evaiClientHeaders(url, { ...localAuthHeaders(url), ...(options?.headers || {}) }) })
    const payload = await responsePayload(response)
    if (!response.ok) {
      throw Object.assign(new Error(errorMessage(payload, `${fallback} (${response.status || 'unknown status'})`)), { status: response.status, payload })
    }
    return payload
  } finally {
    cancellation.dispose()
  }
}

async function uploadLocalImage(filePath, { fetchImpl, baseUrl, signal }) {
  throwIfCancelled(signal)
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`Input image file does not exist: ${filePath}`)
  }
  if (typeof FormData !== 'function' || typeof Blob !== 'function') {
    throw new Error('FormData/Blob is not available in this MCP runtime.')
  }

  const form = new FormData()
  const content = fs.readFileSync(filePath)
  form.append('file', new Blob([content], { type: mimeTypeForFile(filePath) }), path.basename(filePath))
  form.append('preserve_original', 'true')

  const payload = await fetchJson(
    fetchImpl,
    apiUrl(baseUrl, '/api/upload_image'),
    { method: 'POST', body: form, signal },
    'Image upload failed'
  )
  const fileId = asString(payload.file_id) || asString(payload.url)
  if (!fileId) throw new Error('Image upload did not return a file_id.')
  return fileId
}

async function normalizeInputImages(inputImages, options) {
  const refs = []
  for (const ref of asStringArray(inputImages)) {
    const filePath = localImagePath(ref)
    refs.push(filePath ? await uploadLocalImage(filePath, options) : ref)
  }
  return refs
}

function normalizeInputMediaRefs(inputRefs, kind) {
  return asStringArray(inputRefs).map((ref) => {
    const filePath = localImagePath(ref)
    if (filePath && (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile())) {
      throw new Error(`Input ${kind} file does not exist: ${filePath}`)
    }
    return filePath || ref
  })
}

function sleep(ms, signal, taskId) {
  throwIfCancelled(signal, taskId)
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
    const abort = () => { cleanup(); try { throwIfCancelled(signal, taskId) } catch (error) { reject(error) } }
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function mediaTaskFailure(taskId, payload) {
  return Object.assign(new Error(`${errorMessage(payload, 'Media generation failed')} (task_id: ${taskId}${payload.remote_task_id ? `, remote_task_id: ${payload.remote_task_id}` : ''}). Do not automatically resubmit generation.`), {
    task_id: taskId, remote_task_id: payload.remote_task_id, error_code: payload.error?.error_code, can_retry_generation: payload.can_retry_generation === true, task: payload,
  })
}

const TERMINAL_MEDIA_STATUSES = new Set(['failed', 'cancelled', 'canceled', 'expired', 'interrupted'])

function taskRecordPath(taskId, options) {
  const dir = options.taskStoreDir || (process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, 'media-tasks') : '')
  return dir ? path.join(dir, `${createHash('sha256').update(taskId).digest('hex')}.json`) : ''
}

function readTaskRecord(taskId, options) {
  const filename = taskRecordPath(taskId, options)
  if (!filename || !fs.existsSync(filename)) return null
  return JSON.parse(fs.readFileSync(filename, 'utf8'))
}

function writeTaskRecord(taskId, record, options) {
  const filename = taskRecordPath(taskId, options)
  if (!filename) return
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
  const temporary = `${filename}.${randomUUID()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 })
  fs.renameSync(temporary, filename)
}

function acknowledgeTask(taskId, payload, options) {
  const record = readTaskRecord(taskId, options)
  if (record && (payload.task_id || payload.remote_task_id || payload.status)) writeTaskRecord(taskId, { ...record, phase: 'acknowledged', receipt: { ...record.receipt, ...payload } }, options)
}

async function pollMediaTask(taskId, options) {
  const { fetchImpl, baseUrl, pollIntervalMs = 4000, maxPollAttempts = Infinity, signal } = options
  // This bounds a tool invocation, not the generation's lifetime. The caller can
  // recover the same durable task after this window or a transport interruption.
  const deadline = Date.now() + Math.max(1, Number(options.waitWindowMs) || 45000)
  let latest = { ...(options.initialReceipt || {}), task_id: taskId, status: options.initialReceipt?.status || 'pending' }
  for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
    throwIfCancelled(signal, taskId)
    if (Date.now() >= deadline) break
    let payload
    try {
      payload = await fetchJson(fetchImpl, apiUrl(baseUrl, `/api/media/tasks/${encodeURIComponent(taskId)}`), { signal }, 'Media task polling failed', Math.min(10000, deadline - Date.now()))
    } catch (error) {
      throwIfCancelled(signal, taskId)
      if (TERMINAL_MEDIA_STATUSES.has(error.payload?.status)) {
        acknowledgeTask(taskId, error.payload, options)
        throw mediaTaskFailure(taskId, error.payload)
      }
      const record = readTaskRecord(taskId, options)
      if (error.status === 404 && record?.phase === 'submitting') {
        return submitMediaTask(taskId, record, options)
      }
      if (error.status && error.status < 500 && ![404, 429].includes(error.status)) throw Object.assign(error, { task_id: taskId })
      latest = { ...latest, ...(record?.receipt || {}), status: record?.phase === 'submitting' ? 'submitting' : latest.status, polling_error: error.message }
      if (attempt + 1 < maxPollAttempts) await sleep(Math.max(0, Math.min(pollIntervalMs, deadline - Date.now())), signal, taskId)
      continue
    }
    acknowledgeTask(taskId, payload, options)
    latest = { ...latest, ...payload, task_id: taskId }
    if (payload.status === 'completed') return latest
    if (TERMINAL_MEDIA_STATUSES.has(payload.status)) throw mediaTaskFailure(taskId, payload)
    if (attempt + 1 < maxPollAttempts) await sleep(Math.max(0, Math.min(pollIntervalMs, deadline - Date.now())), signal, taskId)
  }
  return latest
}

async function finishMediaTask(task, args, options) {
  if (task.status !== 'completed') return { ...task, assets: [], saved_files: [] }
  const assets = Array.isArray(task.assets) ? task.assets : []
  const savedFiles = await saveTaskAssets(assets, args.output_path, options, task.task_id)
  return { ...task, assets, saved_files: savedFiles }
}

async function recoverMediaTask(args = {}, options = {}) {
  const taskId = asString(args.task_id)
  if (!taskId) throw new Error('task_id is required to recover an existing generation.')
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const baseUrl = apiBaseUrl(options.apiBaseUrl)
  const record = readTaskRecord(taskId, options)
  if (record?.phase === 'rejected') throw mediaTaskFailure(taskId, record.receipt)
  const task = await pollMediaTask(taskId, { ...options, fetchImpl, baseUrl })
  return finishMediaTask(task, { ...args, output_path: args.output_path || record?.output_path }, { ...options, fetchImpl, baseUrl })
}

async function listMediaTasks(args = {}, options = {}) {
  const baseUrl = apiBaseUrl(options.apiBaseUrl)
  const dir = path.dirname(taskRecordPath('list', options) || '.')
  const localTasks = []
  if (taskRecordPath('list', options) && fs.existsSync(dir)) {
    for (const filename of fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(dir, filename), 'utf8'))
        const body = JSON.parse(record.serialized)
        if (asString(args.canvas_id) && body.canvas_id !== args.canvas_id) continue
        localTasks.push({ task_id: body.task_id, canvas_id: body.canvas_id, status: record.phase === 'submitting' ? 'submitting' : record.phase === 'rejected' ? 'failed' : record.receipt?.status || 'pending', remote_task_id: record.receipt?.remote_task_id })
      } catch { /* Ignore a corrupt entry without hiding other recoverable tasks. */ }
    }
  }
  let payload
  try {
    payload = await fetchJson(options.fetchImpl || globalThis.fetch,
      apiUrl(baseUrl, `/api/media/tasks?canvas_id=${encodeURIComponent(asString(args.canvas_id))}`), undefined, 'Media tasks unavailable')
  } catch (error) {
    if (!localTasks.length) throw error
    payload = { tasks: [], polling_error: error.message }
  }
  const tasks = new Map(localTasks.map(task => [task.task_id, task]))
  for (const task of payload.tasks || []) tasks.set(task.task_id, task)
  return { ...payload, tasks: [...tasks.values()] }
}

function assetUrl(asset, baseUrl) {
  const url = asString(asset?.url)
  if (!url) return ''
  return url.startsWith('/api/') ? apiUrl(baseUrl, url) : url
}

function extensionFromAsset(asset) {
  const filename = asString(asset?.filename)
  const url = asString(asset?.url).split('?', 1)[0]
  return path.extname(filename) || path.extname(url) || '.png'
}

function safeFilename(asset, index) {
  const fallback = `evai-${asset?.kind === 'video' ? 'video' : 'image'}-${index + 1}${extensionFromAsset(asset)}`
  return (asString(asset?.filename) || fallback).replace(/[<>:"/\\|?*\x00-\x1F]+/g, '-')
}

function outputTargetPath(outputPath, asset, index, assetCount) {
  const resolved = path.resolve(process.env.EVAI_MEDIA_WORKING_DIRECTORY || process.cwd(), outputPath)
  const outputLooksLikeDir =
    /[\\/]$/.test(outputPath) ||
    (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) ||
    !path.extname(resolved)

  if (outputLooksLikeDir) {
    return path.join(resolved, safeFilename(asset, index))
  }
  if (assetCount === 1) return resolved

  const dir = path.dirname(resolved)
  const extension = path.extname(resolved) || extensionFromAsset(asset)
  const stem = path.basename(resolved, path.extname(resolved))
  return path.join(dir, `${stem}-${index + 1}${extension}`)
}

function uniqueFilePath(filePath) {
  if (!fs.existsSync(filePath)) return filePath
  const dir = path.dirname(filePath)
  const extension = path.extname(filePath)
  const stem = path.basename(filePath, extension)
  for (let index = 2; index < 10000; index += 1) {
    const candidate = path.join(dir, `${stem}-${index}${extension}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  throw new Error(`Unable to find a non-conflicting output path for ${filePath}`)
}

function bytesFromDataUrl(url) {
  const match = String(url || '').match(/^data:.*?;base64,(.*)$/i)
  return match ? Buffer.from(match[1], 'base64') : null
}

async function downloadAssetBytes(url, fetchImpl, baseUrl, signal) {
  throwIfCancelled(signal)
  const data = bytesFromDataUrl(url)
  if (data) return data
  const filePath = localImagePath(url)
  if (filePath) return fs.readFileSync(filePath)

  const cancellation = requestCancellation(signal, 90000)
  try {
    const response = await fetchImpl(url, { signal: cancellation.signal, headers: evaiClientHeaders(url, localAuthHeaders(url, baseUrl)) })
    if (!response.ok) throw new Error(`Failed to download generated media (${response.status || 'unknown status'}).`)
    if (typeof response.arrayBuffer !== 'function') throw new Error('Generated media response is not readable.')
    return Buffer.from(await response.arrayBuffer())
  } finally {
    cancellation.dispose()
  }
}

async function saveGeneratedAssets(assets, outputPath, { fetchImpl, baseUrl, signal }) {
  const destination = asString(outputPath)
  if (!destination) return []
  const saved = []
  for (let index = 0; index < assets.length; index += 1) {
    const target = uniqueFilePath(outputTargetPath(destination, assets[index], index, assets.length))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const url = assetUrl(assets[index], baseUrl)
    if (!url) throw new Error('Generated asset did not include a URL.')
    const bytes = await downloadAssetBytes(url, fetchImpl, baseUrl, signal)
    throwIfCancelled(signal)
    fs.writeFileSync(target, bytes)
    saved.push(target)
  }
  return saved
}

async function saveTaskAssets(assets, outputPath, options, taskId) {
  try {
    return await saveGeneratedAssets(assets, outputPath, options)
  } catch (error) {
    throwIfCancelled(options.signal, taskId)
    throw Object.assign(new Error(`${error.message} (task_id: ${taskId}). Media generation already completed; use evai_recover_media_task to retry saving.`), { task_id: taskId })
  }
}

async function createMediaTask(body, args, options) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const baseUrl = apiBaseUrl(options.apiBaseUrl)
  const taskId = asString(args.task_id) || `media_${randomUUID().replace(/-/g, '')}`
  if (readTaskRecord(taskId, options)) return recoverMediaTask({ ...args, task_id: taskId }, options)
  const record = { serialized: JSON.stringify({ ...body, task_id: taskId }), output_path: args.output_path, phase: 'submitting' }
  // Persist the exact local request before dispatch; never persist authentication headers.
  writeTaskRecord(taskId, record, options)
  const task = await submitMediaTask(taskId, record, { ...options, fetchImpl, baseUrl })
  return finishMediaTask(task, args, { ...options, fetchImpl, baseUrl })
}

async function submitMediaTask(taskId, record, options) {
  const { fetchImpl, baseUrl } = options
  let created
  for (let attempt = 0; attempt < 3; attempt += 1) {
    throwIfCancelled(options.signal, taskId)
    try {
      created = await fetchJson(fetchImpl, apiUrl(baseUrl, '/api/media/generate'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: record.serialized, signal: options.signal,
      }, 'Media generation failed')
      break
    } catch (error) {
      throwIfCancelled(options.signal, taskId)
      if (TERMINAL_MEDIA_STATUSES.has(error.payload?.status)) {
        acknowledgeTask(taskId, error.payload, options)
        throw mediaTaskFailure(taskId, error.payload)
      }
      if (error.payload?.task_id || error.payload?.remote_task_id) {
        acknowledgeTask(taskId, error.payload, options)
        return pollMediaTask(taskId, options)
      }
      if (error.status && error.status < 500 && error.status !== 429) {
        writeTaskRecord(taskId, { ...record, phase: 'rejected', receipt: error.payload || {} }, options)
        throw mediaTaskFailure(taskId, error.payload || {})
      }
      if (attempt === 2) return { task_id: taskId, status: 'submitting', polling_error: error.message }
      await sleep(options.pollIntervalMs ?? 4000, options.signal, taskId)
    }
  }
  acknowledgeTask(taskId, created, options)
  if (TERMINAL_MEDIA_STATUSES.has(created.status)) {
    throw mediaTaskFailure(asString(created.task_id) || taskId, created)
  }
  const completed = Array.isArray(created.assets) &&
    (created.status === 'completed' || (!created.status && !created.task_id))
  if (!completed && !asString(created.task_id)) {
    throw new Error('Media generation task was not created.')
  }
  return completed
    ? { ...created, task_id: asString(created.task_id) || taskId, status: 'completed' }
    : pollMediaTask(asString(created.task_id), { ...options, initialReceipt: created })
}

async function evaiGenerateImage(args = {}, options = {}) {
  if (asString(args.task_id) && readTaskRecord(args.task_id, options)) return recoverMediaTask(args, options)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const baseUrl = apiBaseUrl(options.apiBaseUrl)
  const prompt = asString(args.prompt)
  if (!prompt) throw new Error('evai_generate_image requires a prompt.')

  const model = normalizeModel(args.model)
  const modelConfig = IMAGE_MODELS_BY_ID.get(model)
  const { aspectRatio, resolution } = normalizeImageOptions(model, args)
  const derivedSize = !modelConfig.aspectRatios.includes(aspectRatio)
    ? dynamicImageSize(modelConfig, aspectRatio, resolution) : ''
  const requestedSize = asString(args.size) || derivedSize
  if (requestedSize && !modelConfig?.capabilities?.includes('exact-size')) {
    throw new Error(`${model} does not support exact size. Choose a model with exact-size capability or omit size.`)
  }
  const size = requestedSize ? normalizeExactImageSize(requestedSize, resolution) : ''
  if (requestedSize && !size) {
    const suggestedSize = dynamicImageSize(modelConfig, aspectRatio, resolution)
    throw new Error(`Invalid image size for ${resolution}: ${requestedSize}. Use WIDTHxHEIGHT, both edges multiples of 16, max edge 3840, ratio at most 3:1, total pixels 655360–8294400, and within the selected tier (1k < 1440000; 2k < 4194304). Keep the selected resolution and returned defaults.size.${suggestedSize ? ` For ${aspectRatio} at ${resolution}, use ${suggestedSize}.` : ''}`)
  }
  const inputImages = await normalizeInputImages(args.input_images, { fetchImpl, baseUrl, signal: options.signal })
  const body = {
    canvas_id: asString(args.canvas_id),
    model: { tool_id: `media_model:evai:${model}` },
    prompt,
    aspect_ratio: derivedSize ? (modelConfig.aspectRatios.includes('auto') ? 'auto' : modelConfig.aspectRatios[0]) : aspectRatio,
    resolution,
    input_images: inputImages,
  }
  if (size) body.size = size

  const generated = await createMediaTask(body, args, { ...options, fetchImpl, apiBaseUrl: baseUrl })

  return {
    model,
    aspect_ratio: aspectRatio,
    resolution,
    size,
    input_images: inputImages,
    ...generated,
  }
}

async function evaiGenerateVideo(args = {}, options = {}) {
  if (asString(args.task_id) && readTaskRecord(args.task_id, options)) return recoverMediaTask(args, options)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const baseUrl = apiBaseUrl(options.apiBaseUrl)
  const prompt = asString(args.prompt)
  if (!prompt) throw new Error('evai_generate_video requires a prompt.')

  const normalized = normalizeVideoOptions(args.model, args)
  const inputImages = await normalizeInputImages(normalized.inputImages, { fetchImpl, baseUrl, signal: options.signal })
  const inputVideos = normalizeInputMediaRefs(normalized.inputVideos, 'video')
  const inputAudios = normalizeInputMediaRefs(normalized.inputAudios, 'audio')
  const body = {
    canvas_id: asString(args.canvas_id),
    model: { tool_id: `media_model:evai:${normalized.model.id}` },
    prompt,
    aspect_ratio: normalized.aspectRatio,
    resolution: normalized.resolution,
    duration: normalized.duration,
    input_images: inputImages,
    input_videos: inputVideos,
    input_audios: inputAudios,
  }
  if (normalized.referenceMode) body.reference_mode = normalized.referenceMode
  for (const field of ['generate_audio', 'real_person_mode', 'return_last_frame']) {
    if (args[field] !== undefined) body[field] = args[field]
  }
  const generated = await createMediaTask(body, args, {
    ...options,
    fetchImpl,
    apiBaseUrl: baseUrl,
  })

  return {
    model: normalized.model.id,
    aspect_ratio: normalized.aspectRatio,
    resolution: normalized.resolution,
    duration: normalized.duration,
    reference_mode: normalized.referenceMode,
    input_images: inputImages,
    input_videos: inputVideos,
    input_audios: inputAudios,
    ...generated,
  }
}

function textResult(text) {
  return {
    content: [{ type: 'text', text }],
  }
}

function toolArguments(params) {
  return params && typeof params.arguments === 'object' && params.arguments ? params.arguments : {}
}

function markdownForAssets(assets) {
  return assets
    .map((asset) => {
      const url = asString(asset.url)
      const filename = asString(asset.filename) || `generated ${asset?.kind === 'video' ? 'video' : 'image'}`
      if (!url) return filename
      return asset?.kind === 'video' ? `[${filename}](${url})` : `![${filename}](${url})`
    })
    .join('\n')
}

async function callTool(name, args, options = {}) {
  if (name === 'evai_list_media_tasks') return textResult(JSON.stringify(await listMediaTasks(args, options), null, 2))
  const handlers = {
    evai_generate_image: evaiGenerateImage,
    evai_generate_video: evaiGenerateVideo,
    evai_recover_media_task: recoverMediaTask,
  }
  const handler = handlers[name]
  if (!handler) throw new Error(`Unknown tool: ${name}`)
  const generated = await handler(args, options)
  const mediaKind = name === 'evai_generate_video' || generated.assets?.some(asset => asset.kind === 'video') ? 'video' : 'image'
  const description = [
    generated.status === 'completed'
      ? `Evai ${mediaKind} generation completed.`
      : `Media task ${generated.task_id} is ${generated.status || 'pending'}. Continue calling evai_recover_media_task with this same task_id until terminal status. This is not completed media. Do not start another generation.`,
    markdownForAssets(generated.assets || []),
  ].filter(Boolean).join('\n')
  // Keep the legacy text representation for MCP clients, while allowing the
  // Agent bridge to recognize its equivalent structured receipt exactly once.
  return { content: [
    { type: 'text', text: description },
    { type: 'text', text: JSON.stringify(generated, null, 2) },
  ], structuredContent: generated }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value })
}

function error(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: data ? { code, message, data } : { code, message } })
}

async function handleRequest(message, options = {}) {
  const id = message.id
  const method = String(message.method || '')

  if (method === 'initialize') {
    result(id, {
      protocolVersion: message.params?.protocolVersion || '2025-03-26',
      capabilities: { tools: {}, prompts: {}, resources: {} },
      serverInfo: SERVER_INFO,
    })
    return
  }
  if (method === 'ping') {
    result(id, {})
    return
  }
  if (method === 'tools/list') {
    result(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    try {
      result(id, await callTool(String(message.params?.name || ''), toolArguments(message.params), options))
    } catch (toolError) {
      result(id, {
        ...textResult(toolError.message || String(toolError)),
        ...(toolError.task_id ? { structuredContent: { task_id: toolError.task_id, remote_task_id: toolError.remote_task_id, error_code: toolError.error_code, can_retry_generation: toolError.can_retry_generation } } : {}),
        isError: true,
      })
    }
    return
  }
  if (method === 'prompts/list') {
    result(id, { prompts: [] })
    return
  }
  if (method === 'resources/list') {
    result(id, { resources: [] })
    return
  }
  error(id, -32601, `Method not found: ${method}`)
}

function startServer() {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  const activeRequests = new Map()
  input.on('close', () => {
    for (const controller of activeRequests.values()) controller.abort()
  })
  input.on('line', (line) => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch (parseError) {
      error(null, -32700, 'Parse error', parseError.message)
      return
    }
    if (message.method === 'notifications/cancelled') {
      activeRequests.get(message.params?.requestId)?.abort()
      return
    }
    if (message.id === undefined) return
    const controller = new AbortController()
    activeRequests.set(message.id, controller)
    handleRequest(message, { signal: controller.signal }).catch((requestError) => {
      error(message.id, -32603, requestError.message || String(requestError))
    }).finally(() => activeRequests.delete(message.id))
  })
}

if (require.main === module) startServer()

module.exports = {
  TOOLS,
  configuredImageModels,
  configuredVideoModels,
  normalizeImageOptions,
  apiBaseUrl,
  callTool,
  evaiGenerateImage,
  evaiGenerateVideo,
  recoverMediaTask,
  listMediaTasks,
  normalizeInputImages,
  normalizeVideoOptions,
  saveGeneratedAssets,
}
