const crypto = require('crypto')
const { EventEmitter } = require('events')
const fs = require('fs')
const path = require('path')
const {
  ComfyUIWorkflowCatalogError,
  validateParameterValue,
} = require('./workflowCatalogRepository')
const { analyzeWorkflowModels, modelChoiceEquals, modelDirectoryVariants } = require('./workflowModelAnalyzer')
const { checkNetwork } = require('../system/systemDiagnostics')
const { validateFile, releaseFiles, isUninstalled, setUninstalled } = require('./workflowLocalFiles')
const { imageUploadCopy, MAX_IMAGE_SOURCE_BYTES, sourceBudgetError } = require('./inputImageUploadCopy')
const { createComfyResponseProjection } = require('./comfyResponseProjection')
const { encodeJsonChunks } = require('../../common/canvasJsonStream')
const { JsonBudgetScanner, assertJsonValueBudget, MAX_BINARY_BYTES } = require('../services/canvasJsonBudget')
const MAX_COMFY_JSON_BYTES = 64 * 1024 * 1024
const MAX_COMFY_RETAINED_SCHEMA_BYTES = 128 * 1024 * 1024

function responseBudgetError(requestName) {
  return new ComfyUIWorkflowError('TOO_LARGE', `${requestName} 返回的数据超过安全内存预算，请减少单次输出或工作流数据量`)
}

/** Native fetch bodies are consumed incrementally, before text/JSON allocations. */
async function readResponseBytes(response, maxBytes, requestName, scanner, consume) {
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel?.() } catch {}
    throw responseBudgetError(requestName)
  }
  const reader = response.body?.getReader?.()
  if (!reader) {
    // Compatibility transports used by integrations may supply only a complete
    // body helper. Native fetch always takes the bounded streaming path above.
    const bytes = typeof response.arrayBuffer === 'function' ? Buffer.from(await response.arrayBuffer())
      : Buffer.from(await response.text(), 'utf8')
    if (bytes.length > maxBytes) throw responseBudgetError(requestName)
    try { scanner?.add(bytes) } catch { throw responseBudgetError(requestName) }
    if (consume) { await consume(bytes); return }
    return bytes
  }
  const blocks = []
  let current, offset = 0, size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      size += bytes.length
      if (size > maxBytes) throw responseBudgetError(requestName)
      try { scanner?.add(bytes) } catch { throw responseBudgetError(requestName) }
      if (consume) { await consume(bytes); continue }
      // Fixed-size blocks also bound bookkeeping for adversarial tiny chunks.
      for (let start = 0; start < bytes.length;) {
        if (!current || offset === current.length) { current = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - (size - bytes.length + start))); blocks.push(current); offset = 0 }
        const count = Math.min(bytes.length - start, current.length - offset)
        bytes.copy(current, offset, start, start + count)
        start += count
        offset += count
      }
    }
    if (blocks.length && offset < current.length) blocks[blocks.length - 1] = current.subarray(0, offset)
    return Buffer.concat(blocks, size)
  } catch (error) {
    try { await reader.cancel?.() } catch {}
    throw error
  } finally { reader.releaseLock?.() }
}

// Schema directories can be large and already buffered by fetch. Yield between
// small slices so parsing cannot monopolize Electron's IPC/event loop.
function cooperativeSchemaWriter(parser) {
  let yieldedAt = performance.now()
  return async bytes => {
    for (let offset = 0; offset < bytes.length; offset += 16 * 1024) {
      parser.write(bytes.subarray(offset, offset + 16 * 1024))
      if (performance.now() - yieldedAt >= 4) {
        await new Promise(resolve => setImmediate(resolve))
        yieldedAt = performance.now()
      }
    }
  }
}

/** A Comfy installation's schema directory is not a single canvas document.
 * Parse one definition at a time; retain the inputs used by model discovery and
 * compatibility, without a second full JSON string or unrelated help metadata.
 * Allocation guards apply per definition, not across all installed plugins.
 */
function objectInfoResult() {
  const result = Object.create(null)
  let retainedBytes = 128
  const reserve = bytes => {
    retainedBytes += bytes
    if (retainedBytes > MAX_COMFY_RETAINED_SCHEMA_BYTES) throw responseBudgetError('/object_info')
  }
  // Conservative allocation weights, independent of serialized response size.
  // In particular, tiny empty arrays/objects must not expand without a bound.
  function retain(value) {
    if (typeof value === 'string') { reserve(32 + value.length * 2); return }
    if (!value || typeof value !== 'object') { reserve(8); return }
    reserve(128)
    if (Array.isArray(value)) {
      for (const entry of value) { reserve(32); retain(entry) }
    } else for (const key in value) if (Object.hasOwn(value, key)) {
      reserve(64 + key.length * 2)
      retain(value[key])
    }
  }
  return { result, add(key, definition) {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new SyntaxError('/object_info contains an invalid node definition')
    const value = Object.hasOwn(definition, 'input') ? { input: definition.input } : {}
    reserve(64 + key.length * 2)
    retain(value)
    result[key] = value
  } }
}

function objectInfoParser() {
  const { JSONParser, TokenType } = require('@streamparser/json')
  const { JSON_BUDGET_LIMITS } = require('../services/canvasJsonBudget')
  const parser = new JSONParser({ paths: ['$.*'], keepStack: false, stringBufferSize: 65536 })
  const retained = objectInfoResult()
  let depth = 0, first = true, entries = 0, containers = 0
  parser.onToken = ({ token }) => {
    if (first) { first = false; if (token !== TokenType.LEFT_BRACE) throw new SyntaxError('/object_info must be an object') }
    if (token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET) {
      if (depth === 1) { entries = 0; containers = 0 }
      if (++depth > JSON_BUDGET_LIMITS.maxDepth || ++containers > JSON_BUDGET_LIMITS.maxContainers) throw responseBudgetError('/object_info')
    } else if (token === TokenType.RIGHT_BRACE || token === TokenType.RIGHT_BRACKET) depth--
    if (depth > 1 && [TokenType.STRING, TokenType.NUMBER, TokenType.TRUE, TokenType.FALSE, TokenType.NULL, TokenType.LEFT_BRACE, TokenType.LEFT_BRACKET].includes(token)
      && ++entries > JSON_BUDGET_LIMITS.maxEntries) throw responseBudgetError('/object_info')
  }
  parser.onValue = ({ key, value }) => retained.add(key, value)
  return { write: bytes => parser.write(bytes), end() { if (!parser.isEnded) parser.end(); if (first) throw new SyntaxError('empty /object_info'); return retained.result } }
}

const DEFAULT_LOCAL_COMFYUI_API_URL = 'http://127.0.0.1:8188'

const KNOWN_OUTPUT_KINDS = { SaveImage: 'image', PreviewImage: 'image', SaveAnimatedWEBP: 'image', SaveAnimatedPNG: 'image', SaveAudio: 'audio', PreviewAudio: 'audio', SaveVideo: 'video', SaveText: 'text', PreviewTextNode: 'text' }
const { workflowParameterUploadKind } = require('../../common/workflowMediaInput')

function graphOutputKind(node) {
  if (Object.hasOwn(KNOWN_OUTPUT_KINDS, node?.class_type)) return KNOWN_OUTPUT_KINDS[node.class_type]
  if (node?.class_type === 'VHS_VideoCombine' && typeof node.inputs?.format === 'string') {
    return node.inputs.format.startsWith('video/') ? 'video' : node.inputs.format.startsWith('image/') ? 'image' : undefined
  }
}

const EXECUTION_STATUSES = new Set([
  'catalog-loading',
  'compatibility-checking',
  'incompatible',
  'ready',
  'validating',
  'queued',
  'running',
  'completed',
  'validation-failed',
  'execution-failed',
  'interrupted',
  'cancelled',
])

class ComfyUIWorkflowError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'ComfyUIWorkflowError'
    this.code = code
    this.details = details
  }
}

async function prepareImageUpload(bytes, mimeType, extension) {
  try {
    return await imageUploadCopy(bytes, mimeType, extension)
  } catch (error) {
    if (error?.code === 'TOO_LARGE') throw new ComfyUIWorkflowError(error.code, error.message)
    throw new ComfyUIWorkflowError('VALIDATION', '图片无法压缩到 10 MB 以内，请缩小图片后重试（压缩支持不超过 3200 万像素的有效图片）。')
  }
}

function workflowKey(workflowId, workflowVersion) {
  const id = String(workflowId || '').trim()
  const version = String(workflowVersion || '').trim()
  if (!id || !version) throw new ComfyUIWorkflowError('VALIDATION', '工作流 ID 和版本不能为空')
  return `${id}@${version}`
}

function promptId(value) {
  const id = String(value || '').trim()
  if (!id) throw new ComfyUIWorkflowError('VALIDATION', 'promptId 不能为空')
  return id
}

function workflowOutputRequest(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ComfyUIWorkflowError('VALIDATION', '工作流输出参数必须是对象')
  }
  const filename = String(value.filename || '').trim()
  if (!filename) throw new ComfyUIWorkflowError('VALIDATION', '输出文件名不能为空')
  const subfolder = value.subfolder === undefined ? '' : String(value.subfolder || '').trim()
  const type = value.type === undefined ? '' : String(value.type || '').trim()
  if (type && !['input', 'output', 'temp'].includes(type)) {
    throw new ComfyUIWorkflowError('VALIDATION', '输出类型无效')
  }
  return { filename, subfolder, type }
}

function activeEnvironmentKey(current) {
  if (current?.activeId) return String(current.activeId)
  const environment = current?.environment
  return environment?.environmentId && environment?.version
    ? `${environment.environmentId}@${environment.version}`
    : null
}

// Releases of one image share its workflow contract; live dependencies are checked below.
function matchesWorkflowEnvironment(activeKey, workflow) {
  const active = splitEnvironmentKey(activeKey)
  return Boolean(active.version && active.id === workflow.environment.id)
}

function managedProcessAvailable(runtime) {
  const owner = runtime?.runtimeSnapshot?.processStatus?.owner
  return Boolean(runtime?.processRunning && owner !== 'external' && !runtime?.errorCode && !runtime?.runtimeSnapshot?.code && !['broken', 'failed', 'stopping'].includes(runtime?.status))
}

function runtimeUnavailableMessage(runtime) {
  if (runtime?.errorMessage) return runtime.errorMessage
  if (runtime?.runtimeSnapshot?.message) return runtime.runtimeSnapshot.message
  if (['starting', 'restarting'].includes(runtime?.status)) return 'ComfyUI 正在启动，请稍后重新检查'
  if (runtime?.status === 'stopping') return 'ComfyUI 正在停止'
  return 'ComfyUI 未启动'
}

function splitEnvironmentKey(key) {
  const value = String(key || '').trim()
  const marker = value.lastIndexOf('@')
  if (marker <= 0 || marker === value.length - 1) return { id: value || null, version: null, key: value || null }
  return { id: value.slice(0, marker), version: value.slice(marker + 1), key: value }
}

function environmentLabel(environment, fallback) {
  const name = String(environment?.name || '').trim()
  return name || fallback
}

function comboValues(definition) {
  const values = (candidate) => Array.isArray(candidate)
    ? candidate.filter((value) => typeof value === 'string' || typeof value === 'number')
    : []
  if (Array.isArray(definition)) {
    if (Array.isArray(definition[0])) return values(definition[0])
    if (definition[0] === 'COMBO' && definition[1] && typeof definition[1] === 'object') {
      return comboValues(definition[1])
    }
    return []
  }
  if (!definition || typeof definition !== 'object') return []
  for (const key of ['options', 'values', 'choices', 'enum']) {
    const next = definition[key]
    const direct = values(next)
    if (direct.length) return direct
    if (next && typeof next === 'object') {
      const nested = comboValues(next)
      if (nested.length) return nested
    }
  }
  return []
}

function apiUrl(options) {
  const raw = String(options?.apiUrl || '').replace(/\/+$/, '')
  if (!raw) throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', '当前 ComfyUI 环境没有可用 API 地址')
  return raw
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function dataImage(value) {
  if (typeof value !== 'string') return null
  if (value.length > Math.ceil(MAX_IMAGE_SOURCE_BYTES / 3) * 4 + 128) throw sourceBudgetError()
  const comma = value.slice(0, 128).indexOf(',')
  if (comma >= 0 && Math.floor((value.length - comma - 1) * 3 / 4) - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0) > MAX_IMAGE_SOURCE_BYTES) throw sourceBudgetError()
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(value)
  if (!match) return null
  return { mimeType: match[1].toLowerCase(), bytes: Buffer.from(match[2], 'base64') }
}

function imageExtension(mimeType) {
  return new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif']]).get(mimeType) || 'png'
}

function queuePromptId(item) {
  if (Array.isArray(item)) return typeof item[1] === 'string' ? item[1] : null
  if (item && typeof item === 'object') return String(item.prompt_id || item.promptId || item.id || '') || null
  return null
}

function queueContains(items, id) {
  return Array.isArray(items) && items.some((item) => queuePromptId(item) === id)
}

function historyEventTypes(entry) {
  const messages = entry?.status?.messages
  if (!Array.isArray(messages)) return []
  return messages.flatMap((message) => Array.isArray(message) && typeof message[0] === 'string' ? [message[0]] : [])
}

function historyStatus(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const events = historyEventTypes(entry)
  if (events.includes('execution_interrupted')) return 'interrupted'
  if (events.includes('execution_error')) return 'execution-failed'
  if (entry.status?.completed === true && entry.status?.status_str === 'success') return 'completed'
  if (entry.status?.status_str === 'error') return 'execution-failed'
  return null
}

function catalogError(error) {
  if (error instanceof ComfyUIWorkflowError) return error
  if (error instanceof ComfyUIWorkflowCatalogError) return new ComfyUIWorkflowError(error.code, error.message, error.details)
  return new ComfyUIWorkflowError('IO', String(error?.message || error), { cause: error })
}

function comboDefinition(definition) {
  if (Array.isArray(definition)) return Array.isArray(definition[0]) || definition[0] === 'COMBO'
  if (!definition || typeof definition !== 'object') return false
  return ['options', 'values', 'choices', 'enum'].some((key) => {
    const value = definition[key]
    return Array.isArray(value) || (value && typeof value === 'object' && comboDefinition(value))
  })
}

function runtimeModelIssues(graph, objectInfo, workflow) {
  if (!graph || typeof graph !== 'object' || !objectInfo || typeof objectInfo !== 'object') return []
  const declared = workflow.models || []
  const issues = []
  const seen = new Set()
  for (const node of Object.values(graph)) {
    if (!node || typeof node !== 'object' || !node.inputs || typeof node.inputs !== 'object') continue
    const definition = objectInfo[node.class_type]
    const input = definition && typeof definition === 'object' ? definition.input : null
    for (const [inputName, value] of Object.entries(node.inputs)) {
      if (typeof value !== 'string' || !comboDefinition(input?.required?.[inputName]) && !comboDefinition(input?.optional?.[inputName])) continue
      const inputDefinition = comboDefinition(input?.required?.[inputName]) ? input.required[inputName] : input.optional[inputName]
      const choices = comboValues(inputDefinition)
      if (choices.some((choice) => modelChoiceEquals(choice, value))) continue
      const basename = String(value).replace(/\\/g, '/').split('/').pop()
      const model = declared.find((candidate) => modelChoiceEquals(candidate.filename, value) || modelChoiceEquals(basename, candidate.filename))
      if (!model || seen.has(model.modelId)) continue
      seen.add(model.modelId)
      issues.push({
        modelId: model.modelId,
        reason: 'runtime-choice',
        relativePath: path.posix.join(model.targetDirectory, model.filename),
        source: clone(model.source),
        expectedChoices: choices.slice(0, 25),
        classType: node.class_type,
        inputName,
      })
    }
  }
  return issues
}

class ComfyUIWorkflowService {
  constructor(options = {}) {
    if (!options.environmentManager) throw new ComfyUIWorkflowError('VALIDATION', 'environmentManager is required')
    if (!options.catalogRepository) throw new ComfyUIWorkflowError('VALIDATION', 'catalogRepository is required')
    this.environmentManager = options.environmentManager
    this.catalogRepository = options.catalogRepository
    this.modelScope = options.modelScope || null
    this.networkCheck = options.networkCheck || checkNetwork
    this.fetch = options.fetch || global.fetch
    if (typeof this.fetch !== 'function') throw new ComfyUIWorkflowError('VALIDATION', 'fetch is required')
    this.webSocketFactory = options.webSocketFactory === null
      ? null
      : options.webSocketFactory || (typeof global.WebSocket === 'function' ? (url) => new global.WebSocket(url) : null)
    this.clientId = options.clientId || crypto.randomUUID()
    this.events = new EventEmitter()
    this.socket = null
    this.socketPromise = null
    this.compatibilityBatches = new Map()
    this.uninstallTasks = new Map()
    this.modelOperations = new Map()
  }

  onExecutionEvent(listener) {
    this.events.on('execution-event', listener)
    return () => this.events.off('execution-event', listener)
  }

  _modelRoot() {
    if (typeof this.environmentManager.getActiveModelRoot === 'function') {
      return this.environmentManager.getActiveModelRoot()
    }
    return this.environmentManager.getPaths()?.modelRoot || null
  }

  async list({ refresh = false } = {}) {
    let snapshot
    try { snapshot = await this.catalogRepository.get({ refresh }) } catch (error) { throw catalogError(error) }
    return snapshot.catalog.workflows.filter((workflow) => workflow.published !== false).map((workflow) => ({
      ...Object.fromEntries(['agent', 'imageToolbar', 'quickAccess', 'displayOrder', 'groupId', 'groupName', 'variantName', 'recommendedVramGb', 'isDefaultVariant', 'cloudScheme'].filter((field) => workflow[field] !== undefined).map((field) => [field, workflow[field]])),
      workflowId: workflow.workflowId,
      version: workflow.version,
      resourceFingerprint: crypto.createHash('sha256').update(JSON.stringify(workflow)).digest('hex'),
      name: workflow.name,
      description: workflow.description,
      coverImage: workflow.coverImage,
      updatedAt: workflow.updatedAt,
      environmentId: workflow.environment.id,
      environmentVersion: workflow.environment.version,
      environmentKey: workflow.environment.key,
      ...(workflow.outputs ? { outputs: workflow.outputs.map(({ nodeId, label, kind }) => ({ nodeId, label, ...(kind ? { kind } : {}) })) } : {}),
    }))
  }

  async _getWorkflowRelease(workflowId, workflowVersion, { preferCache = false } = {}) {
    workflowKey(workflowId, workflowVersion)
    try {
      return await this.catalogRepository.getWorkflow(workflowId, workflowVersion, { preferCache })
    } catch (error) {
      throw catalogError(error)
    }
  }

  async get(workflowId, workflowVersion) {
    const workflow = await this._getWorkflowRelease(workflowId, workflowVersion, { preferCache: true })
    let graph
    if (!workflow.outputs.length || workflow.outputs.some(output => !output.kind)) {
      // Type discovery uses the verified graph, independently of the local runtime.
      // An unavailable legacy graph leaves the type unknown, never guessed.
      let timer
      try {
        const result = await Promise.race([
          this.catalogRepository.getDocumentForWorkflow(workflow, 'api'),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000) }),
        ])
        graph = result?.document
      } catch { /* optional type discovery */ } finally { clearTimeout(timer) }
    }
    const outputsInferred = !workflow.outputs.length
    const outputDeclarations = outputsInferred
      ? Object.entries(graph || {}).flatMap(([nodeId, node]) => {
        const kind = graphOutputKind(node)
        return kind ? [{ nodeId, kind }] : []
      })
      : workflow.outputs
    const outputs = outputDeclarations.map(({ nodeId, label, kind }) => {
      const outputNode = graph?.[nodeId]
      const inferred = graphOutputKind(outputNode)
      const outputKind = kind || inferred || workflow.agent?.outputType
      return { nodeId, label, ...(outputKind ? { kind: outputKind } : {}) }
    })
    return {
      ...Object.fromEntries(['agent', 'imageToolbar', 'quickAccess', 'displayOrder', 'groupId', 'groupName', 'variantName', 'recommendedVramGb', 'isDefaultVariant', 'cloudScheme'].filter((field) => workflow[field] !== undefined).map((field) => [field, workflow[field]])),
      workflowId: workflow.workflowId,
      version: workflow.version,
      key: workflow.key,
      ...(outputsInferred ? { outputsInferred: true } : {}),
      name: workflow.name,
      description: workflow.description,
      coverImage: workflow.coverImage,
      updatedAt: workflow.updatedAt,
      environmentId: workflow.environment.id,
      environmentVersion: workflow.environment.version,
      environmentKey: workflow.environment.key,
      ...(workflow.preprocessing ? { preprocessing: clone(workflow.preprocessing) } : {}),
      parameters: workflow.parameters.map((parameter) => {
        const { id, label, description, type, required, requiredWhen, requiresMask, frontendOnly, gallery, templateSources, promptMode, default: defaultValue, validation, options } = parameter
        const upload = workflowParameterUploadKind(parameter, workflow.agent)
        return {
          id,
          label,
          description,
          type,
          ...(upload ? { upload } : {}),
          required,
          ...(requiredWhen ? { requiredWhen: clone(requiredWhen) } : {}),
          ...(frontendOnly !== undefined ? { frontendOnly } : {}),
          ...(gallery !== undefined ? { gallery } : {}),
          ...(templateSources ? { templateSources: [...templateSources] } : {}),
          ...(requiresMask ? { requiresMask: true, required: true } : {}),
          default: defaultValue,
          ...(promptMode ? { promptMode } : {}),
          validation: clone(validation),
          ...(options ? { options: clone(options) } : {}),
        }
      }),
      models: workflow.models.map(({ modelId, source, targetDirectory, filename, sizeBytes, sha256 }) => ({
        modelId,
        source: clone(source),
        targetDirectory,
        filename,
        sizeBytes,
        sha256,
      })),
      outputs,
    }
  }

  async analyzeModels({ apiWorkflow, uiWorkflow } = {}) {
    const objectInfo = await this._objectInfo(apiWorkflow, {
      assertRuntime: false,
      allowLocalFallback: true,
    })
    if (!objectInfo || typeof objectInfo !== 'object' || Array.isArray(objectInfo)) {
      throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', '/object_info 返回无效')
    }
    const analysis = analyzeWorkflowModels({ apiWorkflow, uiWorkflow, objectInfo })
    const root = this._modelRoot()
    const candidates = analysis.models.filter((model) => model.targetDirectory).map((model) => {
      const filename = model.filename.replace(/\\/g, '/')
      return { ...model, filename: path.posix.basename(filename), targetDirectory: path.posix.join(model.targetDirectory, path.posix.dirname(filename)), source: {} }
    })
    const issues = await this._checkModels({ models: candidates }, root)
    for (const model of analysis.models) {
      const issue = issues.find((item) => item.modelId === model.modelId)
      model.installed = !root || !model.targetDirectory || issue?.reason === 'io' ? null : !issue
    }
    return analysis
  }

  _environmentDetails(key, current) {
    const identity = splitEnvironmentKey(key)
    let environment = current?.environment && activeEnvironmentKey(current) === key ? current.environment : null
    if (!environment && identity.id && identity.version && typeof this.environmentManager.getVersion === 'function') {
      try { environment = this.environmentManager.getVersion(identity.id, identity.version) } catch {}
    }
    const installedStates = ['installed', 'ready', 'active']
    // Releases of the same image share the workflow contract. A newer installed
    // release can be selected even when this workflow names an older release.
    const installed = typeof this.environmentManager.list === 'function'
      ? this.environmentManager.list().some((item) => item.environmentId === identity.id && installedStates.includes(item.status))
      : Boolean(environment && installedStates.includes(environment.status))
    return {
      id: identity.id,
      version: identity.version,
      key: identity.key,
      name: environmentLabel(environment, identity.id || '未选择环境'),
      installed,
    }
  }

  _incompatible(workflow, code, details = {}) {
    const missingModels = Array.isArray(details.modelIssues) ? details.modelIssues : []
    const runtimeMissingModels = missingModels.filter((item) => item?.reason === 'runtime-choice')
    const missingNodes = Array.isArray(details.missingNodeTypes) ? details.missingNodeTypes : []
    const message = details.message || (
      code === 'ENVIRONMENT_MISMATCH'
        ? `工作流需要环境 ${workflow.environment.key}，当前激活环境为 ${details.activeEnvironment || '未激活'}`
        : code === 'ENVIRONMENT_BROKEN'
          ? '当前 ComfyUI 未运行或健康检查失败'
          : code === 'MISSING_NODES'
            ? `当前 ComfyUI 缺少节点：${missingNodes.join('、') || '未知'}`
            : code === 'MISSING_MODELS'
              ? runtimeMissingModels.length
                ? `ComfyUI 尚未加载工作流资源：${runtimeMissingModels.map((item) => item.relativePath || item.modelId).join('、')}。请确认工作流资源目录配置后重启 ComfyUI`
                : `缺少工作流资源文件：${missingModels.map((item) => item.relativePath || item.modelId).join('、') || '未知'}`
              : undefined
    )
    return {
      compatible: false,
      status: 'incompatible',
      code,
      workflowKey: workflow.key,
      expectedEnvironment: workflow.environment.key,
      officialValidation: { status: 'unavailable', reason: code },
      ...(message ? { message } : {}),
      ...details,
    }
  }

  async checkCompatibility(request, resources) {
    const key = activeEnvironmentKey(this.environmentManager.current())
    let batch = this.compatibilityBatches.get(key)
    if (!batch) {
      batch = { users: 0, probe: null }
      this.compatibilityBatches.set(key, batch)
    }
    batch.users += 1
    try { return await this._checkCompatibility(request, batch, resources) }
    finally {
      batch.users -= 1
      if (!batch.users && this.compatibilityBatches.get(key) === batch) this.compatibilityBatches.delete(key)
    }
  }

  _compatibilityProbe(batch) {
    if (!batch.probe) batch.probe = (async () => {
      const runtime = await this.environmentManager.runtimeState()
      if (!managedProcessAvailable(runtime)) return { runtime }
      try {
        const systemStats = await this._requestJson('/system_stats', 'GET', undefined, { assertRuntime: false, timeoutMs: 5000, runtimeSessionId: runtime?.runtimeSnapshot?.diagnostics?.sessionId })
        if (!systemStats || typeof systemStats !== 'object' || Array.isArray(systemStats)) throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', '/system_stats 返回无效')
        return { runtime, systemStats }
      } catch (error) { return { runtime, error } }
    })()
    const probe = batch.probe
    // Share only pending probes. Slow cloud documents must not extend the
    // lifetime of runtime evidence into a later refresh or execution check.
    void probe.finally(() => { if (batch.probe === probe) batch.probe = null }).catch(() => undefined)
    return probe
  }

  _objectInfo(graph, options = {}, batch) {
    const nodeTypes = [...new Set(Object.values(graph || {}).map(node => node?.class_type).filter(type => typeof type === 'string'))].sort()
    const key = JSON.stringify(nodeTypes)
    const pending = batch && (batch.schemas ||= new Map())
    if (pending?.has(key)) return pending.get(key)
    const request = this._requestJson('/object_info', 'GET', undefined, { ...options, nodeTypes })
    if (pending) {
      pending.set(key, request)
      void request.finally(() => { if (pending.get(key) === request) pending.delete(key) }).catch(() => undefined)
    }
    return request
  }

  async _checkCompatibility({ workflowId, workflowVersion }, batch, resources) {
    const identity = { key: workflowKey(workflowId, workflowVersion) }
    const root = this._modelRoot()
    const operation = this.uninstallTasks.get(this.modelOperations.get(path.resolve(root || '.')))
    const removing = operation && ['preparing', 'uninstalling'].includes(operation.status)
    const removed = await isUninstalled(this.catalogRepository, identity, root)
    if (removing || removed) {
      const snapshot = await this.catalogRepository.get({ preferCache: true })
      const indexed = snapshot.catalog.workflows.find((item) => item.key === identity.key)
      if (!indexed) throw new ComfyUIWorkflowError('NOT_FOUND', '工作流不存在')
      return this._incompatible(indexed, removing ? 'BUSY' : 'WORKFLOW_NOT_INSTALLED', { installed: false, message: removing ? '工作流资源文件正在卸载，请稍后重新检查' : '工作流已卸载，可重新安装' })
    }
    const workflow = resources?.workflow || await this._getWorkflowRelease(workflowId, workflowVersion, { preferCache: true })
    // Local installation is independent of whether the runtime is started or compatible.
    const localModelIssues = await this._checkModels(workflow)
    const installed = localModelIssues.length === 0
    const current = this.environmentManager.current()
    const activeEnvironment = activeEnvironmentKey(current)
    const requiredEnvironment = this._environmentDetails(workflow.environment.key, current)
    const activeEnvironmentDetails = this._environmentDetails(activeEnvironment, current)
    const environmentCheck = {
      ok: matchesWorkflowEnvironment(activeEnvironment, workflow),
      expected: workflow.environment.key,
      active: activeEnvironment,
    }
    if (!environmentCheck.ok) {
      return this._incompatible(workflow, 'ENVIRONMENT_MISMATCH', {
        installed,
        modelIssues: localModelIssues,
        activeEnvironment,
        requiredEnvironment,
        activeEnvironmentDetails,
        message: `工作流需要“${requiredEnvironment.name}”，当前激活的是“${activeEnvironmentDetails.name}”`,
        checks: { environment: environmentCheck },
      })
    }

    const probe = await this._compatibilityProbe(batch)
    const { runtime, systemStats } = probe
    const managedRunning = Boolean(runtime?.running && runtime?.processRunning && runtime?.health === 'reachable')
    // Process ownership and live health are separate evidence. A health snapshot
    // captured during startup must not prevent probing an already live process.
    if (!managedProcessAvailable(runtime)) {
      return this._incompatible(workflow, 'ENVIRONMENT_BROKEN', {
        installed,
        modelIssues: localModelIssues,
        activeEnvironment,
        requiredEnvironment,
        activeEnvironmentDetails,
        message: runtimeUnavailableMessage(runtime),
        runtime,
        checks: { environment: environmentCheck, runtime: { ok: false, managedRunning, snapshot: runtime } },
      })
    }

    let graph, objectInfo
    try {
      if (probe.error) throw probe.error
      const document = resources || await this.catalogRepository.getDocumentForWorkflow(workflow, 'api')
      graph = document.document
      objectInfo = await this._objectInfo(graph, { assertRuntime: false, timeoutMs: 5000, runtimeSessionId: runtime?.runtimeSnapshot?.diagnostics?.sessionId }, batch)
    } catch (error) {
      const normalized = catalogError(error)
      const failureRuntime = normalized.details?.runtime
      return this._incompatible(workflow, normalized.code, {
        installed,
        modelIssues: localModelIssues,
        activeEnvironment,
        requiredEnvironment,
        activeEnvironmentDetails,
        message: normalized.message,
        checks: {
          environment: environmentCheck,
          runtime: { ok: false, managedRunning: failureRuntime ? false : managedRunning, snapshot: failureRuntime || runtime, systemStats },
        },
      })
    }

    const requiredNodeTypes = [...new Set(Object.values(graph).map((node) => node.class_type))].sort()
    const missingNodeTypes = requiredNodeTypes.filter((classType) => !objectInfo[classType])
    const liveModelIssues = runtimeModelIssues(graph, objectInfo, workflow)
    const modelIssues = [...localModelIssues]
    for (const issue of liveModelIssues) {
      if (!modelIssues.some((current) => current.modelId === issue.modelId)) modelIssues.push(issue)
    }
    const checks = {
      environment: environmentCheck,
      runtime: { ok: true, managedRunning, snapshot: runtime, systemStats },
      nodes: { ok: missingNodeTypes.length === 0, requiredNodeTypes, missingNodeTypes },
      models: { ok: modelIssues.length === 0, issues: modelIssues },
    }
    if (missingNodeTypes.length) {
      return this._incompatible(workflow, 'MISSING_NODES', {
        installed,
        activeEnvironment,
        requiredEnvironment,
        activeEnvironmentDetails,
        missingNodeTypes,
        modelIssues,
        checks,
        officialValidation: { status: 'not-submitted', reason: 'MISSING_NODES' },
      })
    }
    if (modelIssues.length) {
      return this._incompatible(workflow, 'MISSING_MODELS', {
        installed,
        activeEnvironment,
        requiredEnvironment,
        activeEnvironmentDetails,
        missingNodeTypes: [],
        modelIssues,
        checks,
        officialValidation: { status: 'not-submitted', reason: 'MISSING_MODELS' },
      })
    }
    return {
      compatible: true,
      installed,
      status: 'ready',
      code: null,
      workflowKey: workflow.key,
      expectedEnvironment: workflow.environment.key,
      activeEnvironment,
      requiredEnvironment,
      activeEnvironmentDetails,
      missingNodeTypes: [],
      modelIssues: [],
      checks,
      officialValidation: { status: 'pending' },
    }
  }

  async installModels(request = {}) {
    const root = this._operationRoot(request.modelRoot)
    if (this.modelOperations.has(root)) throw new ComfyUIWorkflowError('BUSY', '工作流资源文件正在安装或卸载，请稍后重试')
    this.modelOperations.set(root, 'install')
    try { return await this._installModels(request, root) }
    finally { this.modelOperations.delete(root) }
  }

  _operationRoot(expected) {
    const current = this._modelRoot()
    if (!current) throw new ComfyUIWorkflowError('VALIDATION', '请先设置工作流安装位置')
    const root = path.resolve(current)
    if (expected && root !== path.resolve(expected)) throw new ComfyUIWorkflowError('CONFLICT', '工作流资源目录已改变，请重新打开设置后重试')
    return root
  }

  async startUninstall({ workflowId, workflowVersion, modelRoot } = {}) {
    const key = workflowKey(workflowId, workflowVersion)
    const root = this._operationRoot(modelRoot)
    const pendingId = this.modelOperations.get(root)
    const pending = this.uninstallTasks.get(pendingId)
    if (pending?.workflowKey === key) return clone(pending)
    if (pendingId) throw new ComfyUIWorkflowError('BUSY', '工作流资源文件正在安装或卸载，请稍后重试')
    // Reserve before the first await so repeated IPC requests cannot race.
    const task = { taskId: crypto.randomUUID(), workflowKey: key, modelRoot: root, status: 'preparing', progress: 0, processedFiles: 0, totalFiles: 0, error: null }
    this.uninstallTasks.set(task.taskId, task)
    this.modelOperations.set(root, task.taskId)
    // Bound retained task snapshots without discarding live work.
    if (this.uninstallTasks.size > 200) {
      for (const [id, old] of this.uninstallTasks) {
        if (['completed', 'failed'].includes(old.status)) { this.uninstallTasks.delete(id); break }
      }
    }
    setImmediate(() => void this._uninstall(task, workflowId, workflowVersion))
    return clone(task)
  }

  getUninstallTask(taskId) {
    const task = this.uninstallTasks.get(taskId)
    if (!task) throw new ComfyUIWorkflowError('NOT_FOUND', '卸载任务不存在')
    return clone(task)
  }

  assertModelDownloadStartAllowed({ destination } = {}) {
    if (!destination) return
    const target = path.resolve(destination)
    for (const [root, taskId] of this.modelOperations) {
      if (!this.uninstallTasks.has(taskId)) continue
      const relative = path.relative(root, target)
      const parent = path.relative(target, root)
      const overlaps = (value) => !path.isAbsolute(value) && value !== '..' && !value.startsWith(`..${path.sep}`)
      if (overlaps(relative) || overlaps(parent)) throw new ComfyUIWorkflowError('BUSY', '对应工作流资源目录正在卸载，请稍后下载')
    }
  }

  async _uninstall(task, workflowId, workflowVersion) {
    try {
      const workflow = await this._getWorkflowRelease(workflowId, workflowVersion, { preferCache: true })
      const files = releaseFiles(this.catalogRepository, workflow, task.modelRoot)
      const downloads = this.modelScope?.getDownloadReservations?.(task.modelRoot)?.jobs || []
      const destinations = new Set(files.map((file) => file.target))
      if (downloads.some((job) => job.destination && destinations.has(path.resolve(job.destination)))) {
        throw new ComfyUIWorkflowError('BUSY', '对应工作流资源正在下载，请等待下载完成后卸载')
      }
      // Validate the complete deletion plan before removing the first file.
      for (const file of files) await validateFile(file.root, file.target)
      task.totalFiles = files.length
      task.status = 'uninstalling'
      await setUninstalled(this.catalogRepository, workflow, task.modelRoot, true)
      for (const file of files) {
        if (await validateFile(file.root, file.target)) {
          try { await fs.promises.unlink(file.target) } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
        task.processedFiles += 1
        task.progress = Math.floor(100 * task.processedFiles / task.totalFiles)
      }
      task.status = 'completed'
      task.progress = 100
    } catch (error) {
      task.status = 'failed'
      task.code = ['VERIFY', 'BUSY', 'NOT_FOUND', 'CONFLICT'].includes(error.code) ? error.code : 'IO'
      task.error = `工作流卸载失败：${error.message}`
    } finally {
      if (this.modelOperations.get(task.modelRoot) === task.taskId) this.modelOperations.delete(task.modelRoot)
    }
  }

  async _installModels({ workflowId, workflowVersion, modelIds } = {}, root) {
    const workflow = await this._getWorkflowRelease(workflowId, workflowVersion, { preferCache: true })
    if (!this.modelScope || typeof this.modelScope.downloadFile !== 'function') {
      throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', 'ModelScope 下载服务不可用')
    }
    // Model downloads target the shared model directory and do not require a selected image.
    if (modelIds !== undefined && (!Array.isArray(modelIds) || modelIds.some((id) => typeof id !== 'string' || !id.trim()))) {
      throw new ComfyUIWorkflowError('VALIDATION', 'modelIds 必须是非空字符串数组')
    }
    const requested = modelIds ? new Set(modelIds.map((id) => id.trim())) : null
    const declared = new Map(workflow.models.map((model) => [model.modelId, model]))
    if (requested) {
      for (const modelId of requested) {
        if (!declared.has(modelId)) throw new ComfyUIWorkflowError('NOT_FOUND', `工作流未声明工作流资源: ${modelId}`, { modelId })
      }
    }
    const issues = await this._checkModels(workflow, root)
    const missingIds = new Set(issues.map((issue) => issue.modelId))
    const candidates = workflow.models.filter((model) => missingIds.has(model.modelId) && (!requested || requested.has(model.modelId)))
    await this._assertModelDownloadPrerequisites(candidates, root)
    const models = []
    const retained = []
    try {
      for (const model of candidates) {
        const destination = this._modelDestination(model, root)
        const task = await this.modelScope.downloadFile({
          repoType: model.source.repoType,
          repoId: model.source.repoId,
          revision: model.source.revision,
          filePath: model.source.filePath,
          destination,
          size: model.sizeBytes,
          sha256: model.sha256,
          maxRetries: 3,
        })
        if (this.modelScope.retainJob && this.modelScope.waitForJob) {
          retained.push({ jobId: task.jobId, release: this.modelScope.retainJob(task.jobId) })
        }
        models.push({
          modelId: model.modelId,
          relativePath: path.posix.join(model.targetDirectory, model.filename),
          taskId: task.taskId,
          jobId: task.jobId,
          ...(task.reused === true ? { reused: true } : {}),
        })
      }
      await setUninstalled(this.catalogRepository, workflow, root, false)
      return { models }
    } finally {
      // Keep every started task, even if starting a later model failed. The UI
      // may close while downloading, so the backend owns the installation lifetime.
      if (retained.length) {
        void Promise.allSettled(retained.map(({ jobId }) => this.modelScope.waitForJob(jobId)))
          .then(() => retained.forEach(({ release }) => release()))
      }
    }
  }

  async _assertModelDownloadPrerequisites(models, modelRoot = this._modelRoot()) {
    if (!models.length) return
    if (!modelRoot) throw new ComfyUIWorkflowError('VALIDATION', '请先设置工作流安装位置')
    const reservations = typeof this.modelScope.getDownloadReservations === 'function'
      ? this.modelScope.getDownloadReservations(modelRoot)
      : { totalRemainingBytes: 0, jobs: [] }
    const reservedDestinations = new Set(
      (reservations.jobs || [])
        .filter((job) => typeof job?.destination === 'string' && job.destination)
        .map((job) => path.resolve(job.destination))
    )
    let requestedRemainingBytes = 0
    for (const model of models) {
      const destination = this._modelDestination(model, modelRoot)
      if (reservedDestinations.has(destination)) continue
      const partPath = `${destination}.part`
      let partSize = 0
      try { partSize = (await fs.promises.stat(partPath)).size } catch {}
      requestedRemainingBytes += Math.max(0, Number(model.sizeBytes || 0) - partSize)
    }
    const requiredBytes = requestedRemainingBytes
    let disk
    try {
      disk = await this.environmentManager.diskSpace(modelRoot, requiredBytes)
    } catch (error) {
      throw new ComfyUIWorkflowError('IO', '无法检查共享工作流资源目录磁盘空间', { cause: error })
    }
    if (!disk?.ok) {
      throw new ComfyUIWorkflowError('DISK_SPACE', '共享工作流资源目录磁盘空间不足', {
        path: modelRoot,
        requiredBytes: Number(disk?.requiredBytes ?? requiredBytes) + Number(disk?.reservedBytes || 0),
        availableBytes: disk?.availableBytes,
        activeDownloadRemainingBytes: Number(reservations.totalRemainingBytes || 0),
      })
    }
    let network
    try {
      network = await this.networkCheck({ endpoints: ['https://www.modelscope.cn'], timeoutMs: 8000 })
    } catch (error) {
      throw new ComfyUIWorkflowError('NETWORK', '无法检查 ModelScope 网络连接', { cause: error })
    }
    if (!network?.ok) throw new ComfyUIWorkflowError('NETWORK', '无法连接 ModelScope，暂时无法下载工作流资源', { checks: network?.checks || [] })
  }

  async parameterOptions({ workflowId, workflowVersion } = {}) {
    const workflow = await this._getWorkflowRelease(workflowId, workflowVersion, { preferCache: true })
    const active = activeEnvironmentKey(this.environmentManager.current())
    if (!matchesWorkflowEnvironment(active, workflow)) {
      throw new ComfyUIWorkflowError('ENVIRONMENT_MISMATCH', '当前激活环境与工作流不一致', {
        expectedEnvironment: workflow.environment.key,
        activeEnvironment: active,
      })
    }
    await this._assertRuntime()
    const modelParameters = workflow.parameters.filter(parameter => !parameter.frontendOnly && parameter.type === 'model')
    if (!modelParameters.length) return { options: {} }
    const api = await this.catalogRepository.getDocumentForWorkflow(workflow, 'api')
    const objectInfo = await this._objectInfo(api.document, { assertRuntime: false })
    const options = {}
    for (const parameter of modelParameters) {
      let choices = null
      for (const mapping of parameter.mappings) {
        const node = api.document[mapping.nodeId]
        const definition = node && objectInfo?.[node.class_type]?.input
        const input = definition?.required?.[mapping.inputName] || definition?.optional?.[mapping.inputName]
        const nextChoices = comboValues(input)
        if (!nextChoices.length) {
          choices = []
          break
        }
        choices = choices === null ? nextChoices : choices.filter((value) => nextChoices.includes(value))
      }
      options[parameter.id] = choices || []
    }
    return { options }
  }

  async run({ workflowId, workflowVersion, parameters = {} }) {
    const workflow = await this._getWorkflowRelease(workflowId, workflowVersion, { preferCache: true })
    let resources
    try {
      resources = await this.catalogRepository.getDocumentForWorkflow(workflow, 'api')
    } catch (error) {
      throw catalogError(error)
    }
    const compatibility = await this.checkCompatibility({ workflowId, workflowVersion }, { ...resources, workflow })
    if (!compatibility.compatible) {
      throw new ComfyUIWorkflowError(compatibility.code || 'ENVIRONMENT_BROKEN', '工作流与当前 ComfyUI 环境不兼容', { compatibility })
    }
    const baseUrl = apiUrl(this.environmentManager.getActiveStartOptions())
    const executionEnvironment = compatibility.activeEnvironment
    const assertEnvironment = () => {
      if (activeEnvironmentKey(this.environmentManager.current()) !== executionEnvironment || apiUrl(this.environmentManager.getActiveStartOptions()) !== baseUrl) throw new ComfyUIWorkflowError('ENVIRONMENT_MISMATCH', 'ComfyUI 环境已变化，请重新提交')
    }
    assertEnvironment()
    const prompt = await this._injectParameters(resources.document, workflow, parameters, { baseUrl, assertEnvironment })
    assertEnvironment()
    await this._ensureWebSocket(baseUrl)
    assertEnvironment()
    const endpoint = `${baseUrl}/prompt`
    let response
    try {
      response = await this.fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, client_id: this.clientId }),
      })
    } catch (error) {
      throw await this._connectionError('提交 ComfyUI 工作流失败', error, executionEnvironment, baseUrl, compatibility.checks?.runtime?.snapshot?.runtimeSnapshot?.diagnostics?.sessionId)
    }
    const official = await this._responseJson(response, '/prompt')
    if (!response.ok || official?.error || !official?.prompt_id) {
      throw new ComfyUIWorkflowError('COMFYUI_VALIDATION', 'ComfyUI 未接受该工作流', {
        official,
        httpStatus: response.status,
      })
    }
    return {
      status: 'queued',
      promptId: official.prompt_id,
      number: official.number,
      workflowKey: workflow.key,
      official,
    }
  }

  async history(value) {
    const id = promptId(value)
    const endpoint = `/history/${encodeURIComponent(id)}`
    let official = await this._requestJson(endpoint, 'GET')
    const entry = official && typeof official === 'object' ? official[id] : null
    let status = historyStatus(entry)
    if (!status) {
      const queue = await this.queue()
      if (queueContains(queue.official.queue_running, id)) status = 'running'
      else if (queueContains(queue.official.queue_pending, id)) status = 'queued'
      else {
        // These are separate snapshots: a prompt can finish after /history was
        // read and leave /queue before the next request. An empty queue is not
        // cancellation evidence. Re-read history, keeping polling alive until
        // ComfyUI publishes an authoritative terminal state and its outputs.
        official = await this._requestJson(endpoint, 'GET')
        status = historyStatus(official?.[id]) || 'running'
      }
    }
    return { promptId: id, status, official }
  }

  async output(value) {
    const output = workflowOutputRequest(value)
    await this._assertRuntime()
    const baseUrl = apiUrl(this.environmentManager.getActiveStartOptions())
    const query = new URLSearchParams({ filename: output.filename })
    if (output.subfolder) query.set('subfolder', output.subfolder)
    if (output.type) query.set('type', output.type)
    let response
    try {
      response = await this.fetch(`${baseUrl}/view?${query.toString()}`, { method: 'GET' })
    } catch (error) {
      throw new ComfyUIWorkflowError('NETWORK', '下载 ComfyUI 输出失败', { cause: error })
    }
    if (!response.ok) {
      throw new ComfyUIWorkflowError('NETWORK', `ComfyUI 输出返回 HTTP ${response.status}`, { httpStatus: response.status })
    }
    let bytes
    try {
      bytes = await readResponseBytes(response, MAX_BINARY_BYTES, 'ComfyUI 输出')
    } catch (error) {
      if (error?.code === 'TOO_LARGE') throw error
      throw new ComfyUIWorkflowError('NETWORK', '读取 ComfyUI 输出失败', { cause: error })
    }
    if (!bytes.length) throw new ComfyUIWorkflowError('COMFYUI_EXECUTION', 'ComfyUI 输出为空')
    const mimeType = String(response.headers?.get?.('content-type') || '').split(';', 1)[0].trim()
    return { bytes, mimeType: mimeType || 'application/octet-stream' }
  }

  async queue() {
    const official = await this._requestJson('/queue', 'GET')
    if (!official || !Array.isArray(official.queue_running) || !Array.isArray(official.queue_pending)) {
      throw new ComfyUIWorkflowError('COMFYUI_EXECUTION', '/queue 返回无效队列结构', { official })
    }
    return {
      running: official.queue_running.map(queuePromptId).filter(Boolean),
      pending: official.queue_pending.map(queuePromptId).filter(Boolean),
      official,
    }
  }

  async cancel({ promptId: value } = {}) {
    const id = promptId(value)
    const queue = await this.queue()
    if (queue.running.includes(id)) throw new ComfyUIWorkflowError('CONFLICT', '任务正在运行，请使用中断操作', { promptId: id })
    if (!queue.pending.includes(id)) throw new ComfyUIWorkflowError('NOT_FOUND', '排队任务不存在', { promptId: id })
    const official = await this._request('/queue', 'POST', { delete: [id] }, { allowEmpty: true })
    return { promptId: id, status: 'cancelled', official }
  }

  async interrupt({ promptId: value } = {}) {
    const id = promptId(value)
    const queue = await this.queue()
    if (queue.pending.includes(id)) throw new ComfyUIWorkflowError('CONFLICT', '任务仍在排队，请使用取消操作', { promptId: id })
    if (!queue.running.includes(id)) throw new ComfyUIWorkflowError('NOT_FOUND', '运行中任务不存在', { promptId: id })
    const official = await this._request('/interrupt', 'POST', { prompt_id: id }, { allowEmpty: true })
    return { promptId: id, status: 'interrupted', official }
  }

  async _assertRuntime() {
    const runtime = await this.environmentManager.runtimeState()
    if (!managedProcessAvailable(runtime)) {
      throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', runtimeUnavailableMessage(runtime), { runtime })
    }
    if (!runtime.running || runtime.health !== 'reachable') {
      const stats = await this._requestJson('/system_stats', 'GET', undefined, { assertRuntime: false, timeoutMs: 5000, runtimeSessionId: runtime?.runtimeSnapshot?.diagnostics?.sessionId })
      if (!stats || typeof stats !== 'object' || Array.isArray(stats)) throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', '/system_stats 返回无效', { runtime })
    }
    return runtime
  }

  async _connectionError(message, cause, environment, baseUrl, sessionId) {
    const details = { cause }
    // Capture the failed session now; a later restart must not rewrite the cause.
    // Diagnostic failures never hide the original request failure.
    try {
      const sameEnvironment = () => environment && activeEnvironmentKey(this.environmentManager.current()) === environment && apiUrl(this.environmentManager.getActiveStartOptions()) === baseUrl
      if (sessionId && sameEnvironment()) {
        const runtime = await this.environmentManager.runtimeState()
        if (sameEnvironment() && (!runtime?.activeId || runtime.activeId === environment) && runtime?.runtimeSnapshot?.diagnostics?.sessionId === sessionId && ['failed', 'broken'].includes(runtime?.status)) details.runtime = runtime
      }
    } catch {}
    return new ComfyUIWorkflowError('NETWORK', message, details)
  }

  async _request(relativePath, method, body, options = {}) {
    const runtime = options.assertRuntime !== false ? await this._assertRuntime() : null
    const sessionId = runtime?.runtimeSnapshot?.diagnostics?.sessionId || options.runtimeSessionId
    const environment = activeEnvironmentKey(this.environmentManager.current())
    let baseUrl
    try {
      baseUrl = apiUrl(this.environmentManager.getActiveStartOptions())
    } catch (error) {
      if (!options.allowLocalFallback) throw error
      baseUrl = DEFAULT_LOCAL_COMFYUI_API_URL
    }
    let response
    try {
      const init = body === undefined
        ? { method }
        : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      if (options.timeoutMs) init.signal = AbortSignal.timeout(options.timeoutMs)
      response = await this.fetch(`${baseUrl}${relativePath}`, init)
    } catch (error) {
      throw await this._connectionError(`请求 ComfyUI ${relativePath} 失败`, error, environment, baseUrl, sessionId)
    }
    if (!response.ok) {
      let official = null
      try { official = await this._responseJson(response, relativePath) } catch {}
      throw new ComfyUIWorkflowError('NETWORK', `ComfyUI ${relativePath} 返回 HTTP ${response.status}`, { official, httpStatus: response.status })
    }
    if (options.allowEmpty) {
      if (response.body || typeof response.text === 'function') {
        const bodyText = (await readResponseBytes(response, MAX_COMFY_JSON_BYTES, relativePath, new JsonBudgetScanner(MAX_COMFY_JSON_BYTES))).toString('utf8')
        if (!bodyText.trim()) return null
        try { return JSON.parse(bodyText) } catch { return bodyText }
      }
      return null
    }
    return this._responseJson(response, relativePath, options)
  }

  async _requestJson(relativePath, method, body, options = {}) {
    return this._request(relativePath, method, body, options)
  }

  async _responseJson(response, requestName, options = {}) {
    try {
      const projection = createComfyResponseProjection(requestName, { nodeTypes: options.nodeTypes, budgetError: () => responseBudgetError(requestName) })
      if (projection) {
        const consume = requestName === '/object_info' ? cooperativeSchemaWriter(projection) : bytes => projection.write(bytes)
        if (response.body || typeof response.text === 'function' || typeof response.arrayBuffer === 'function') {
          // Streaming allocation is independent of total wire size: ignored
          // workflows and diagnostics are validated but never constructed.
          const maxBytes = response.body?.getReader ? Infinity : MAX_COMFY_JSON_BYTES
          await readResponseBytes(response, maxBytes, requestName, undefined, consume)
        } else {
          for (const bytes of encodeJsonChunks(await response.json())) await consume(bytes)
        }
        const value = projection.end()
        if (requestName !== '/object_info') return value
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError('Invalid /object_info')
        const result = Object.create(null)
        for (const [key, definition] of Object.entries(value)) {
          if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new SyntaxError('Invalid node definition')
          result[key] = definition
        }
        return result
      }
      if (requestName === '/object_info') {
        const parser = objectInfoParser()
        if (response.body || typeof response.text === 'function' || typeof response.arrayBuffer === 'function') {
          await readResponseBytes(response, MAX_COMFY_JSON_BYTES, requestName, undefined, cooperativeSchemaWriter(parser))
          return parser.end()
        }
        // Legacy integration transports already construct JSON themselves.
        const value = await response.json()
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError('Invalid /object_info')
        const retained = objectInfoResult()
        for (const [key, definition] of Object.entries(value)) {
          assertJsonValueBudget(definition, MAX_COMFY_JSON_BYTES)
          retained.add(key, definition)
        }
        return retained.result
      }
      if (response.body || typeof response.text === 'function' || typeof response.arrayBuffer === 'function') {
        const body = (await readResponseBytes(response, MAX_COMFY_JSON_BYTES, requestName, new JsonBudgetScanner(MAX_COMFY_JSON_BYTES))).toString('utf8')
        if (!body.trim()) throw new Error('empty body')
        return JSON.parse(body)
      }
      const value = await response.json()
      assertJsonValueBudget(value, MAX_COMFY_JSON_BYTES)
      return value
    } catch (error) {
      if (error?.code === 'TOO_LARGE') throw error
      if (error?.code === 'DOCUMENT_TOO_LARGE') throw responseBudgetError(requestName)
      throw new ComfyUIWorkflowError('NETWORK', `${requestName} 返回了无效 JSON`, { cause: error })
    }
  }

  async _checkModels(workflow, modelRoot = this._modelRoot()) {
    if (!modelRoot) {
      return workflow.models.map((model) => ({
        modelId: model.modelId,
        reason: 'model-root',
        relativePath: path.posix.join(model.targetDirectory, model.filename),
        source: clone(model.source),
      }))
    }
    const resolvedRoot = path.resolve(modelRoot)
    let realRoot = resolvedRoot
    try { realRoot = await fs.promises.realpath(resolvedRoot) } catch {}
    const invalid = []
    for (const model of workflow.models) {
      const relativePath = path.posix.join(model.targetDirectory, model.filename)
      const issue = (reason, details = {}) => invalid.push({
        modelId: model.modelId,
        reason,
        relativePath,
        source: clone(model.source),
        ...details,
      })
      const directoryVariants = modelDirectoryVariants(model.targetDirectory)
      const candidatePaths = directoryVariants.length
        ? directoryVariants.map((directory) => path.resolve(resolvedRoot, directory, model.filename))
        : [path.resolve(resolvedRoot, model.targetDirectory, model.filename)]
      if (candidatePaths.some((candidate) => {
        const relative = path.relative(resolvedRoot, candidate)
        return path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)
      })) {
        issue('outside-model-root')
        continue
      }
      let filePath = null
      let stat = null
      let firstIoError = null
      for (const candidate of candidatePaths) {
        try {
          const candidateStat = await fs.promises.stat(candidate)
          if (!candidateStat.isFile()) continue
          filePath = candidate
          stat = candidateStat
          break
        } catch (error) {
          if (error.code !== 'ENOENT' && !firstIoError) firstIoError = error
        }
      }
      if (!filePath || !stat) {
        if (firstIoError) issue('io', { message: firstIoError.message })
        else issue('missing')
        continue
      }
      try {
        const realFile = await fs.promises.realpath(filePath)
        const realRelative = path.relative(realRoot, realFile)
        if (path.isAbsolute(realRelative) || realRelative === '..' || realRelative.startsWith(`..${path.sep}`)) {
          issue('outside-model-root')
          continue
        }
        if (stat.size <= 0 || model.sizeBytes !== undefined && stat.size !== model.sizeBytes) {
          issue('size', { expectedSizeBytes: model.sizeBytes, actualSizeBytes: stat.size })
          continue
        }
      } catch (error) {
        issue('io', { message: error.message })
      }
    }
    return invalid
  }

  _modelDestination(model, modelRoot = this._modelRoot()) {
    if (!modelRoot) throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', '共享工作流资源目录不可用')
    const root = path.resolve(modelRoot)
    const destination = path.resolve(root, model.targetDirectory, model.filename)
    const relative = path.relative(root, destination)
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
      throw new ComfyUIWorkflowError('VERIFY', '工作流资源目标目录超出共享工作流资源目录', { modelId: model.modelId })
    }
    return destination
  }

  async _injectParameters(graph, workflow, parameters, options = {}) {
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw new ComfyUIWorkflowError('VALIDATION', '工作流参数必须是对象')
    const declared = new Map(workflow.parameters.map((parameter) => [parameter.id, parameter]))
    for (const id of Object.keys(parameters)) {
      if (!declared.has(id)) throw new ComfyUIWorkflowError('VALIDATION', `工作流不接受参数: ${id}`)
    }
    const prompt = clone(graph)
    const { isMissing, workflowParameterActive, workflowParameterRequired } = require('../../common/workflowInputRules')
    const { workflowParameterDefault, workflowParameterExecutionValue } = require('../../common/workflowPromptDefaults')
    const values = Object.fromEntries(workflow.parameters.map(parameter => [parameter.id, workflowParameterExecutionValue(parameter, Object.hasOwn(parameters, parameter.id) ? parameters[parameter.id] : workflowParameterDefault(parameter))]))
    // Validate all declared bound values and mappings before uploading anything.
    for (const parameter of workflow.parameters) {
      if (parameter.frontendOnly || !workflowParameterActive(parameter, values)) continue
      const value = values[parameter.id]
      if (workflowParameterRequired(parameter, values, workflow.parameters) && isMissing(value)) throw new ComfyUIWorkflowError('VALIDATION', `缺少必填参数: ${parameter.label || parameter.id}`)
      try { validateParameterValue(value, parameter.type, parameter.validation, `parameters.${parameter.id}`) }
      catch (error) { throw catalogError(error) }
      for (const mapping of parameter.mappings) {
        if (!prompt[mapping.nodeId]?.inputs || !Object.hasOwn(prompt[mapping.nodeId].inputs, mapping.inputName)) throw new ComfyUIWorkflowError('VERIFY', `参数目标不存在: ${parameter.id}`, { mapping })
      }
    }
    for (const parameter of workflow.parameters) {
      // Auxiliary values are consumed by the renderer's preprocessing step.
      if (parameter.frontendOnly) continue
      const active = workflowParameterActive(parameter, values)
      const mediaKind = workflowParameterUploadKind(parameter, workflow.agent) || (parameter.type === 'image' ? 'image' : undefined)
      let value = active ? values[parameter.id] : mediaKind ? '' : undefined
      if (mediaKind && parameter.requiredWhen?.length && isMissing(value)) value = ''
      if (value === undefined) continue
      if (mediaKind && !isMissing(value)) {
        options.assertEnvironment?.()
        value = await this._uploadMediaParameter(value, mediaKind, options.baseUrl, options.assertEnvironment)
        options.assertEnvironment?.()
      }
      for (const mapping of parameter.mappings) {
        const node = prompt[mapping.nodeId]
        if (!node || !node.inputs || !Object.prototype.hasOwnProperty.call(node.inputs, mapping.inputName)) {
          throw new ComfyUIWorkflowError('VERIFY', `参数目标不存在: ${parameter.id}`, { mapping })
        }
        node.inputs[mapping.inputName] = value
      }
    }
    return prompt
  }

  async uploadInput({ bytes, filename, mimeType, signal } = {}) {
    const { workflowMediaInputDescriptor, workflowInputFilenameSafe } = require('../../common/workflowMediaInput')
    const assertActive = () => { if (signal?.aborted) throw new ComfyUIWorkflowError('CANCELLED', '素材上传已取消') }
    assertActive()
    if (bytes?.byteLength > MAX_IMAGE_SOURCE_BYTES) throw sourceBudgetError()
    let descriptor
    try { descriptor = workflowMediaInputDescriptor(filename, mimeType) }
    catch (error) { throw new ComfyUIWorkflowError('VALIDATION', error.message) }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || descriptor.kind !== 'image' && bytes.byteLength > descriptor.maxBytes) throw new ComfyUIWorkflowError('VALIDATION', `素材必须是小于 ${descriptor.maxBytes / 1024 / 1024} MB 的有效文件`)
    const baseUrl = apiUrl(this.environmentManager.getActiveStartOptions())
    const environment = activeEnvironmentKey(this.environmentManager.current())
    const assertEnvironment = () => {
      assertActive()
      if (activeEnvironmentKey(this.environmentManager.current()) !== environment || apiUrl(this.environmentManager.getActiveStartOptions()) !== baseUrl) throw new ComfyUIWorkflowError('ENVIRONMENT_MISMATCH', '素材上传期间 ComfyUI 环境已变化，请重新提交')
    }
    await this._assertRuntime()
    assertEnvironment()
    const upload = descriptor.kind === 'image' ? await prepareImageUpload(bytes, descriptor.mimeType, descriptor.extension) : { bytes, mimeType: descriptor.mimeType, extension: descriptor.extension }
    assertEnvironment()
    if (typeof global.FormData !== 'function' || typeof global.Blob !== 'function') throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', '当前运行环境不支持素材上传')
    const form = new global.FormData()
    form.append('image', new global.Blob([upload.bytes], { type: upload.mimeType }), `evai-${crypto.randomUUID()}${upload.extension}`)
    form.append('type', 'input')
    form.append('subfolder', 'evai-agent')
    form.append('overwrite', 'false')
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000)
    let response, official
    try {
      // ComfyUI's /upload/image raw-file endpoint stores videos/audio too; its
      // multipart field is still named image. Never overwrite another task's input.
      response = await this.fetch(`${baseUrl}/upload/image`, { method: 'POST', body: form, signal: requestSignal, redirect: 'error' })
      assertEnvironment()
      official = await this._responseJson(response, '/upload/image')
      assertEnvironment()
    } catch (error) {
      assertEnvironment()
      if (error instanceof ComfyUIWorkflowError) throw error
      throw new ComfyUIWorkflowError(requestSignal.aborted ? 'TIMEOUT' : 'NETWORK', requestSignal.aborted ? '素材上传超时' : '上传素材到 ComfyUI 失败', { cause: error })
    }
    if (!response.ok || !workflowInputFilenameSafe(official?.name) || official.name.includes('/') || official.type && official.type !== 'input' || official.subfolder !== undefined && official.subfolder !== '' && !workflowInputFilenameSafe(official.subfolder)) throw new ComfyUIWorkflowError('COMFYUI_VALIDATION', 'ComfyUI 未返回安全的输入素材路径', { official, httpStatus: response.status })
    return official.subfolder ? `${official.subfolder}/${official.name}` : official.name
  }

  async _uploadImageParameter(value, targetBaseUrl, assertEnvironment) {
    const image = dataImage(value)
    if (!image) {
      if (/^(data:|https?:|blob:|evai-asset:)/i.test(value)) throw new ComfyUIWorkflowError('VALIDATION', '图片尚未准备为有效的本地上传数据，请重新选择图片')
      return value
    }
    if (image.bytes.length === 0) {
      throw new ComfyUIWorkflowError('VALIDATION', '图片参数必须是有效图片')
    }
    if (typeof global.FormData !== 'function' || typeof global.Blob !== 'function') {
      throw new ComfyUIWorkflowError('ENVIRONMENT_BROKEN', '当前运行环境不支持 ComfyUI 图片上传')
    }
    const upload = await prepareImageUpload(image.bytes, image.mimeType, `.${imageExtension(image.mimeType)}`)
    assertEnvironment?.()
    const form = new global.FormData()
    form.append('image', new global.Blob([upload.bytes], { type: upload.mimeType }), `evai-${crypto.randomUUID()}${upload.extension}`)
    form.append('type', 'input')
    form.append('subfolder', 'evai')
    form.append('overwrite', 'false')
    const baseUrl = targetBaseUrl || apiUrl(this.environmentManager.getActiveStartOptions())
    let response
    try {
      response = await this.fetch(`${baseUrl}/upload/image`, { method: 'POST', body: form })
    } catch (error) {
      throw new ComfyUIWorkflowError('NETWORK', '上传图片到 ComfyUI 失败', { cause: error })
    }
    const official = await this._responseJson(response, '/upload/image')
    const invalidPath = part => typeof part !== 'string' || /[\\\u0000-\u001f:]/.test(part) || part.startsWith('/') || part.split('/').some(segment => segment === '..' || segment === '.')
    if (!response.ok || !official?.name || invalidPath(official.name) || official.name.includes('/') || official.type && official.type !== 'input' || official.subfolder !== undefined && invalidPath(official.subfolder)) {
      throw new ComfyUIWorkflowError('COMFYUI_VALIDATION', 'ComfyUI 未接受图片输入', { official, httpStatus: response.status })
    }
    return official.subfolder ? `${official.subfolder}/${official.name}` : official.name
  }

  async _uploadMediaParameter(value, kind, targetBaseUrl, assertEnvironment) {
    if (kind === 'image') return this._uploadImageParameter(value, targetBaseUrl, assertEnvironment)
    if (typeof value === 'string' && value.length > Math.ceil(25 * 1024 * 1024 / 3) * 4 + 128) throw sourceBudgetError()
    const { workflowMediaInputDescriptor, workflowInputFilenameSafe } = require('../../common/workflowMediaInput')
    const match = typeof value === 'string' && /^data:([^;,]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value)
    if (!match) {
      if (/^(data:|https?:|blob:|evai-asset:)/i.test(value) || !workflowInputFilenameSafe(value)) throw new ComfyUIWorkflowError('VALIDATION', '参考素材尚未准备为有效的本地上传数据，请重新选择素材')
      return value
    }
    let descriptor
    try { descriptor = workflowMediaInputDescriptor('connected-input', match[1], `reference_${kind}`) }
    catch (error) { throw new ComfyUIWorkflowError('VALIDATION', error.message) }
    const bytes = Buffer.from(match[2], 'base64')
    if (!bytes.length || bytes.length > 25 * 1024 * 1024 || bytes.toString('base64').replace(/=+$/, '') !== match[2].replace(/=+$/, '')) throw new ComfyUIWorkflowError('VALIDATION', '参考素材必须是小于 25 MB 的有效媒体数据')
    if (targetBaseUrl && apiUrl(this.environmentManager.getActiveStartOptions()) !== targetBaseUrl) throw new ComfyUIWorkflowError('ENVIRONMENT_MISMATCH', '素材上传期间 ComfyUI 环境已变化，请重新提交')
    return this.uploadInput({ bytes, filename: `connected-input${descriptor.extension}`, mimeType: descriptor.mimeType })
  }

  async _ensureWebSocket(baseUrl) {
    if (!this.webSocketFactory || this.socket?.readyState === 1) return
    if (this.socketPromise) return this.socketPromise
    const wsUrl = `${baseUrl.replace(/^http/i, 'ws')}/ws?clientId=${encodeURIComponent(this.clientId)}`
    this.socketPromise = new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 1500)
      timer.unref?.()
      try {
        const socket = this.webSocketFactory(wsUrl)
        this.socket = socket
        const onOpen = () => finish()
        const onError = () => finish()
        const onMessage = (event) => this._handleSocketMessage(event?.data ?? event)
        const onClose = () => { if (this.socket === socket) this.socket = null }
        if (typeof socket.addEventListener === 'function') {
          socket.addEventListener('open', onOpen)
          socket.addEventListener('error', onError)
          socket.addEventListener('message', onMessage)
          socket.addEventListener('close', onClose)
        } else {
          socket.onopen = onOpen
          socket.onerror = onError
          socket.onmessage = onMessage
          socket.onclose = onClose
        }
      } catch {
        finish()
      }
    }).finally(() => { this.socketPromise = null })
    return this.socketPromise
  }

  _handleSocketMessage(raw) {
    let official
    try {
      const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : null
      if (!bytes && typeof raw !== 'string') return
      if (bytes) {
        const first = bytes.find(byte => ![9, 10, 13, 32].includes(byte))
        if (first !== 123) return // ComfyUI binary previews begin with an integer event type.
      }
      const projection = createComfyResponseProjection('/ws', { budgetError: () => responseBudgetError('/ws') })
      if (bytes) {
        for (let offset = 0; offset < bytes.length; offset += 65536) projection.write(bytes.subarray(offset, offset + 65536))
      } else for (let offset = 0; offset < raw.length;) {
        let end = Math.min(offset + 16384, raw.length)
        if (end < raw.length && raw.charCodeAt(end - 1) >= 0xd800 && raw.charCodeAt(end - 1) <= 0xdbff) end--
        projection.write(Buffer.from(raw.slice(offset, end)))
        offset = end
      }
      official = projection.end()
    } catch {
      return
    }
    const type = official?.type
    const data = official?.data
    const id = data?.prompt_id
    if (!id) return
    const status = new Map([
      ['execution_start', 'running'],
      ['executing', data?.node === null ? 'completed' : 'running'],
      ['execution_success', 'completed'],
      ['execution_error', 'execution-failed'],
      ['execution_interrupted', 'interrupted'],
    ]).get(type)
    if (!status || !EXECUTION_STATUSES.has(status)) return
    this.events.emit('execution-event', {
      promptId: id,
      status,
      receivedAt: new Date().toISOString(),
      official,
    })
  }
}

module.exports = {
  ComfyUIWorkflowError,
  ComfyUIWorkflowService,
  EXECUTION_STATUSES,
  historyStatus,
  queuePromptId,
}
