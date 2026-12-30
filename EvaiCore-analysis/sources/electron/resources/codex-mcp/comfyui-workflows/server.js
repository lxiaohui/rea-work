#!/usr/bin/env node

const readline = require('readline')

const DEFAULT_API_BASE_URL = 'http://127.0.0.1:57988'
const SERVER_INFO = { name: 'evai-comfyui-workflows-mcp', version: '1.0.0' }
const WORKFLOWS = new Set(['文生图', '单图编辑', '双图编辑', '抠图', '图像高清放大'])
const MINIMAX_H3_MEDIA_MODEL_ID = 'minimax-h3-local'
const MINIMAX_H3_ASPECT_RATIOS = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'])
const MINIMAX_H3_RESOLUTIONS = new Set(['480p', '720p'])
const MINIMAX_H3_DURATIONS = new Set([4, 6, 8, 10])

const TOOLS = [
  {
    name: 'evai_run_comfyui_media_model',
    title: 'Run ComfyUI Workflow',
    description: 'Run a manifest-backed local ComfyUI image or video workflow. The manifest selects the workflow variant by mode and input count.',
    inputSchema: {
      type: 'object',
      properties: {
        media_model_id: { type: 'string', description: 'Registered local ComfyUI workflow id.' },
        prompt: { type: 'string' },
        input_images: { type: 'array', items: { type: 'string' }, maxItems: 3 },
        reference_mode: { type: 'string', enum: ['frame', 'reference'] },
        aspect_ratio: { type: 'string', enum: [...MINIMAX_H3_ASPECT_RATIOS] },
        resolution: { type: 'string', enum: [...MINIMAX_H3_RESOLUTIONS] },
        duration: { type: 'integer', enum: [...MINIMAX_H3_DURATIONS] },
      },
      required: ['media_model_id', 'prompt', 'reference_mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'evai_check_comfyui',
    title: 'Check ComfyUI',
    description: 'Check the local Evai ComfyUI runtime and supported workflow availability.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'evai_run_comfyui_workflow',
    title: 'Run ComfyUI Workflow',
    description: 'Run an approved local ComfyUI workflow with semantic inputs.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_name: { type: 'string', enum: [...WORKFLOWS] },
        prompt: { type: 'string' },
        input_images: { type: 'array', items: { type: 'string' }, maxItems: 2 },
        width: { type: 'integer', minimum: 256, maximum: 4096 },
        height: { type: 'integer', minimum: 256, maximum: 4096 },
      },
      required: ['workflow_name'],
      additionalProperties: false,
    },
  },
]

function asString(value) {
  return String(value || '').trim()
}

function apiBaseUrl(value = process.env.EVAI_API_BASEURL) {
  return asString(value || DEFAULT_API_BASE_URL).replace(/\/+$/, '')
}

function apiUrl(baseUrl, pathname) {
  return `${apiBaseUrl(baseUrl)}${pathname}`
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

async function requestJson(pathname, init = {}, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const url = apiUrl(options.apiBaseUrl, pathname)
  const response = await fetchImpl(url, { ...init, headers: { ...localAuthHeaders(url, options.apiBaseUrl), ...(init.headers || {}) } })
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const detail = typeof body?.detail === 'string' ? body.detail : ''
    throw new Error(detail || `ComfyUI bridge request failed (${response.status}).`)
  }
  return body
}

function normalizeImageRefs(value) {
  if (!Array.isArray(value)) return []
  return value.map(asString).filter(Boolean)
}

function normalizeMediaModelRequest(args = {}) {
  const mediaModelId = asString(args.media_model_id)
  if (!mediaModelId) throw new Error('请选择受支持的 ComfyUI 工作流。')
  const prompt = asString(args.prompt)
  if (!prompt) throw new Error('本地工作流需要提供提示词。')
  const inputImages = normalizeImageRefs(args.input_images)
  if (inputImages.length < 1 || inputImages.length > 3) throw new Error('本地工作流最多 3 张图片，且至少需要 1 张图片。')
  const referenceMode = asString(args.reference_mode).toLowerCase()
  if (!['frame', 'reference'].includes(referenceMode)) throw new Error('请选择首尾帧或全能参考模式。')
  if (referenceMode === 'frame' && inputImages.length > 2) throw new Error('首尾帧模式最多 2 张图片。')
  const aspectRatio = asString(args.aspect_ratio)
  if (mediaModelId === MINIMAX_H3_MEDIA_MODEL_ID && aspectRatio && !MINIMAX_H3_ASPECT_RATIOS.has(aspectRatio)) {
    throw new Error('MiniMax H3 不支持该画面比例。')
  }
  const resolution = asString(args.resolution).toLowerCase()
  if (mediaModelId === MINIMAX_H3_MEDIA_MODEL_ID && resolution && !MINIMAX_H3_RESOLUTIONS.has(resolution)) {
    throw new Error('MiniMax H3 不支持该分辨率。')
  }
  const duration = args.duration == null || args.duration === '' ? undefined : Number(args.duration)
  if (mediaModelId === MINIMAX_H3_MEDIA_MODEL_ID && duration !== undefined && !MINIMAX_H3_DURATIONS.has(duration)) {
    throw new Error('MiniMax H3 不支持该视频时长。')
  }
  return {
    media_model_id: mediaModelId,
    prompt,
    input_images: inputImages,
    reference_mode: referenceMode,
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(resolution ? { resolution } : {}),
    ...(duration !== undefined ? { duration } : {}),
  }
}

function normalizeDimension(value, fallback) {
  if (value == null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 256 || parsed > 4096 || parsed % 8 !== 0) {
    throw new Error('文生图宽高必须是 256 到 4096 之间的 8 的倍数。')
  }
  return parsed
}

function normalizeRunRequest(args = {}) {
  const workflowName = asString(args.workflow_name)
  if (!WORKFLOWS.has(workflowName)) throw new Error('请选择受支持的 ComfyUI 内置工作流。')
  const prompt = asString(args.prompt)
  const inputImages = normalizeImageRefs(args.input_images)
  if (inputImages.length > 2) throw new Error('双图编辑最多接受两张图片。')

  if (workflowName === '文生图') {
    if (!prompt) throw new Error('文生图需要提供提示词。')
    if (inputImages.length > 0) throw new Error('文生图不接受输入图片。')
    return {
      workflow_name: workflowName,
      prompt,
      input_images: [],
      width: normalizeDimension(args.width, 1024),
      height: normalizeDimension(args.height, 1024),
    }
  }

  const requiredImages = workflowName === '双图编辑' ? 2 : 1
  if (inputImages.length !== requiredImages) {
    throw new Error(`${workflowName}需要提供 ${requiredImages} 张图片。`)
  }
  if ((workflowName === '单图编辑' || workflowName === '双图编辑') && !prompt) {
    throw new Error(`${workflowName}需要提供明确的编辑要求。`)
  }
  return { workflow_name: workflowName, prompt: prompt || undefined, input_images: inputImages }
}

async function checkComfyUI(options = {}) {
  return requestJson('/api/evai_render/comfyui/status', {}, options)
}

function markdownForFiles(files = [], baseUrl = '') {
  return files.map((file) => {
    const url = asString(file?.url)
    const filename = asString(file?.filename) || 'ComfyUI output'
    if (!url) return filename
    const absoluteUrl = apiUrl(baseUrl, url)
    const mimeType = asString(file?.mime_type).toLowerCase()
    if (mimeType.startsWith('image/')) return `![${filename}](${absoluteUrl})`
    if (mimeType.startsWith('video/')) return `[视频：${filename}](${absoluteUrl})`
    // Older image workflow responses did not include MIME metadata. Preserve
    // their image rendering while making explicit video outputs unambiguous.
    return `![${filename}](${absoluteUrl})`
  }).join('\n')
}

async function runComfyUIWorkflow(args = {}, options = {}) {
  const request = normalizeRunRequest(args)
  const status = await checkComfyUI(options)
  if (!status?.running) {
    throw new Error('ComfyUI 未启动。请前往「设置 → ComfyUI」启动后再试。')
  }
  if (!Array.isArray(status.available_workflows) || !status.available_workflows.includes(request.workflow_name)) {
    throw new Error(`内置工作流“${request.workflow_name}”未加载，请重启 Evai 服务后再试。`)
  }
  return requestJson('/api/evai_render/comfyui/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  }, options)
}

async function runComfyUIMediaModel(args = {}, options = {}) {
  const request = normalizeMediaModelRequest(args)
  const status = await checkComfyUI(options)
  if (!status?.running) throw new Error('ComfyUI 未启动。请前往「设置 → ComfyUI」启动后再试。')
  if (!Array.isArray(status.available_media_models) || !status.available_media_models.includes(request.media_model_id)) {
    throw new Error(`本地工作流“${request.media_model_id}”未加载，请重启 Evai 服务后再试。`)
  }
  return requestJson('/api/evai_render/comfyui/media-model/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  }, options)
}

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function toolArguments(params) {
  return params && typeof params.arguments === 'object' && params.arguments ? params.arguments : {}
}

async function callTool(name, args, options = {}) {
  if (name === 'evai_check_comfyui') {
    const status = await checkComfyUI(options)
    return textResult(JSON.stringify(status, null, 2))
  }
  if (name === 'evai_run_comfyui_workflow') {
    const result = await runComfyUIWorkflow(args, options)
    return textResult([
      `ComfyUI ${result.workflow_name} completed.`,
      markdownForFiles(result.files, options.apiBaseUrl),
      JSON.stringify(result, null, 2),
    ].filter(Boolean).join('\n\n'))
  }
  if (name === 'evai_run_comfyui_media_model') {
    const result = await runComfyUIMediaModel(args, options)
    return textResult([
      `ComfyUI ${result.media_model_id} completed.`,
      markdownForFiles(result.files, options.apiBaseUrl),
      JSON.stringify(result, null, 2),
    ].filter(Boolean).join('\n\n'))
  }
  throw new Error(`Unknown tool: ${name}`)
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

async function handleRequest(message) {
  const id = message.id
  const method = asString(message.method)
  if (method === 'initialize') {
    result(id, {
      protocolVersion: message.params?.protocolVersion || '2025-03-26',
      capabilities: { tools: {}, prompts: {}, resources: {} },
      serverInfo: SERVER_INFO,
    })
    return
  }
  if (method === 'ping') return result(id, {})
  if (method === 'tools/list') return result(id, { tools: TOOLS })
  if (method === 'tools/call') {
    try {
      return result(id, await callTool(asString(message.params?.name), toolArguments(message.params)))
    } catch (toolError) {
      return result(id, { ...textResult(toolError.message || String(toolError)), isError: true })
    }
  }
  if (method === 'prompts/list') return result(id, { prompts: [] })
  if (method === 'resources/list') return result(id, { resources: [] })
  return error(id, -32601, `Method not found: ${method}`)
}

function startServer() {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.on('line', (line) => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch (parseError) {
      error(null, -32700, 'Parse error', parseError.message)
      return
    }
    if (message.id === undefined) return
    handleRequest(message).catch((requestError) => error(message.id, -32603, requestError.message || String(requestError)))
  })
}

if (require.main === module) startServer()

module.exports = {
  TOOLS,
  apiBaseUrl,
  callTool,
  checkComfyUI,
  normalizeRunRequest,
  runComfyUIWorkflow,
  normalizeMediaModelRequest,
  runComfyUIMediaModel,
}
