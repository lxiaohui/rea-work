const fs = require('fs')
const path = require('path')
const { randomUUID, randomInt } = require('crypto')
const { fileURLToPath, pathToFileURL } = require('url')
const { WORKFLOW_AGENT_CAPABILITIES } = require('../../../common/workflowAgentConfiguration')
const { isMissing, workflowParameterActive, workflowParameterRequired } = require('../../../common/workflowInputRules')
const { validateParameterValue } = require('../../comfyui/workflowCatalogRepository')
const { workflowParameterDefault, workflowParameterExecutionValue } = require('../../../common/workflowPromptDefaults')
const { workflowMediaInputDescriptor, workflowInputFilenameSafe } = require('../../../common/workflowMediaInput')
const { evaiClientHeaders } = require('../../../common/evaiClientHeader')
const { workflowAgentContract, compareWorkflowPreference, isQwenImageWorkflow } = require('./workflowDiscoveryContract')

const PROTOCOL = 'configured_comfyui_workflow'
const modelId = item => `comfyui-workflow:${item.groupId ? `group:${item.groupId}` : `workflow:${item.workflowId}`}`
const failure = (code, message, details = {}) => Object.assign(new Error(message), { code, ...details })
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const clone = value => JSON.parse(JSON.stringify(value))
const assertActive = signal => { if (signal?.aborted) throw failure('CANCELLED', '工作流已取消') }
const textResult = (body, success = true) => ({ contentItems: [{ type: 'inputText', text: JSON.stringify(body) }], success })
const groupKey = entry => `${entry.agent?.outputType || entry.workflow?.agent?.outputType || 'unknown'}:${entry.id || modelId(entry)}`
const groupCount = entries => new Set(entries.map(groupKey)).size
const preview = (text, length) => Array.from(String(text || '')).slice(0, length).join('')

function discoverySummary(entry, availableOnly) {
  const workflow = entry.workflow
  return {
    model_id: entry.id, name: entry.name, description: preview(entry.description, 200),
    output_type: workflow.agent.outputType, capabilities: entry.capabilities || [...workflow.agent.capabilities],
    workflow_id: workflow.workflowId, workflow_version: workflow.workflowVersion,
    available: entry.available === true, installed: entry.installed === true,
    ...(!entry.available ? { disabledReason: preview(entry.disabledReason, 300) } : {}),
    variants: workflow.variants.filter(variant => !availableOnly || variant.available).map(variant => ({
      workflow_id: variant.workflowId, workflow_version: variant.workflowVersion, name: variant.name,
      available: variant.available === true, installed: variant.installed === true,
      ...(!variant.available ? { disabledReason: preview(variant.disabledReason, 300) } : {}),
    })),
  }
}
const environmentIdentity = service => {
  const manager = service.environmentManager
  if (!manager) return null
  const current = manager.current?.()
  return JSON.stringify([current?.activeId || current?.activeEnvironmentKey || current?.activeKey || (current?.environment ? `${current.environment.environmentId}@${current.environment.version}` : null), manager.getActiveStartOptions?.()?.apiUrl])
}

function declaredControls(detail) {
  const field = role => detail.parameters.find(parameter => detail.agent.parameterRoles[parameter.id] === role)
  const choices = role => [...new Set((field(role)?.validation?.values || []).map(String))]
  const duration = field('duration')?.validation
  return {
    aspectRatios: choices('aspect_ratio'),
    resolutions: choices('resolution'),
    ...(duration && (duration.values?.length || duration.minimum !== undefined && duration.maximum !== undefined) ? {
      durationRules: { default: duration.values?.length ? { values: [...duration.values] } : { min: duration.minimum, max: duration.maximum, step: duration.step || 1 } },
    } : {}),
  }
}

function validateValues(parameters, values, { generated = new Set(), initial = false } = {}) {
  const missingParameters = []
  for (const parameter of parameters) {
    if (initial && generated.has(parameter.id)) continue
    if (initial && parameter.requiredWhen?.some(rule => generated.has(rule.parameterId)) && !parameter.required) continue
    if (!workflowParameterActive(parameter, values)) continue
    const value = workflowParameterExecutionValue(parameter, values[parameter.id])
    if (isMissing(value)) {
      if (workflowParameterRequired(parameter, values, parameters)) missingParameters.push({ id: parameter.id, label: parameter.label || parameter.id, type: parameter.type, requiredWhen: parameter.requiredWhen })
      continue
    }
    try { validateParameterValue(value, parameter.type, parameter.validation || {}, `parameters.${parameter.id}`) } catch (error) { throw failure('INVALID_PARAMETERS', `${parameter.label || parameter.id}: ${error.message}`) }
    const rules = parameter.validation || {}
    if (rules.step && typeof value === 'number' && Math.abs((value - (rules.minimum || 0)) / rules.step - Math.round((value - (rules.minimum || 0)) / rules.step)) > 1e-8) throw failure('INVALID_PARAMETERS', `${parameter.label || parameter.id}不符合步长`)
  }
  if (missingParameters.length) throw failure('MISSING_PARAMETERS', `请补充${missingParameters.map(item => item.label).join('、')}`, { missingParameters })
}

async function abortable(operation, signal, timeoutMs = 30000) {
  assertActive(signal)
  let timer, abort
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(failure('TIMEOUT', '工作流请求超时')), timeoutMs)
      abort = () => reject(failure('CANCELLED', '工作流已取消'))
      signal?.addEventListener('abort', abort, { once: true })
    })])
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
}

/** The published directory is the sole authority. Installed workflows also work
 * without an EvaiX switch; execution rechecks the exact release and installation. */
class ConfiguredWorkflowRegistry {
  constructor({ getWorkflowService, preprocess, fetch = global.fetch, pollIntervalMs = 1200, timeoutMs = 30 * 60 * 1000 } = {}) {
    this.getWorkflowService = getWorkflowService
    this.preprocess = preprocess
    this.fetch = fetch
    this.pollIntervalMs = pollIntervalMs
    this.timeoutMs = timeoutMs
    this.catalog = { images: [], videos: [] }
    this.entries = []
    this.publishedEntries = []
  }

  models(outputType) { return clone(this.catalog[outputType === 'video' ? 'videos' : 'images']) }

  async _directory() {
    const service = this.getWorkflowService?.()
    if (!service) return { service: null, entries: [], publishedEntries: [] }
    const latest = new Map()
    for (const entry of await service.list({ refresh: true })) {
      if (entry.published === false) continue
      const previous = latest.get(entry.workflowId)
      if (!previous || entry.version.localeCompare(previous.version, 'en', { numeric: true }) > 0 || entry.version === previous.version && Date.parse(entry.updatedAt) > Date.parse(previous.updatedAt)) latest.set(entry.workflowId, entry)
    }
    // Keep current releases, then resolve actual local installation independently
    // of the optional publisher Agent configuration.
    const publishedEntries = [...latest.values()]
    return { service, entries: publishedEntries, publishedEntries }
  }

  async _entry(service, summary) {
    const detail = await service.get(summary.workflowId, summary.version)
    if (detail.workflowId !== summary.workflowId || detail.version !== summary.version || modelId(detail) !== modelId(summary)) throw failure('STALE_WORKFLOW', '工作流配置已变化，请重新选择')
    let compatibility
    try { compatibility = await service.checkCompatibility({ workflowId: detail.workflowId, workflowVersion: detail.version }) }
    catch (error) { compatibility = { compatible: false, installed: false, code: error.code, message: error.message } }
    if (!detail.agent?.enabled && compatibility.installed !== true) throw failure('WORKFLOW_NOT_INSTALLED', '工作流未安装且未启用 EvaiX', { notEligible: true })
    let agent
    try { agent = workflowAgentContract(detail) }
    catch (error) { throw Object.assign(error, { installed: compatibility.installed === true }) }
    if (summary.agent?.enabled && agent.outputType !== summary.agent.outputType) throw failure('STALE_WORKFLOW', '工作流配置已变化，请重新选择')
    if (!detail.outputs?.length) compatibility = { ...compatibility, compatible: false, code: 'OUTPUT_NOT_CONFIGURED', message: '工作流未配置返回素材节点，请在上传页选择输出节点后重新发布' }
    let parameterOptions
    if (compatibility.compatible === true && detail.parameters.some(parameter => parameter.type === 'model')) {
      try { parameterOptions = (await service.parameterOptions({ workflowId: detail.workflowId, workflowVersion: detail.version })).options }
      catch (error) { compatibility = { ...compatibility, compatible: false, message: error.message } }
    }
    const available = compatibility.compatible === true
    const reason = available ? '' : compatibility.message || ({ MISSING_MODELS: '工作流所需资源未安装', MISSING_NODES: '缺少工作流所需节点', WORKFLOW_NOT_INSTALLED: '工作流未安装', ENVIRONMENT_MISMATCH: '当前 ComfyUI 环境与工作流不匹配', ENVIRONMENT_BROKEN: 'ComfyUI 未启动或环境不可用' }[compatibility.code] || '工作流当前不可用，请检查本地 ComfyUI 配置')
    return {
      id: modelId(summary), name: summary.groupName || detail.name, displayName: summary.groupName || detail.name, description: detail.description || '', coverImage: detail.coverImage,
      local: true, protocol: PROTOCOL, available, disabledReason: reason,
      comfyuiAvailable: available, comfyuiUnavailableReason: reason, installed: compatibility.installed === true,
      capabilities: [...agent.capabilities], ...declaredControls({ ...detail, agent }),
      workflow: { groupKey: summary.groupId ? `group:${summary.groupId}` : `workflow:${summary.workflowId}`, workflowId: detail.workflowId, workflowVersion: detail.version, agent, parameters: detail.parameters, ...(parameterOptions ? { parameterOptions } : {}), outputs: detail.outputs, preprocessing: detail.preprocessing, environmentKey: detail.environmentKey, resourceFingerprint: summary.resourceFingerprint, variantName: detail.variantName, isDefaultVariant: detail.isDefaultVariant, compatibility },
    }
  }

  async _collectEntries(service, entries) {
    const models = new Array(entries.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
      while (next < entries.length) {
        const index = next++
        const summary = entries[index]
        try { models[index] = await this._entry(service, summary) } catch (error) {
          if (error.notEligible || (!summary.agent?.enabled && !error.installed)) continue
          models[index] = { id: modelId(summary), name: summary.groupName || summary.name, displayName: summary.groupName || summary.name, description: summary.description || '', local: true, protocol: PROTOCOL, available: false, installed: error.installed === true, disabledReason: error.message, comfyuiAvailable: false, comfyuiUnavailableReason: error.message, aspectRatios: [], resolutions: [], workflow: { groupKey: summary.groupId ? `group:${summary.groupId}` : `workflow:${summary.workflowId}`, workflowId: summary.workflowId, workflowVersion: summary.version, agent: summary.agent || { outputType: 'unknown', capabilities: [], parameterRoles: {} }, parameters: [] } }
        }
      }
    }))
    return models.filter(Boolean)
  }

  _groupEntries(entries) {
    const groups = new Map()
    for (const entry of entries) {
      const key = groupKey(entry)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(entry)
    }
    const catalog = { images: [], videos: [], unknown: [] }
    for (const variants of groups.values()) {
      variants.sort((a, b) => Number(b.available) - Number(a.available) || Number(b.installed) - Number(a.installed) || Number(Boolean(b.workflow.isDefaultVariant)) - Number(Boolean(a.workflow.isDefaultVariant)) || a.workflow.workflowId.localeCompare(b.workflow.workflowId) || b.workflow.workflowVersion.localeCompare(a.workflow.workflowVersion, 'en', { numeric: true }))
      const selected = { ...variants[0], workflow: { ...variants[0].workflow,
        variants: variants.map(item => ({ workflowId: item.workflow.workflowId, workflowVersion: item.workflow.workflowVersion, name: item.workflow.variantName || item.name, available: item.available, disabledReason: item.disabledReason, installed: item.installed, isDefaultVariant: item.workflow.isDefaultVariant })) } }
      catalog[selected.workflow.agent.outputType === 'video' ? 'videos' : selected.workflow.agent.outputType === 'image' ? 'images' : 'unknown'].push(selected)
    }
    catalog.images.sort(compareWorkflowPreference)
    return catalog
  }

  async refresh() {
    const { service, entries } = await this._directory()
    const models = await this._collectEntries(service, entries)
    this.entries = models
    this.publishedEntries = entries
    this.catalog = this._groupEntries(models)
    return clone(this.catalog)
  }

  async list(filters = {}) {
    if (!object(filters)
      || (filters.output_type !== undefined && !['image', 'video'].includes(filters.output_type))
      || (filters.capability !== undefined && !WORKFLOW_AGENT_CAPABILITIES.includes(filters.capability))
      || (filters.available_only !== undefined && typeof filters.available_only !== 'boolean')
      || (filters.query !== undefined && (typeof filters.query !== 'string' || filters.query.length > 200))) {
      throw failure('INVALID_FILTER', '工作流筛选条件无效，请使用工具声明的类型和用途')
    }
    const query = filters.query?.trim().toLocaleLowerCase() || ''
    const availableOnly = filters.available_only === true
    await this.refresh()
    const entries = this.entries
    const publishedEntries = this.publishedEntries
    const enabled = publishedEntries.filter(entry => entry.agent?.enabled)
    const candidates = entries.filter(entry => (!filters.output_type || entry.workflow.agent.outputType === filters.output_type)
      && (!filters.capability || entry.workflow.agent.capabilities.includes(filters.capability))
      && (!query || [entry.name, entry.description, entry.workflow.agent.displayName, entry.workflow.variantName].some(value => String(value || '').toLocaleLowerCase().includes(query))))
    const catalog = this._groupEntries(candidates)
    const matches = [...catalog.images, ...catalog.videos, ...catalog.unknown]
    const available = matches.filter(entry => entry.available)
    const returned = availableOnly ? available : matches
    return {
      scope: 'published_installed_or_evaix_enabled',
      filters: { ...(filters.output_type ? { output_type: filters.output_type } : {}), ...(filters.capability ? { capability: filters.capability } : {}), ...(query ? { query } : {}), available_only: availableOnly },
      summary: {
        published_groups: new Set(publishedEntries.map(modelId)).size, published_variants: publishedEntries.length,
        enabled_groups: groupCount(enabled), enabled_variants: enabled.length,
        installed_groups: groupCount(entries.filter(entry => entry.installed)),
        installed_variants: entries.filter(entry => entry.installed).length,
        discovered_groups: groupCount(entries), discovered_variants: entries.length,
        image_groups: groupCount(entries.filter(entry => entry.workflow.agent.outputType === 'image')),
        video_groups: groupCount(entries.filter(entry => entry.workflow.agent.outputType === 'video')),
        excluded_not_installed_or_enabled_variants: publishedEntries.length - entries.length,
        matched_groups: matches.length, available_groups: available.length, returned_groups: returned.length,
      },
      workflows: returned.map(entry => discoverySummary(entry, availableOnly)),
      recommended_model_id: returned.find(entry => entry.available && !isQwenImageWorkflow(entry))?.id || null,
      next_step: !matches.length
        ? 'No installed or EvaiX-enabled workflow matches these filters. Installation is independent of the EvaiX switch. Do not infer that an unlisted workflow is unpublished.'
        : !available.length
          ? `Matching workflows exist but are unavailable. ${availableOnly ? 'Repeat with available_only=false to see disabledReason and exact IDs; then ' : 'Inspect disabledReason; '}call evai_get_configured_workflow with the exact IDs for diagnostics. Do not silently substitute another workflow.`
          : 'Call evai_get_configured_workflow with model_id, workflow_id and workflow_version before running. Prefer available Flux2 over Qwen-image2.1 for matching image tasks; use Qwen only when explicitly requested by the user. Only listed variants match these filters.',
    }
  }

  async get(id, { workflowId, workflowVersion } = {}) {
    if (!String(id || '').startsWith('comfyui-workflow:')) throw failure('UNKNOWN_WORKFLOW', '请选择已配置的工作流')
    if (Boolean(workflowId) !== Boolean(workflowVersion)) throw failure('INVALID_RELEASE', '需要同时提供工作流 ID 和版本')
    if (!workflowId) {
      await this.refresh()
      const matches = [...this.catalog.images, ...this.catalog.videos].filter(item => item.id === id)
      if (matches.length > 1) throw failure('AMBIGUOUS_WORKFLOW', '该组同时包含图片和视频方案，请同时指定工作流 ID 和版本')
      const entry = matches[0]
      if (!entry) throw failure('UNKNOWN_WORKFLOW', '工作流已停用或未发布，请重新选择')
      return clone(entry)
    }
    const { service, entries } = await this._directory()
    const summary = entries.find(item => modelId(item) === id && item.workflowId === workflowId && item.version === workflowVersion)
    if (!summary) throw failure('STALE_WORKFLOW', '指定工作流已停用、移除或版本已变化，请重新选择')
    return this._entry(service, summary)
  }

  async _image(value, signal) {
    if (typeof value !== 'string' || !value || /^data:image\/(png|jpeg|webp|gif);base64,/i.test(value)) return value
    let bytes, extension
    if (/^https?:\/\//i.test(value)) {
      const response = await abortable(this.fetch(value, { signal, redirect: 'error', headers: evaiClientHeaders(value) }), signal)
      if (!response.ok) throw failure('IMAGE_INPUT', `读取图片失败 (${response.status})`)
      if (Number(response.headers?.get?.('content-length')) > 25 * 1024 * 1024) throw failure('IMAGE_INPUT', '图片输入超过 25 MB')
      bytes = Buffer.from(await abortable(response.arrayBuffer(), signal)); extension = path.extname(new URL(value).pathname)
    } else {
      const source = value.startsWith('file:') ? fileURLToPath(value) : value
      if (!path.isAbsolute(source)) return value // Existing ComfyUI input filename.
      const stat = await fs.promises.stat(source)
      if (!stat.isFile() || stat.size > 25 * 1024 * 1024) throw failure('IMAGE_INPUT', '图片输入必须是小于 25 MB 的文件')
      bytes = await fs.promises.readFile(source); extension = path.extname(source)
    }
    assertActive(signal)
    if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw failure('IMAGE_INPUT', '图片输入为空或超过 25 MB')
    let mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' })[extension.toLowerCase()]
    if (!mime) { bytes = await require('sharp')(bytes).png().toBuffer(); mime = 'image/png' }
    return `data:${mime};base64,${bytes.toString('base64')}`
  }

  async _media(value, role, service, signal) {
    assertActive(signal)
    if (typeof value !== 'string' || !value) return value
    const initialEnvironment = environmentIdentity(service)
    const assertEnvironment = () => { assertActive(signal); if (environmentIdentity(service) !== initialEnvironment) throw failure('ENVIRONMENT_CHANGED', '素材准备期间 ComfyUI 环境已变化') }
    const remote = /^https?:\/\//i.test(value)
    const source = value.startsWith('file:') ? fileURLToPath(value) : value
    if (!remote && !path.isAbsolute(source)) {
      if (!workflowInputFilenameSafe(source)) throw failure('MEDIA_INPUT', '已有 ComfyUI 素材文件名无效')
      try { workflowMediaInputDescriptor(path.posix.basename(source), undefined, role) } catch (error) { throw failure('MEDIA_INPUT', error.message) }
      return source
    }
    let filename, descriptor, bytes
    if (remote) {
      const downloadSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000)
      const response = await abortable(this.fetch(value, { signal: downloadSignal, redirect: 'error', headers: evaiClientHeaders(value) }), signal, 60000)
      assertEnvironment()
      if (!response.ok) throw failure('MEDIA_INPUT', `读取参考素材失败 (${response.status})`)
      filename = decodeURIComponent(path.posix.basename(new URL(value).pathname)) || 'input'
      try { descriptor = workflowMediaInputDescriptor(filename, response.headers?.get?.('content-type'), role) } catch (error) { throw failure('MEDIA_INPUT', error.message) }
      if (!path.extname(filename)) filename += descriptor.extension
      if (Number(response.headers?.get?.('content-length')) > descriptor.maxBytes) throw failure('MEDIA_INPUT', `参考素材超过 ${descriptor.maxBytes / 1024 / 1024} MB`)
      if (response.body?.[Symbol.asyncIterator]) {
        const chunks = []; let size = 0
        const readBody = async () => {
          for await (const chunk of response.body) {
            assertEnvironment(); size += chunk.byteLength
            if (size > descriptor.maxBytes) throw failure('MEDIA_INPUT', '参考素材超过大小限制')
            chunks.push(Buffer.from(chunk))
          }
        }
        await abortable(readBody(), signal, 60000)
        bytes = Buffer.concat(chunks, size)
      } else bytes = Buffer.from(await abortable(response.arrayBuffer(), signal, 60000))
    } else {
      filename = path.basename(source)
      try { descriptor = workflowMediaInputDescriptor(filename, undefined, role) } catch (error) { throw failure('MEDIA_INPUT', error.message) }
      const stat = await fs.promises.stat(source)
      if (!stat.isFile() || stat.size > descriptor.maxBytes) throw failure('MEDIA_INPUT', `参考素材必须是小于 ${descriptor.maxBytes / 1024 / 1024} MB 的文件`)
      const chunks = []; let size = 0
      for await (const chunk of fs.createReadStream(source, { signal })) {
        assertEnvironment(); size += chunk.length
        if (size > descriptor.maxBytes) throw failure('MEDIA_INPUT', '参考素材超过大小限制')
        chunks.push(chunk)
      }
      bytes = Buffer.concat(chunks, size)
    }
    assertEnvironment()
    if (!bytes.length || bytes.length > descriptor.maxBytes) throw failure('MEDIA_INPUT', '参考素材为空或超过大小限制')
    if (typeof service.uploadInput !== 'function') throw failure('MEDIA_INPUT', '当前 ComfyUI 服务不支持参考素材上传')
    const uploaded = await abortable(service.uploadInput({ bytes, filename, mimeType: descriptor.mimeType, signal }), signal, 60000)
    assertEnvironment()
    if (!workflowInputFilenameSafe(uploaded)) throw failure('MEDIA_INPUT', 'ComfyUI 未返回有效的参考素材路径')
    return uploaded
  }

  async _prepare(entry, supplied, service, signal, context) {
    const detail = entry.workflow
    if (!object(supplied)) throw failure('INVALID_PARAMETERS', 'parameters 必须为参数 ID 对应值的对象')
    const declared = new Set(detail.parameters.map(item => item.id))
    for (const id of Object.keys(supplied)) if (!declared.has(id)) throw failure('INVALID_PARAMETERS', `工作流不接受参数: ${id}`)
    let values = Object.fromEntries(detail.parameters.flatMap(parameter => Object.hasOwn(supplied, parameter.id) ? [[parameter.id, supplied[parameter.id]]] : workflowParameterDefault(parameter) !== undefined ? [[parameter.id, workflowParameterDefault(parameter)]] : []))
    const generated = new Set(detail.preprocessing?.outputs.map(item => item.parameterId))
    if (detail.preprocessing && typeof this.preprocess !== 'function') throw failure('PREPROCESSING_UNAVAILABLE', '工作流需要执行前处理，请确认 EvaiX 页面可用并已登录')
    validateValues(detail.parameters, values, { initial: true, generated })
    // Generated selectors can activate currently hidden image fields after preprocessing.
    for (const parameter of detail.parameters) if (parameter.type === 'image' && !isMissing(values[parameter.id]) && (workflowParameterActive(parameter, values) || parameter.requiredWhen?.some(rule => generated.has(rule.parameterId)))) values[parameter.id] = await this._image(values[parameter.id], signal)
    if (detail.preprocessing) {
      context.onProgress?.({ status: 'preprocessing', workflowId: detail.workflowId })
      const processed = await abortable(this.preprocess({ preprocessing: detail.preprocessing, parameterDefinitions: detail.parameters, parameters: values, signal, ...context }), signal, 120000)
      if (!object(processed) || Object.keys(processed).some(id => !declared.has(id))) throw failure('PREPROCESSING_FAILED', '执行前处理未返回有效工作流参数')
      values = processed
    }
    validateValues(detail.parameters, values)
    for (const parameter of detail.parameters) {
      const role = detail.agent.parameterRoles[parameter.id]
      if (['reference_video', 'reference_audio'].includes(role) && workflowParameterActive(parameter, values) && !isMissing(values[parameter.id])) values[parameter.id] = await this._media(values[parameter.id], role, service, signal)
    }
    const modelParameters = detail.parameters.filter(parameter => parameter.type === 'model' && workflowParameterActive(parameter, values))
    if (modelParameters.length) {
      const options = await abortable(service.parameterOptions({ workflowId: detail.workflowId, workflowVersion: detail.workflowVersion }), signal)
      for (const parameter of modelParameters) if (!isMissing(values[parameter.id]) && !options.options?.[parameter.id]?.includes(values[parameter.id])) throw failure('MODEL_UNAVAILABLE', `${parameter.label || parameter.id}所选工作流资源在当前环境不可用`)
    }
    return Object.fromEntries(detail.parameters.flatMap(parameter => {
      if (parameter.frontendOnly) return []
      if (!workflowParameterActive(parameter, values)) return parameter.type === 'image' ? [[parameter.id, '']] : []
      let value = values[parameter.id]
      if (parameter.type === 'seed' && (value === -1 || value === undefined && !parameter.required)) {
        const minimum = Math.max(0, parameter.validation?.minimum || 0)
        const maximum = Math.min(Number.MAX_SAFE_INTEGER - 1, parameter.validation?.maximum ?? 2 ** 32 - 1)
        value = minimum + randomInt(Math.min(maximum - minimum + 1, 2 ** 32))
      }
      return value === undefined ? [] : [[parameter.id, value]]
    }))
  }

  async _cancel(service, promptId, initialEnvironment) {
    if (!promptId || environmentIdentity(service) !== initialEnvironment) return
    try {
      const queue = await abortable(service.queue(), null, 5000)
      if (queue.pending.includes(promptId)) await abortable(service.cancel({ promptId }), null, 5000)
      else if (queue.running.includes(promptId)) await abortable(service.interrupt({ promptId }), null, 5000)
    } catch { /* Already finished/removed prompts are not cancelled again. */ }
  }

  async _export(entry, history, service, projectPath, signal, assertEnvironment) {
    const artifacts = path.join(projectPath, 'artifacts')
    await fs.promises.mkdir(artifacts, { recursive: true })
    const relative = path.relative(await fs.promises.realpath(projectPath), await fs.promises.realpath(artifacts))
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw failure('ARTIFACT_PATH', '项目输出目录不可指向项目外部')
    const files = []
    const outputs = history.official?.[history.promptId]?.outputs || history.outputs || {}
    for (const declared of entry.workflow.outputs || []) {
      const node = outputs[declared.nodeId]
      if (!object(node)) continue
      for (const candidate of [...(node.images || []), ...(node.gifs || []), ...(node.videos || [])]) {
        assertActive(signal); assertEnvironment()
        if (!object(candidate) || typeof candidate.filename !== 'string' || !candidate.filename || candidate.type && candidate.type !== 'output') continue
        const output = await abortable(service.output({ filename: candidate.filename, subfolder: candidate.subfolder || '', type: 'output' }), signal)
        assertActive(signal); assertEnvironment()
        const mime = String(output.mimeType || '').toLowerCase()
        const extension = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv' })[mime] || ({ '.png': '.png', '.jpg': '.jpg', '.webp': '.webp', '.gif': '.gif', '.mp4': '.mp4', '.webm': '.webm', '.mov': '.mov', '.mkv': '.mkv' })[path.extname(candidate.filename).toLowerCase()]
        if (!extension) continue
        const video = ['.mp4', '.webm', '.mov', '.mkv'].includes(extension)
        if (video !== (entry.workflow.agent.outputType === 'video')) continue
        const bytes = Buffer.from(output.bytes || [])
        if (!bytes.length || bytes.length > 200 * 1024 * 1024) throw failure('EMPTY_OUTPUT', '工作流输出为空或超过大小限制')
        const destination = path.join(artifacts, `${randomUUID()}${extension}`)
        await fs.promises.writeFile(destination, bytes, { flag: 'wx' })
        files.push({ path: destination, url: pathToFileURL(destination).href, filename: path.basename(destination), mime_type: mime.startsWith(video ? 'video/' : 'image/') ? mime : video ? 'video/mp4' : 'image/png', kind: video ? 'video' : 'image', label: declared.label })
      }
    }
    if (!files.length) throw failure('EMPTY_OUTPUT', '工作流已完成，但声明的输出节点没有返回对应媒体文件')
    return files
  }

  async run(args = {}, { projectPath, signal, onProgress, ...context } = {}) {
    let service, promptId, initialEnvironment
    try {
      assertActive(signal)
      if (!projectPath || !path.isAbsolute(projectPath)) throw failure('PROJECT_REQUIRED', '请先打开当前会话项目')
      if (!args.workflow_id || !args.workflow_version) throw failure('INVALID_RELEASE', '执行需要指定工作流 ID 和版本，请先获取参数契约')
      const entry = await this.get(args.model_id, { workflowId: args.workflow_id, workflowVersion: args.workflow_version })
      if (!entry.available) throw failure('WORKFLOW_UNAVAILABLE', entry.disabledReason)
      service = this.getWorkflowService(); initialEnvironment = environmentIdentity(service)
      const assertEnvironment = () => { if (environmentIdentity(service) !== initialEnvironment) throw failure('ENVIRONMENT_CHANGED', 'ComfyUI 环境已切换，请重新选择并执行工作流') }
      const parameters = await this._prepare(entry, args.parameters || {}, service, signal, { projectPath, onProgress, ...context })
      assertActive(signal); assertEnvironment()
      const current = await this.get(args.model_id, { workflowId: args.workflow_id, workflowVersion: args.workflow_version })
      if (!current.available || JSON.stringify(current.workflow.agent) !== JSON.stringify(entry.workflow.agent) || current.workflow.resourceFingerprint !== entry.workflow.resourceFingerprint) throw failure('STALE_WORKFLOW', '工作流配置在准备期间已变化，请重新选择')
      assertActive(signal); assertEnvironment()
      // A HTTP response can arrive after cancellation. Retain the submission
      // promise and cancel that exact prompt when its ID eventually arrives.
      let abandonedSubmission = false
      const submission = service.run({ workflowId: args.workflow_id, workflowVersion: args.workflow_version, parameters })
      void submission.then(result => { if (abandonedSubmission && result?.promptId) return this._cancel(service, result.promptId, initialEnvironment) }).catch(() => {})
      let submitted
      try { submitted = await abortable(submission, signal, 60000) }
      catch (error) { abandonedSubmission = true; throw error }
      promptId = submitted.promptId
      if (!promptId) throw failure('SUBMISSION_FAILED', 'ComfyUI 未返回任务 ID')
      onProgress?.({ status: 'queued', promptId })
      const deadline = Date.now() + this.timeoutMs
      let history
      while (Date.now() < deadline) {
        assertActive(signal); assertEnvironment()
        history = await abortable(service.history(promptId), signal, Math.min(30000, Math.max(1, deadline - Date.now())))
        history.promptId = promptId
        assertActive(signal); assertEnvironment()
        onProgress?.({ status: history.status, promptId })
        if (history.status === 'completed') break
        if (['execution-failed', 'failed', 'error', 'interrupted', 'cancelled'].includes(history.status)) throw failure(history.status === 'interrupted' || history.status === 'cancelled' ? 'CANCELLED' : 'EXECUTION_FAILED', 'ComfyUI 工作流未完成', { executionStatus: history.status })
        await abortable(new Promise(resolve => setTimeout(resolve, this.pollIntervalMs)), signal, Math.max(this.pollIntervalMs + 100, 1000))
      }
      if (history?.status !== 'completed') throw failure('TIMEOUT', '工作流执行超时')
      const files = await this._export(entry, history, service, projectPath, signal, assertEnvironment)
      return textResult({ status: 'completed', route: 'configured_workflow', model_id: args.model_id, workflow_id: args.workflow_id, workflow_version: args.workflow_version, prompt_id: promptId, files, markdown: files.map(file => file.kind === 'image' ? `![${file.label || '图片'}](${file.path.replace(/\\/g, '/')})` : `[视频：${file.label || file.filename}](${file.path.replace(/\\/g, '/')})`).join('\n') })
    } catch (error) {
      if (service && ['CANCELLED', 'TIMEOUT'].includes(error.code)) await this._cancel(service, promptId, initialEnvironment)
      onProgress?.({ status: error.code === 'CANCELLED' ? 'cancelled' : 'failed', promptId, error: error.message })
      return textResult({ status: error.code === 'CANCELLED' ? 'cancelled' : 'error', code: error.code || 'WORKFLOW_ERROR', message: error.message, ...(error.missingParameters ? { missingParameters: error.missingParameters } : {}), ...(promptId ? { prompt_id: promptId } : {}) }, false)
    }
  }
}

module.exports = { ConfiguredWorkflowRegistry }
