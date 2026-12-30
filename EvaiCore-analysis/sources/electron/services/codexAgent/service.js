const crypto = require('crypto')
const { dynamicImageSize } = require('../../../common/imageDynamicSize')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { dialog: electronDialog, shell: electronShell } = require('electron')

const { CodexAppServerClient } = require('./appServerClient')
const { CANVAS_RESULT_INSTRUCTIONS } = require('./canvasInstructions')
const { prepareCanvasAssets } = require('./canvasAssets')
const { runBundledMediaTool } = require('./bundledMediaTool')
const CONFIGURED_WORKFLOW_PROTOCOL = 'configured_comfyui_workflow'
const isConfiguredWorkflow = model => model?.protocol === CONFIGURED_WORKFLOW_PROTOCOL
const CONFIGURED_WORKFLOW_TOOLS = ['evai_list_configured_workflows', 'evai_get_configured_workflow', 'evai_run_configured_workflow']
const { WORKFLOW_AGENT_CAPABILITIES } = require('../../../common/workflowAgentConfiguration')
const { imageGenerationCatalog } = require('./imageGenerationCatalog')
const { CodexTurnWatchdog } = require('./turnWatchdog')
const { syncThreadTools } = require('./threadTools')
const { sessionLines } = require('./sessionLines')
function configuredWorkflowToolSpecs() {
  const identity = { model_id: { type: 'string', description: 'Stable model ID returned by the configured directory or model selection.' }, workflow_id: { type: 'string', description: 'Exact selected workflow ID, paired with workflow_version.' }, workflow_version: { type: 'string', description: 'Exact published release, paired with workflow_id.' } }
  return [
    { name: 'evai_list_configured_workflows', description: 'Discover compact summaries of all installed published ComfyUI workflows, plus publisher-enabled EvaiX entries. Installation does not require an EvaiX switch. Filter by output, capability, name/description keyword and live availability. Returns workflows, installed/discovered/image/video counts, and matched/available counts; not full contracts. For cutout use capability="cutout". Prefer available Flux2 over Qwen-image2.1; choose Qwen only when the user explicitly requests it. Call evai_get_configured_workflow for selected exact IDs before execution. Never invent parameter IDs.', inputSchema: { type: 'object', properties: {
      output_type: { type: 'string', enum: ['image', 'video'] },
      capability: { type: 'string', enum: WORKFLOW_AGENT_CAPABILITIES, description: 'Match a task capability reported by the directory, e.g. cutout, upscale or image-edit.' },
      query: { type: 'string', maxLength: 200, description: 'Case-insensitive substring of workflow/group/variant name or description. Combine with capability only when both must match.' },
      available_only: { type: 'boolean', default: false, description: 'Return runnable matches only. Omit/false to also explain unavailable matches; summary retains matched and available counts.' },
    }, additionalProperties: false } },
    { name: 'evai_get_configured_workflow', description: 'Get the selected published workflow parameter contract, defaults, semantic roles and environment compatibility. Omit release fields to resolve the current preferred variant; pass both fields to inspect a specific variant.', inputSchema: { type: 'object', properties: identity, required: ['model_id'], additionalProperties: false } },
    { name: 'evai_run_configured_workflow', description: 'Execute the exact selected published workflow and await saved media artifacts. Map user material to published parameter IDs by semantic roles, preserve order, ask for missing required values, obey validation/defaults. No arbitrary graphs accepted. Do not resubmit a queued job.', inputSchema: { type: 'object', properties: { ...identity, parameters: { type: 'object', description: 'Published parameter ID to value. Omit values with declared defaults; frontend-only preprocessing inputs are accepted.', additionalProperties: true } }, required: ['model_id', 'workflow_id', 'workflow_version', 'parameters'], additionalProperties: false } },
  ].map(spec => ({ type: 'function', ...spec }))
}
const { copyImagesForThread, removeThreadAttachments } = require('./attachments')
const { CONTEXT_FILE_TOOL, contextFileToolSpec, readContextFile, localReference, userTextReference, externalizeToolResult } = require('./contextFiles')
const {
  readCapabilities,
  removeMcpServer,
  upsertBundledMcpOverride,
  upsertMcpServer,
  upsertSkillConfig,
  writeCapabilities,
} = require('./capabilitiesStore')
const { listBundledMcpPresets, mergeBundledMcpServers } = require('./bundledMcp')
const { CODEX_MODEL_PROVIDER, CODEX_RETRY_LIMIT, writeCodexConfig } = require('./configWriter')
const { resolveContextPolicy } = require('./contextPolicy')
const { createRuntimeProviderRegistry } = require('./runtimeProviderRegistry')
const { CodexLifecycleDiagnostics, CodexOperationDiagnostics, exportDiagnostics } = require('./diagnostics')
const { CodexTransportDiagnostics } = require('./transportDiagnostics')
const {
  autoImageModelParameterOptions,
  autoImageModelParameters,
  imageModelById,
  imageModelParameterOptions,
  imageModelParameters,
  readImageModelCatalog,
  validateAutoImageModelParameters,
  validateImageModelParameters,
} = require('./imageModelCatalog')
const {
  cancelPendingImageModelRequests,
  readImageModelPreferences,
  resolveImageModelRequest,
  setImageModelPreference,
  updateImageModelRequest,
  upsertImageModelRequest,
} = require('./imageModelPreferences')
const {
  readVideoModelCatalog,
  validateVideoModelParameters,
  videoModelById,
  videoModelCompatibility,
  videoModelParameters,
} = require('./videoModelCatalog')
const {
  cancelPendingVideoModelRequests,
  readVideoModelPreferences,
  resolveVideoModelRequest,
  setVideoModelPreference,
  updateVideoModelRequest,
  upsertVideoModelRequest,
} = require('./videoModelPreferences')
const { CodexAgentIndexStore } = require('./indexStore')
const { getBundledMcpRoots, getBundledSkillsRoot, getHomeDir, getUserSkillsRoot, getThreadAttachmentsDir } = require('./paths')
const { normalizeCodexProvider, readCodexProviderConfig } = require('./providerConfig')
const {
  clearQueuedFollowUps,
  enqueueQueuedFollowUp,
  getQueuedFollowUps,
  pauseQueuedFollowUps,
  pauseUnpausedQueuedFollowUps,
  removeQueuedFollowUp,
  reorderQueuedFollowUps,
  resumeQueuedFollowUps,
  setFollowUpQueueMode,
  updateQueuedFollowUp,
} = require('./queuedFollowUps')
const {
  DEFAULT_CODEX_AGENT_REASONING_EFFORT,
  normalizeCodexReasoningEffort,
} = require('./reasoning')
const { resolveCodexAgentRuntime } = require('./runtimeResolver')
const { computerUseToolSpec, executeComputerUseTool } = require('../computerUse/dynamicToolBridge')
const { canvasProjectForWorkspace, bindCanvasRequest } = require('./canvasWorkspace')
const {
  CODEX_PROCESS_RECOVERY_DELAYS_MS,
  enrichCodexErrorNotification,
} = require('./resilience')
const { isLocalTimelineJournalEvent } = require('./timelinePersistence')

const CODEX_AGENT_THREAD_SOURCE = 'evai-codex-agent'
const RUNTIME_CAPABILITIES_CACHE_TTL_MS = 60 * 1000
const EVAI_IMAGEGEN_SKILL_NAME = 'evai-imagegen'
const EVAI_VIDEOGEN_SKILL_NAME = 'evai-videogen'
const EVAI_IMAGEGEN_MCP_NAME = 'evai-imagegen'
const EVAI_IMAGE_MODEL_REQUEST_TOOL_NAME = 'evai_request_image_model'
const EVAI_VIDEO_MODEL_REQUEST_TOOL_NAME = 'evai_request_video_model'
const EVAI_MEDIA_SKILL_TO_TOOL = Object.freeze({
  [EVAI_IMAGEGEN_SKILL_NAME]: 'evai_generate_image',
  [EVAI_VIDEOGEN_SKILL_NAME]: 'evai_generate_video',
})
const BUNDLED_SKILL_DISPLAY_NAMES = Object.freeze({
  [EVAI_IMAGEGEN_SKILL_NAME]: 'Evai 图像生成',
  [EVAI_VIDEOGEN_SKILL_NAME]: 'Evai 视频生成',
  'comfyui-workflows': 'ComfyUI 本地工作流',
  'create-ppt': 'PPT 快速生成',
  'jianying-video-producer': '剪映专业视频制作',
  'professional-cad-workflow': '专业CAD工作流',
  'professional-su-modeling': '专业SU工作流',
  'ps-workflow': 'PS工作流',
})
const HIDDEN_RUNTIME_SKILL_NAMES = new Set(['imagegen'])
const DEFAULT_DISABLED_SKILL_NAMES = ['imagegen']
const COMPLETED_TURN_EVIDENCE_TTL_MS = 30 * 60 * 1000
const INCOMPLETE_TURN_CONTINUATION_LIMIT = 2
const INCOMPLETE_TURN_CONTINUATION_CLIENT_ID_PREFIX = 'evai-internal-incomplete-continuation:'
const MANUAL_TURN_CONTINUATION_CLIENT_ID_PREFIX = 'evai-internal-manual-continuation:'
const MANUAL_TURN_FALLBACK_CLIENT_ID_PREFIX = 'evai-manual-retry-fallback:'
const EVAI_TURN_CLIENT_ID_PREFIX = 'evai-turn:'
const INCOMPLETE_TURN_CONTINUATION_PROMPT = [
  'The previous turn ended before producing a final answer.',
  'Continue from the current thread state. Inspect prior messages and tool results first.',
  'Do not repeat side effects that were already completed.',
  'Use the available tools when needed, and only finish after the user request is genuinely handled.',
].join(' ')
const TOOL_ITEM_TYPES = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch'])
const SUB_AGENT_TERMINAL_STATUSES = new Set(['completed', 'failed', 'interrupted'])
const PERSISTED_TIMELINE_TEXT_LIMIT = 6000
const EVAI_IMAGE_MODEL_REQUEST_TOOL_DESCRIPTION = [
  'Resolve the image generation route before every image generation or edit.',
  'This local tool returns an Evai official model route or a publisher-configured ComfyUI workflow route, and pauses for an inline picker when needed.',
  'The image selector only includes official models and the published Flux2-klein and Qwen-image2.1 local model groups. Other local workflows use evai_list_configured_workflows, evai_get_configured_workflow and evai_run_configured_workflow directly; do not send their IDs to this selector.',
  'Follow the returned route exactly: official uses evai_generate_image; configured_workflow uses evai_get_configured_workflow and evai_run_configured_workflow with published parameter IDs.',
].join(' ')
const MANUAL_TURN_CONTINUATION_PROMPT = [
  'The previous turn failed before the user request was fully completed.',
  'Continue from the current thread state. Inspect prior messages, tool results, and the current workspace first.',
  'Preserve completed work and do not repeat side effects that already succeeded.',
  'Use the available tools when needed, and only finish after the original user request is genuinely handled.',
].join(' ')
const EVAI_VIDEO_MODEL_REQUEST_TOOL_DESCRIPTION = [
  'Resolve the Evai video model before every evai_generate_video call.',
  'This local tool immediately returns an explicitly requested or compatible saved model, or pauses to show the user a video model picker.',
  'Configured local workflows return route="configured_workflow" and must use evai_run_configured_workflow instead of evai_generate_video.',
  'Call it before generation and follow the returned model exactly; never silently change incompatible requirements.',
].join(' ')
const CANVAS_TOOL_NAME = 'canvas'
const CANVAS_TOOL_DESCRIPTION = [
  'Operate the bound canvas directly, without Computer Use. read view="overview" gives paged summaries; view="nodes" gives relevant details; view="executions" with run_ids gives states/errors and missingRunIds. full is an explicit complete export.',
  'Follow next_offset and independent connection_offset to continue pages. Previews are incomplete. Reuse readRevision only for the same read scope. Writes may use expected_revision; conflicts require a fresh targeted read.',
  'import_assets takes real local files and actual source_node_ids, validates and snapshots media, reuses existing results, places nodes and links sources automatically. Returns committed delta and importedNodeIds. Retry import after a save failure; do not regenerate.',
  'apply batches low-level operations and returns actual committed delta. run_generation requires nodeId; omit mode to use its executor. Queued is not completed: query returned runIds with executions. Never create workflow nodes to bypass a failed configured workflow; use its get/run tools. Custom descriptions include 展示 HTML and 搜索网页.',
].join(' ')

function canvasToolSpec() {
  return {
    type: 'function',
    name: CANVAS_TOOL_NAME,
    description: CANVAS_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Optional canvas project id. Defaults to the currently open project.' },
        action: { type: 'string', enum: ['read', 'apply', 'import_assets'], description: 'Read, batch edit, or automatically import saved results.' },
        assets: { type: 'array', minItems: 1, items: { type: 'object', properties: {
          path: { type: 'string', description: 'Absolute local media path or file URL; verified and copied by the application.' },
          kind: { type: 'string', enum: ['image', 'video', 'audio'], description: 'Optional declared media kind, useful for audio-only WebM/MP4. Actual browser decoding is checked before import.' },
          title: { type: 'string' }, source_node_ids: { type: 'array', items: { type: 'string' }, description: 'Actual input nodes to link to this result. Omit for text-only generation.' },
          result_id: { type: 'string', description: 'Stable generation task ID plus output index; keep unchanged on retry.' },
        }, required: ['path'], additionalProperties: false } },
        detail: { type: 'string', enum: ['full', 'content', 'layout', 'generation'], description: 'nodes read only; default full. Choose just the fields needed.' },
        include_connections: { type: 'boolean', default: true, description: 'overview/nodes reads; false omits connections.' },
        if_revision: { type: 'string', description: 'Previous readRevision for the same scope; returns notModified if unchanged.' },
        expected_revision: { type: 'string', description: 'Optional last scene revision on apply/import_assets. A stale revision rejects the write before mutation.' },
        view: { type: 'string', enum: ['overview', 'nodes', 'executions', 'full'], default: 'overview', description: 'Read only; omit this and all read filters/page options on apply. Overview gives paged summaries; nodes gives complete matching node details; executions gives only matching run states/errors; full explicitly exports all safe canvas details and accepts no filters/page options.' },
        node_ids: { type: 'array', items: { type: 'string' }, description: 'Exact node IDs to include in overview/nodes reads. Use returned IDs to retrieve details or verify affected nodes.' },
        selected_only: { type: 'boolean', default: false, description: 'Restrict overview/nodes reads to the current selection.' },
        query: { type: 'string', description: 'Filter overview/nodes by node ID or title.' },
        run_ids: { type: 'array', items: { type: 'string' }, description: 'Execution run IDs returned by run_generation; use with view="executions" to inspect only these tasks.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Node/execution page offset. Continue using the returned next_offset.' },
        connection_offset: { type: 'integer', minimum: 0, default: 0, description: 'Independent offset into related connections for overview/nodes. Keep node filters/page fixed while following the connection page next_offset.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50, description: 'Items per returned page, default 50, at most 100. Continue with offsets to read further items; this is not a total canvas limit.' },
        operations: {
          type: 'array',
          description: 'Canvas edits commit only after all run_generation targets validate and return a committed delta. Generation is queued asynchronously, not completed atomically. Poll action="read", view="executions" with returned run_ids.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['create_node', 'add_node', 'update_node', 'delete_node', 'connect_nodes', 'delete_connections', 'select_nodes', 'set_viewport', 'run_generation'] },
              id: { type: 'string' },
              nodeId: { type: 'string', description: 'Required for run_generation: exact id of the target node. The id field is not a generation target.' },
              ids: { type: 'array', items: { type: 'string' } },
              nodeType: { type: 'string' },
              description: { type: 'string', description: 'Natural-language node description, for example "展示 HTML" or "搜索网页".' },
              title: { type: 'string' },
              position: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false },
              x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' },
              metadata: { type: 'object', additionalProperties: true },
              patch: { type: 'object', additionalProperties: true },
              fromNodeId: { type: 'string' }, toNodeId: { type: 'string' }, sourcePort: { type: 'string' }, targetPort: { type: 'string' }, dataType: { type: 'string' },
              viewport: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, k: { type: 'number' } }, required: ['x', 'y', 'k'], additionalProperties: false },
              mode: { type: 'string', enum: ['text', 'image', 'video'], description: 'Optional built-in generation mode. Omit for ComfyUI workflows; unsupported types never fall back to image generation.' },
              prompt: { type: 'string', description: 'Optional prompt override. Omit to let the node executor use the node prompt and connected inputs.' },
            },
            required: ['type'],
            additionalProperties: true,
          },
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  }
}
const EVAI_CODEX_AGENT_DEVELOPER_INSTRUCTIONS = [
  '始终使用中文回复用户，包括过程说明、提问和最终答复。',
  '默认简洁：简单任务直接执行；耗时任务只说明一次，在错误、需要选择或完成时更新。最终通常1～3句并链接交付物；用户需要分析、方案或细节时充分展开。',
  'You are running inside Evai Codex Agent, an Electron desktop integration of Codex app-server.',
  "Evai uses an isolated CODEX_HOME and does not rely on the user's global ~/.codex as the primary runtime configuration.",
  'Evai bundled skills and Evai user skills are registered through app-server extra skill roots.',
  "Bundled skills live in the app resources directory; user skills live under Evai's isolated runtime/codex-agent/skills/user directory.",
  "Evai bundled MCP servers are registered from app resources and can be enabled, disabled, or tool-filtered from Evai's capability management UI.",
  'For image generation or image editing, use the Evai bundled evai-imagegen skill and call evai_request_image_model first. When it returns route="official", use evai_generate_image. When it returns route="configured_workflow", use the bundled comfyui-workflows skill and evai_run_configured_workflow with the returned exact workflow ID/version and parameter contract. Do not use the system imagegen skill.',
  'When a task has a material ambiguity or requires a user choice before taking an irreversible or high-impact action, ask the user with request_user_input and wait for the answer instead of guessing. When the requirements are clear, continue executing normally without asking a redundant question.',
  'When the user asks to choose or change the image model without generating yet, call evai_request_image_model with reason="change" so the inline selector is shown.',
  'For video generation and video reference workflows, use the Evai bundled evai-videogen skill; call evai_request_video_model before generation and follow its result exactly. A route="configured_workflow" result must go through evai_run_configured_workflow, never evai_generate_video.',
  'Official image/video generation is asynchronous. A pending/submitting/running receipt is not completed media. Continue evai_recover_media_task with the original task_id and output_path until the task API returns a terminal status; never impose a total generation wait limit. After a transport interruption recover the same ID without choosing a model again or creating a new generation. Stop on terminal failure/cancellation or user interruption and retain the task IDs for later recovery.',
  'When the user asks to choose or change the video model without generating yet, call evai_request_video_model with reason="change" so the inline selector is shown.',
  'When the user explicitly asks to use local ComfyUI, discover all installed published workflows with evai_list_configured_workflows; installation is independent of the EvaiX switch. Publisher-enabled entries may also be listed with availability diagnostics before installation. Use capability filters such as cutout/upscale/image-edit and output_type to get compact summaries; inspect summary counts to distinguish filtered matches from the full directory. Prefer available Flux2 over Qwen-image2.1 for matching image tasks; use Qwen only when the user explicitly requests or selects it. If Flux2 cannot satisfy the task, explain the constraint instead of silently switching to Qwen. Inspect the selected exact release with evai_get_configured_workflow before executing with evai_run_configured_workflow. Use only returned parameter IDs and roles, ask for missing required material, preserve input order, and obey declared defaults and constraints.',
  'When the user asks to inspect or modify the Evai infinite canvas, use the canvas dynamic tool with action="read" or action="apply". Batch related operations in one call, use create_node descriptions for custom nodes, and avoid coordinate-based Computer Use for canvas edits.',
  'Evai displays billing only in cloud quota, never currency. Convert any upstream balance or precharge amount using 1 monetary unit = 500,000 cloud quota. When balance is insufficient, show the required and current amounts as "需要算力" and "当前算力" in quota units; never expose $, CNY, yuan, or another currency amount in the user-facing answer.',
  'On Windows, Evai prepends its bundled Python and Git directories to this Agent\'s private process PATH, so python, python.exe, git, and git.exe resolve to Evai-managed executables. Use those command names directly; never install Python or Git system-wide or modify the user\'s global PATH.',
  'Do not install Python packages automatically. Never run pip install, python -m pip install, or an equivalent package installation command unless the user explicitly asks to install that package. If a required Python module is missing, explain the missing dependency and stop that path.',
  'When the user asks for multiple independent sub-agent tasks to run simultaneously, emit all corresponding spawn_agent tool calls in the same assistant response before waiting for any child result.',
  'Do not wait for one independent child agent to finish before spawning the next one. After all requested children are started, wait for or collect their results as needed.',
  "When the user asks about configuring Evai capabilities, prefer Evai's in-app capability management UI over editing global Codex Desktop files.",
  'When referencing a real local file, use a clickable Markdown link.',
  'Attachments and long user messages are stored as local files to keep conversation history small. A file URL is a local reference, not a remote image URL. Read user TXT attachments with evai_read_context_file before acting on their contents; previews are incomplete. Inspect user image attachments with evai_read_context_file (or the local image viewer) when visual details matter. Use appropriate local tools for PDFs, Office documents and videos. Never assume that a URL alone gives you the contents.',
  'Large tool results retain a short preview and a link to the complete original. Read relevant pages to recover details, including task state and artifact paths. Reuse the original task IDs and completed results; do not repeat generation or other side effects just because an older observation was replaced by a local link.',
  'Clickable file links must look like [app.py](/absolute/path/app.py:12). On Windows, use an absolute drive path with forward slashes, such as [report.pdf](C:/Users/name/report.pdf).',
  'If a file path contains spaces, wrap the link target in angle brackets, for example [My Report.pdf](<C:/Users/name/My Project/My Report.pdf>).',
  'Do not use file://, vscode://, or https:// for local file links. Do not wrap Markdown file links in backticks.',
  'Whenever you create or modify files for the user, include a link to every deliverable in the final answer, regardless of its file type.',
  'Use the exact absolute path known from the working directory or tool result. Never invent a path. Never report only a bare file name when the exact path is known.',
  'Use the same clickable file-link format for local images and videos; do not replace the deliverable link with inline media syntax.',
].join('\n')

function evaiThreadInstructionOverrides(canvasProjectId, workspaceId) {
  return {
    developerInstructions: EVAI_CODEX_AGENT_DEVELOPER_INSTRUCTIONS + (canvasProjectId
      ? `\nThis conversation belongs to canvas project ${JSON.stringify(canvasProjectId)}. Never edit another canvas project. Read relevant state only when needed. The working directory is this canvas project's artifact directory.`
      : ''),
  }
}

function hashConfig(
  provider,
  trustedProjects = [],
  capabilities = {},
  reasoningEffort = DEFAULT_CODEX_AGENT_REASONING_EFFORT
) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      baseUrl: provider?.baseUrl || '',
      model: provider?.model || '',
      providerType: provider?.providerType || '',
      contextWindowTokens: provider?.contextWindowTokens || 0,
      reasoningEffort: normalizeCodexReasoningEffort(reasoningEffort),
      trustedProjects: [...trustedProjects].sort(),
      capabilities,
    }))
    .digest('hex')
}

function providerKeyMatches(provider, requestedProviderKey = '') {
  const providerKey = String(requestedProviderKey || '').trim()
  if (!providerKey || providerKey === CODEX_MODEL_PROVIDER) return true
  const candidateKey = String(provider?.providerKey || '').trim()
  if (candidateKey === providerKey) return true
  // 官方渠道的显示键是 evai，Codex 配置文件内部固定使用 evai_custom。
  if (providerKey === 'evai' && candidateKey === CODEX_MODEL_PROVIDER) return true
  if (providerKey === CODEX_MODEL_PROVIDER && candidateKey === 'evai') return true
  return false
}

function isOfficialEvaiProvider(provider) {
  const providerKey = String(provider?.providerKey || '').trim().toLowerCase()
  const displayName = String(provider?.displayName || '').trim().toLowerCase()
  return providerKey === 'evai' || providerKey === CODEX_MODEL_PROVIDER ||
    displayName === 'evai' || displayName.includes('evai官方')
}

function configuredProviders(settings = {}) {
  const providers = Array.isArray(settings.providers) ? settings.providers : []
  return providers.length > 0 ? providers : [settings.provider].filter(Boolean)
}

function selectProviderModel(
  settingsOrProvider,
  requestedModel = '',
  requestedProviderKey = '',
  { fallbackToAvailable = false } = {}
) {
  const providers =
    settingsOrProvider?.provider || Array.isArray(settingsOrProvider?.providers)
      ? configuredProviders(settingsOrProvider)
      : [settingsOrProvider].filter(Boolean)
  const model = String(requestedModel || '').trim()
  const matchingProviders = providers.filter((provider) =>
    providerKeyMatches(provider, requestedProviderKey)
  ).sort((left, right) => {
    const requestedKey = String(requestedProviderKey || '').trim()
    if (!requestedKey || requestedKey === CODEX_MODEL_PROVIDER) return 0
    const leftExact = String(left?.providerKey || '').trim() === requestedKey
    const rightExact = String(right?.providerKey || '').trim() === requestedKey
    return Number(rightExact) - Number(leftExact)
  })

  for (const provider of matchingProviders) {
    const metadata = provider.modelMetadata?.[model]
    if (model && metadata?.enabled === false) {
      throw new Error(metadata.disabledReason || `所选模型当前不可用：${model}`)
    }
    if (!model || model === provider.model) return provider
    const selectedProvider = {
      ...provider,
      model,
      contextWindowTokens: metadata?.contextWindowTokens ?? provider.providerContextWindowTokens ?? provider.contextWindowTokens,
    }
    if (Array.isArray(provider.models) && provider.models.includes(model)) {
      return selectedProvider
    }
    // 远程官方模型列表可能刚更新，而主进程仍保留旧快照。官方渠道的
    // 模型最终由远程配置和上游服务校验，不能因为旧快照先把合法选择拦掉。
    if (isOfficialEvaiProvider(provider)) {
      return selectedProvider
    }
  }

  if (fallbackToAvailable) {
    const provider = matchingProviders[0] || providers[0]
    if (provider) return provider
  }

  if (String(requestedProviderKey || '').trim() && matchingProviders.length === 0) {
    throw new Error('所选 Codex 渠道未配置。')
  }
  throw new Error('所选 Codex 模型未配置。')
}

function storedProviderKey(modelProvider = '') {
  const providerKey = String(modelProvider || '').trim()
  return providerKey && providerKey !== CODEX_MODEL_PROVIDER ? providerKey : ''
}

function truncateTitle(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim()
  if (!normalized) return '新建 Codex 线程'
  return normalized.length > 38 ? `${normalized.slice(0, 38)}...` : normalized
}

function sanitizeTextElements(text, textElements = []) {
  const textByteLength = Buffer.byteLength(text, 'utf8')
  return (textElements || [])
    .map((element) => ({
      byteRange: {
        start: Number(element?.byteRange?.start),
        end: Number(element?.byteRange?.end),
      },
      placeholder: element?.placeholder == null ? null : String(element.placeholder),
    }))
    .filter((element) => (
      Number.isInteger(element.byteRange.start) &&
      Number.isInteger(element.byteRange.end) &&
      element.byteRange.start >= 0 &&
      element.byteRange.end > element.byteRange.start &&
      element.byteRange.end <= textByteLength
    ))
}

function attachmentContextText(mentions = []) {
  const lines = []
  for (const mention of mentions || []) {
    const mentionPath = String(mention?.path || '').trim()
    if (!mentionPath) continue
    const name = String(mention?.name || path.basename(mentionPath) || mentionPath).trim()
    const kind = mention?.type === 'folder' ? '文件夹' : '文件'
    lines.push(`- ${kind} "${name}": ${localReference(mentionPath)}`)
  }
  if (lines.length === 0) return ''
  return [
    '用户本次添加了以下本地文件/文件夹附件。需要读取内容或执行操作时，请直接使用这些完整路径：',
    ...lines,
  ].join('\n')
}

function toUserInput({ prompt, textElements, imagePaths, mentions, skills, contextDirectory }) {
  const input = []
  const text = String(prompt || '')
  if (text.trim()) {
    const reference = contextDirectory ? userTextReference(text, contextDirectory) : null
    input.push({
      type: 'text',
      text: reference || text,
      text_elements: reference ? [] : sanitizeTextElements(text, textElements),
    })
  }
  const attachmentContext = attachmentContextText(mentions)
  if (attachmentContext) {
    input.push({
      type: 'text',
      text: attachmentContext,
      text_elements: [],
    })
  }
  for (const mention of mentions || []) {
    const mentionPath = String(mention?.path || '').trim()
    if (!mentionPath) continue
    input.push({
      type: 'mention',
      name: String(mention?.name || path.basename(mentionPath)),
      path: mentionPath,
    })
  }
  for (const skill of skills || []) {
    const skillPath = String(skill?.path || '').trim()
    if (!skillPath) continue
    input.push({
      type: 'skill',
      name: String(skill?.name || path.basename(skillPath)),
      path: skillPath,
    })
  }
  for (const imagePath of imagePaths || []) {
    input.push({ type: 'text', text: `User image attachment:\n${localReference(imagePath)}\nUse ${CONTEXT_FILE_TOOL} with the local path to inspect this image before relying on visual details.`, text_elements: [] })
  }
  return input
}

function toCatalogSkill(skill, bundledSkillsRoot = '') {
  const interfaceInfo = skill?.interface || {}
  const skillName = String(skill?.name || '').trim()
  const skillPath = String(skill?.path || '')
  const displayName = String(
    interfaceInfo.displayName ||
    BUNDLED_SKILL_DISPLAY_NAMES[skillName] ||
    skillName ||
    ''
  )
  return {
    name: skillName,
    displayName,
    description: String(skill?.description || skill?.shortDescription || interfaceInfo.shortDescription || ''),
    shortDescription: String(interfaceInfo.shortDescription || skill?.shortDescription || ''),
    path: skillPath,
    scope: String(skill?.scope || ''),
    bundled: Boolean(bundledSkillsRoot && isPathWithin(skillPath, bundledSkillsRoot)),
    interface: {
      displayName,
      shortDescription: String(interfaceInfo.shortDescription || ''),
      iconSmall: String(interfaceInfo.iconSmall || ''),
      iconLarge: String(interfaceInfo.iconLarge || ''),
      brandColor: String(interfaceInfo.brandColor || ''),
      defaultPrompt: String(interfaceInfo.defaultPrompt || ''),
    },
    enabled: skill?.enabled !== false,
  }
}

function toCatalogMcpServer(server) {
  const tools = server?.tools && typeof server.tools === 'object' ? Object.keys(server.tools) : []
  return {
    name: String(server?.name || ''),
    authStatus: server?.authStatus || null,
    toolCount: tools.length,
    tools,
  }
}

function withMcpStartupStatus(status, startup, fallbackName = '') {
  if (!status && !startup) return null
  return {
    name: status?.name || fallbackName,
    authStatus: status?.authStatus || null,
    toolCount: status?.toolCount || 0,
    tools: status?.tools || [],
    startupStatus: startup?.status || null,
    startupError: startup?.error || null,
  }
}

function mcpProbeToken(server) {
  const inlineToken = String(server?.bearerToken || '').trim()
  if (inlineToken) return inlineToken
  const envName = String(server?.bearerTokenEnvVar || '').trim()
  return envName ? String(process.env[envName] || '').trim() : ''
}

function trimMcpProbeError(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9_\-.]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_\-]{8,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

function formatMcpProbeError(status, statusText, body) {
  const message = trimMcpProbeError(body)
  if (/current mcp not support streamableHttp/i.test(message)) {
    return `HTTP ${status}: 当前 MCP 服务未完成 Streamable HTTP 升级，请在百炼控制台点击“更新服务”或重新开通。`
  }
  if (/INVALID_USER_KEY/i.test(message)) {
    return `HTTP ${status}: 高德 Key 无效，请检查百炼中 Amap Maps 服务绑定的高德 Key 或重新开通服务。`
  }
  return message
    ? `HTTP ${status}: ${message}`
    : `HTTP ${status} ${statusText || ''}`.trim()
}

function parseMcpJsonPayload(text) {
  const value = String(text || '').trim()
  if (!value) return null
  if (value.startsWith('event:') || value.startsWith('data:')) {
    const dataLine = value.split(/\r?\n/).find((line) => line.startsWith('data:'))
    return dataLine ? JSON.parse(dataLine.slice(5).trim()) : null
  }
  return JSON.parse(value)
}

function mcpOkBodyError(text) {
  try {
    const payload = parseMcpJsonPayload(text)
    if (!payload || payload.jsonrpc === '2.0') return ''
    if (payload.status === '0' || payload.code || payload.error || payload.info) {
      return JSON.stringify(payload)
    }
  } catch {
    return ''
  }
  return ''
}

async function probeStreamableHttpMcp(server, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function' || server?.transport !== 'streamable_http' || !server?.url) {
    return null
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const token = mcpProbeToken(server)
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    }
    if (token) headers.authorization = `Bearer ${token}`

    const response = await fetchImpl(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'Evai Codex Agent', version: '1.0.0' },
        },
      }),
      signal: controller.signal,
    })

    const body = await response.text().catch(() => '')
    if (response.ok) {
      const okBodyError = mcpOkBodyError(body)
      return okBodyError
        ? { status: 'failed', error: formatMcpProbeError(response.status, response.statusText, okBodyError) }
        : null
    }
    const error = formatMcpProbeError(response.status, response.statusText, body)
    return { status: 'failed', error }
  } catch (error) {
    return {
      status: 'failed',
      error: error?.name === 'AbortError'
        ? 'MCP 连接超时'
        : trimMcpProbeError(error?.message || error),
    }
  } finally {
    clearTimeout(timer)
  }
}

function eventThreadId(params = {}) {
  return String(
    params.threadId ||
    params.thread_id ||
    params.thread?.id ||
    params.turn?.threadId ||
    params.turn?.thread_id ||
    params.item?.threadId ||
    params.item?.thread_id ||
    ''
  ).trim()
}

function eventTurnId(params = {}) {
  return String(
    params.turnId ||
    params.turn_id ||
    params.turn?.id ||
    params.turn?.turnId ||
    params.turn?.turn_id ||
    params.item?.turnId ||
    params.item?.turn_id ||
    ''
  ).trim()
}

function subAgentStatus(value, fallback = 'started') {
  const status = String(value || '').trim().toLowerCase()
  if (status === 'failed' || status === 'error' || status === 'errored' || status === 'notfound') return 'failed'
  if (status === 'interrupted' || status === 'cancelled' || status === 'canceled') return 'interrupted'
  if (status === 'completed' || status === 'complete' || status === 'done' || status === 'succeeded' || status === 'shutdown') return 'completed'
  if (status === 'running' || status === 'inprogress' || status === 'in_progress' || status === 'active') return 'running'
  if (status === 'interacted' || status === 'updated') return 'running'
  if (status === 'started' || status === 'pending' || status === 'pendinginit') return 'started'
  return fallback
}

function turnCompletionStatus(params = {}) {
  const status = String(params.turn?.status || params.status || '').trim().toLowerCase()
  if (status === 'failed' || status === 'error' || status === 'errored') return 'failed'
  if (status === 'interrupted' || status === 'cancelled' || status === 'canceled') return 'interrupted'
  return 'completed'
}

function subAgentDisplayName(...values) {
  for (const value of values) {
    const raw = String(value || '').trim()
    if (!raw) continue
    const name = raw.split(/[\\/]/).filter(Boolean).pop() || raw
    if (name.toLowerCase() !== 'root') return name
  }
  return ''
}

function subAgentLifecycleEntries(params = {}, method = '') {
  const item = params.item || {}
  const type = String(item.type || params.type || '').trim().toLowerCase()
  const fallbackStatus = method === 'item/completed' ? 'completed' : 'started'
  if (type === 'collabagenttoolcall') {
    const declaredReceiverThreadIds = Array.isArray(item.receiverThreadIds)
      ? item.receiverThreadIds
      : Array.isArray(item.receiver_thread_ids)
        ? item.receiver_thread_ids
        : Array.isArray(params.receiverThreadIds)
          ? params.receiverThreadIds
          : Array.isArray(params.receiver_thread_ids)
            ? params.receiver_thread_ids
            : []
    const receiverThreadIds = declaredReceiverThreadIds.length > 0
      ? declaredReceiverThreadIds
      : [
        item.agentThreadId || item.agent_thread_id ||
        params.agentThreadId || params.agent_thread_id ||
        item.agentId || item.agent_id || params.agentId || params.agent_id,
      ].filter(Boolean)
    const agentsStates = item.agentsStates || item.agents_states || params.agentsStates || params.agents_states || {}
    return receiverThreadIds
      .map((agentThreadId) => String(agentThreadId || '').trim())
      .filter(Boolean)
      .map((agentThreadId) => ({
        agentThreadId,
        status: subAgentStatus(agentsStates?.[agentThreadId]?.status, fallbackStatus),
        name: subAgentDisplayName(
          item.displayName, params.displayName, item.name, params.name,
          item.agentPath, item.agent_path, params.agentPath, params.agent_path
        ),
      }))
  }
  if (type !== 'subagentactivity') return []
  const agentThreadId = String(
    item.agentThreadId || item.agent_thread_id || params.agentThreadId || params.agent_thread_id || ''
  ).trim()
  if (!agentThreadId) return []
  const kind = String(item.kind || params.kind || '').trim().toLowerCase()
  const kindStatus = kind === 'failed' || kind === 'error'
    ? 'failed'
    : kind === 'interrupted' || kind === 'cancelled' || kind === 'canceled'
      ? 'interrupted'
      : kind === 'completed' || kind === 'complete'
        ? 'completed'
        : kind === 'started' || kind === 'pending'
          ? 'started'
          : kind === 'interacted' || kind === 'updated' || kind === 'running'
            ? 'running'
            : ''
  return [{
    agentThreadId,
    status: kindStatus || subAgentStatus(
      item.status || params.status,
      method === 'item/completed' ? 'completed' : 'running',
    ),
    name: subAgentDisplayName(
      item.displayName, params.displayName, item.name, params.name,
      item.agentPath, item.agent_path, params.agentPath, params.agent_path
    ),
  }]
}

function eventWithThreadTurnContext(event, threadId, turnId) {
  const params = event?.params || {}
  const item = params.item && typeof params.item === 'object'
    ? {
      ...params.item,
      ...(params.item.threadId || !threadId ? {} : { threadId }),
      ...(params.item.turnId || !turnId ? {} : { turnId }),
    }
    : params.item
  return {
    ...event,
    params: {
      ...params,
      ...(params.threadId || !threadId ? {} : { threadId }),
      ...(params.turnId || !turnId ? {} : { turnId }),
      ...(item === params.item ? {} : { item }),
    },
  }
}

function truncatePersistedText(value) {
  const text = String(value || '')
  if (text.length <= PERSISTED_TIMELINE_TEXT_LIMIT) return text
  return `${text.slice(0, PERSISTED_TIMELINE_TEXT_LIMIT)}\n...`
}

function compactPersistedTimelineValue(value, depth = 0) {
  if (value == null) return value
  if (typeof value === 'string') {
    if (value.length > 1024 && /^\s*data:[^,]+,/i.test(value)) return undefined
    return truncatePersistedText(value)
  }
  if (typeof value !== 'object') return value
  if (depth > 8) return undefined
  if (Array.isArray(value)) {
    return value
      .slice(0, 80)
      .map((entry) => compactPersistedTimelineValue(entry, depth + 1))
      .filter((entry) => entry !== undefined)
  }

  const result = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'encrypted_content') continue
    const next = compactPersistedTimelineValue(entry, depth + 1)
    if (next !== undefined) result[key] = next
  }
  return result
}

function persistedTimelineEvent(event, threadId, turnId, createdAt) {
  const method = String(event?.method || '').trim()
  if (!isLocalTimelineJournalEvent(event)) return null
  const params = compactPersistedTimelineValue(event?.params || {}) || {}
  if (threadId && !params.threadId) params.threadId = threadId
  if (turnId && !params.turnId) params.turnId = turnId
  if (createdAt && !params.createdAtMs) params.createdAtMs = createdAt
  return { method, params, createdAt }
}

function sessionTimestampMs(value) {
  const timestamp = Date.parse(String(value || ''))
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0
}

function sessionItemIdentityKeys(value = {}) {
  return [value?.id, value?.call_id, value?.callId, value?.item_id, value?.itemId]
    .map((entry) => String(entry || '').trim())
    .filter(Boolean)
}

function sessionItemTimestampKey(turnId, itemId) {
  return `${String(turnId || '').trim()}\u0000${String(itemId || '').trim()}`
}

function recordSessionItemTimestamp(itemTimestamps, turnId, payload, createdAt) {
  if (!turnId || !createdAt) return
  for (const itemId of sessionItemIdentityKeys(payload)) {
    const key = sessionItemTimestampKey(turnId, itemId)
    const existing = itemTimestamps.get(key)
    if (!existing || createdAt < existing) itemTimestamps.set(key, createdAt)
  }
}

function mergeSessionTurnTiming(turnTimings, turnId, timing = {}) {
  if (!turnId) return
  const existing = turnTimings.get(turnId) || { id: turnId }
  turnTimings.set(turnId, {
    ...existing,
    ...Object.fromEntries(Object.entries(timing).filter(([, value]) => value != null)),
    id: turnId,
  })
}

function sessionTurnId(payload = {}) {
  return String(
    payload?.turn_id ||
    payload?.turnId ||
    payload?.internal_chat_message_metadata_passthrough?.turn_id ||
    ''
  ).trim()
}

function parseJsonObject(value) {
  try {
    const parsed = JSON.parse(String(value || ''))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function outputTextFromResponseMessage(payload = {}) {
  const content = Array.isArray(payload.content) ? payload.content : []
  return content
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return ''
      return entry.type === 'output_text' || entry.type === 'input_text'
        ? String(entry.text || '')
        : ''
    })
    .join('')
    .trim()
}

function exitCodeFromCommandOutput(output) {
  const match = String(output || '').match(/Exit code:\s*(-?\d+)/i)
  if (!match) return null
  const code = Number(match[1])
  return Number.isFinite(code) ? code : null
}

function fileChangeEntriesFromSessionChanges(changes = {}) {
  if (!changes || typeof changes !== 'object') return []
  return Object.entries(changes).map(([filePath, change]) => ({
    ...(change && typeof change === 'object' ? change : {}),
    path: filePath,
  }))
}

function collectCodexSessionFiles(rootDir, threadId) {
  const result = []
  const pending = [path.join(rootDir, 'sessions'), path.join(rootDir, 'archived_sessions')]
  while (pending.length > 0) {
    const currentDir = pending.pop()
    let entries = []
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        pending.push(entryPath)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) {
        result.push(entryPath)
      }
    }
  }
  return result.sort()
}

function collectAllCodexSessionFiles(rootDir) {
  const result = []
  const pending = [path.join(rootDir, 'sessions'), path.join(rootDir, 'archived_sessions')]
  while (pending.length > 0) {
    const currentDir = pending.pop()
    let entries = []
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) pending.push(entryPath)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) result.push(entryPath)
    }
  }
  return result.sort()
}

function subAgentEventsFromChildSession(filePath, parentThreadId, parentTurnByAgentThread = new Map()) {
  let sessionMeta = null
  let childThreadId = ''
  let agentPath = ''
  const events = []
  let lastLifecycleKind = ''
  let lastLifecycleAt = 0
  for (const line of sessionLines(filePath)) {
    if (!line.trim()) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    const payload = record.payload || {}
    if (record.type === 'session_meta') {
      sessionMeta = payload
      childThreadId = String(payload.session_id || payload.id || '').trim()
      const source = payload.source?.subagent?.thread_spawn
      if (String(source?.parent_thread_id || '').trim() !== parentThreadId) return []
      agentPath = String(source?.agent_path || payload.agent_path || '').trim()
      continue
    }
    if (!sessionMeta || !childThreadId || !agentPath || record.type !== 'event_msg') continue
    const type = String(payload.type || '').toLowerCase()
    const createdAt = sessionTimestampMs(record.timestamp)
    if (!createdAt) continue
    const kind = type === 'task_started'
      ? 'started'
      : type === 'task_complete'
        ? 'completed'
        : type === 'turn_aborted'
          ? 'interrupted'
          : ''
    if (!kind) continue
    const parentTurnId = String(parentTurnByAgentThread.get(childThreadId) || '').trim()
    lastLifecycleKind = kind
    lastLifecycleAt = createdAt
    events.push({
      method: 'item/completed',
      params: {
        threadId: parentThreadId,
        turnId: parentTurnId,
        childTurnId: payload.turn_id || payload.turnId || '',
        childSession: true,
        item: {
          type: 'subAgentActivity',
          kind,
          agentThreadId: childThreadId,
          agentPath,
        },
        createdAtMs: createdAt,
      },
      createdAt,
    })
  }
  // A session file with a start but no terminal belongs to an older process
  // after application restart. Keep it visible, but do not block new turns.
  if (lastLifecycleKind === 'started' && lastLifecycleAt) {
    const parentTurnId = String(parentTurnByAgentThread.get(childThreadId) || '').trim()
    events.push({
      method: 'item/completed',
      params: {
        threadId: parentThreadId,
        turnId: parentTurnId,
        childSession: true,
        item: {
          type: 'subAgentActivity',
          kind: 'interrupted',
          agentThreadId: childThreadId,
          agentPath,
        },
        createdAtMs: lastLifecycleAt,
      },
      createdAt: lastLifecycleAt,
    })
  }
  return events
}

function sessionSubAgentTimelineEvent(payload = {}, createdAt = 0) {
  if (String(payload.type || '').toLowerCase() !== 'item_completed') return null
  const source = payload.item && typeof payload.item === 'object' ? payload.item : {}
  const sourceType = String(source.type || '').toLowerCase()
  const type = sourceType === 'subagentactivity'
    ? 'subAgentActivity'
    : sourceType === 'collabagenttoolcall'
      ? 'collabAgentToolCall'
      : ''
  if (!type) return null
  const item = {
    ...source,
    type,
    ...(source.agent_thread_id && !source.agentThreadId ? { agentThreadId: source.agent_thread_id } : {}),
    ...(source.agent_id && !source.agentId ? { agentId: source.agent_id } : {}),
    ...(source.agent_path && !source.agentPath ? { agentPath: source.agent_path } : {}),
    ...(source.receiver_thread_ids && !source.receiverThreadIds ? { receiverThreadIds: source.receiver_thread_ids } : {}),
    ...(source.agents_states && !source.agentsStates ? { agentsStates: source.agents_states } : {}),
  }
  return {
    method: 'item/completed',
    params: {
      threadId: payload.thread_id || payload.threadId || '',
      turnId: payload.turn_id || payload.turnId || '',
      item,
      ...(createdAt ? { createdAtMs: createdAt } : {}),
    },
    createdAt,
  }
}

function metadataFromCodexSessionFile(filePath, threadId) {
  const timelineEvents = []
  const turnTimings = new Map()
  const itemTimestamps = new Map()
  const modelSwitches = new Map()
  let activeSessionTurnId = ''
  let activeSessionModel = ''
  let activeSessionHasModelActivity = false
  let effectiveModel = ''
  let pendingModelSwitch = null
  const observeModel = (rawModel, observedTurnId = '') => {
    const nextModel = String(rawModel || '').trim()
    if (!nextModel) return
    if (observedTurnId) activeSessionModel = nextModel
    if (!effectiveModel) {
      if (!observedTurnId) {
        pendingModelSwitch = { previousModel: '', nextModel, turnId: '' }
        return
      }
      effectiveModel = nextModel
      if (pendingModelSwitch?.nextModel && pendingModelSwitch.nextModel !== nextModel) {
        pendingModelSwitch = {
          previousModel: nextModel,
          nextModel: pendingModelSwitch.nextModel,
          turnId: '',
        }
      } else {
        pendingModelSwitch = null
      }
      return
    }
    if (nextModel === effectiveModel) {
      if (!observedTurnId) {
        pendingModelSwitch = null
      } else if (pendingModelSwitch?.turnId === observedTurnId) {
        pendingModelSwitch = { ...pendingModelSwitch, turnId: '' }
      }
      return
    }

    const transition = {
      previousModel: pendingModelSwitch?.previousModel || effectiveModel,
      nextModel,
      turnId: observedTurnId || pendingModelSwitch?.turnId || '',
    }
    if (observedTurnId && !activeSessionHasModelActivity) {
      const switches = modelSwitches.get(observedTurnId) || []
      const unresolvedIndex = switches.findIndex((modelSwitch) => !modelSwitch)
      if (unresolvedIndex >= 0) {
        switches[unresolvedIndex] = {
          previousModel: transition.previousModel,
          nextModel: transition.nextModel,
        }
        modelSwitches.set(observedTurnId, switches)
        effectiveModel = nextModel
        pendingModelSwitch = null
        return
      }
    }
    pendingModelSwitch = transition
  }
  for (const line of sessionLines(filePath)) {
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const createdAt = sessionTimestampMs(record.timestamp)
    if (!createdAt) continue
    const payload = record.payload || {}
    const turnId = sessionTurnId(payload)
    recordSessionItemTimestamp(itemTimestamps, turnId, payload, createdAt)

    if (record.type === 'turn_context') observeModel(payload.model, turnId)
    if (record.type === 'event_msg' && payload.type === 'thread_settings_applied') {
      observeModel(payload.thread_settings?.model)
    }
    if (record.type === 'compacted') {
      if (activeSessionTurnId) {
        const switches = modelSwitches.get(activeSessionTurnId) || []
        const belongsToActiveTurn = pendingModelSwitch && (
          pendingModelSwitch.turnId === activeSessionTurnId ||
          (!pendingModelSwitch.turnId && !activeSessionModel)
        )
        const modelSwitch = belongsToActiveTurn &&
          !activeSessionHasModelActivity &&
          pendingModelSwitch.previousModel &&
          pendingModelSwitch.nextModel
          ? {
            previousModel: pendingModelSwitch.previousModel,
            nextModel: pendingModelSwitch.nextModel,
          }
          : null
        switches.push(modelSwitch)
        modelSwitches.set(activeSessionTurnId, switches)
        if (modelSwitch) {
          effectiveModel = pendingModelSwitch.nextModel
          pendingModelSwitch = null
        }
      }
      continue
    }

    if (record.type !== 'event_msg') continue
    const type = String(payload.type || '')
    const subAgentEvent = sessionSubAgentTimelineEvent(payload, createdAt)
    if (subAgentEvent) {
      timelineEvents.push(subAgentEvent)
      continue
    }
    if (type === 'task_started') {
      activeSessionTurnId = turnId || activeSessionTurnId
      activeSessionModel = ''
      activeSessionHasModelActivity = false
      if (pendingModelSwitch && !pendingModelSwitch.turnId && activeSessionTurnId) {
        pendingModelSwitch = { ...pendingModelSwitch, turnId: activeSessionTurnId }
      }
      mergeSessionTurnTiming(turnTimings, turnId, {
        startedAt: turnTimestampMs(payload.started_at) || createdAt,
      })
      continue
    }
    if (type === 'task_complete') {
      mergeSessionTurnTiming(turnTimings, turnId, {
        completedAt: turnTimestampMs(payload.completed_at) || createdAt,
        durationMs: turnDurationMs(payload.duration_ms),
      })
      if (pendingModelSwitch?.turnId === turnId) {
        effectiveModel = pendingModelSwitch.nextModel
        pendingModelSwitch = null
      }
      activeSessionTurnId = ''
      activeSessionModel = ''
      activeSessionHasModelActivity = false
      continue
    }
    if (type === 'turn_aborted') {
      mergeSessionTurnTiming(turnTimings, turnId, {
        completedAt: turnTimestampMs(payload.completed_at) || createdAt,
        durationMs: turnDurationMs(payload.duration_ms),
      })
      if (pendingModelSwitch?.turnId === turnId) {
        pendingModelSwitch = { ...pendingModelSwitch, turnId: '' }
      }
      activeSessionTurnId = ''
      activeSessionModel = ''
      activeSessionHasModelActivity = false
      if (!turnId) continue
      timelineEvents.push({
        method: 'turn/completed',
        params: {
          threadId,
          turnId,
          terminalSource: 'session_fallback',
          synthetic: true,
          turn: {
            id: turnId,
            status: 'interrupted',
            durationMs: payload.duration_ms,
            reason: payload.reason || 'interrupted',
          },
          createdAtMs: createdAt,
        },
        createdAt,
      })
      continue
    }
    if (/^(agent_|exec_|mcp_tool_|tool_|web_search_|image_)/.test(type)) {
      activeSessionHasModelActivity = true
      if (pendingModelSwitch && (
        pendingModelSwitch.turnId === activeSessionTurnId ||
        (!pendingModelSwitch.turnId && !activeSessionModel)
      )) {
        effectiveModel = pendingModelSwitch.nextModel
        pendingModelSwitch = null
      }
    }
  }

  return { timelineEvents, turnTimings, itemTimestamps, modelSwitches, pendingModelSwitch }
}

function mergeCodexSessionMetadata(metadataList) {
  const timelineEvents = []
  const turnTimings = new Map()
  const itemTimestamps = new Map()
  const modelSwitches = new Map()
  let pendingModelSwitch = null
  for (const metadata of metadataList) {
    timelineEvents.push(...metadata.timelineEvents)
    for (const [turnId, timing] of metadata.turnTimings) {
      mergeSessionTurnTiming(turnTimings, turnId, timing)
    }
    for (const [key, createdAt] of metadata.itemTimestamps) {
      const existing = itemTimestamps.get(key)
      if (!existing || createdAt < existing) itemTimestamps.set(key, createdAt)
    }
    for (const [turnId, switches] of metadata.modelSwitches || []) {
      modelSwitches.set(turnId, [
        ...(modelSwitches.get(turnId) || []),
        ...(Array.isArray(switches) ? switches : []),
      ])
    }
    if (metadata.pendingModelSwitch) pendingModelSwitch = metadata.pendingModelSwitch
  }
  return { timelineEvents, turnTimings, itemTimestamps, modelSwitches, pendingModelSwitch }
}

function turnEvidenceKey(threadId, turnId) {
  return `${String(threadId || '')}:${String(turnId || '')}`
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((entry) => {
      if (typeof entry === 'string') return entry
      if (!entry || typeof entry !== 'object') return ''
      return entry.text || entry.value || ''
    })
    .join('')
}

function itemText(item = {}) {
  return String(
    item.text ||
    item.message ||
    item.delta ||
    textFromContent(item.content) ||
    ''
  ).trim()
}

function isModelActivityItem(item = {}) {
  const type = String(item?.type || '').trim()
  return Boolean(type && type !== 'userMessage' && type !== 'contextCompaction')
}

function itemPhase(item = {}) {
  return String(item.phase || item.messagePhase || '').trim()
}

function completedTurnEvidence(items = []) {
  const evidence = {
    hasFinalAnswer: false,
    hasContextCompaction: false,
    hasNonCompactionItem: false,
    commentaryCount: 0,
    toolCallCount: 0,
    lastItemType: '',
    updatedAt: Date.now(),
  }
  for (const item of items) {
    const type = String(item?.type || '')
    if (type) evidence.lastItemType = type
    if (type === 'contextCompaction') evidence.hasContextCompaction = true
    else if (type) evidence.hasNonCompactionItem = true
    if (TOOL_ITEM_TYPES.has(type)) evidence.toolCallCount += 1
    if (type === 'agentMessage') {
      const text = itemText(item)
      const phase = itemPhase(item)
      if (text && phase === 'commentary') evidence.commentaryCount += 1
      if (text && (!phase || phase === 'final_answer')) {
        evidence.hasFinalAnswer = true
      }
    }
  }
  return evidence
}

function isTransientStreamDisconnectError(error) {
  const message = String(error?.message || error || '').toLowerCase()
  return message.includes('stream disconnected') ||
    message.includes('stream closed before response.completed') ||
    message.includes('response stream disconnected')
}

function safeDynamicToolName(value) {
  const text = String(value || '').trim()
  return /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(text) ? text : ''
}

function dynamicToolsForMcpServers(servers = []) {
  const specs = []
  const toolMap = new Map()
  const seen = new Set()

  for (const server of servers || []) {
    if (!server?.enabled || server.available === false) continue
    const disabledTools = new Set((server.disabledTools || []).map((tool) => String(tool || '').trim()).filter(Boolean))
    for (const rawTool of server.dynamicTools || []) {
      const name = safeDynamicToolName(rawTool?.name)
      const mcpTool = String(rawTool?.mcpTool || name).trim()
      if (!name || !mcpTool || seen.has(name) || disabledTools.has(name) || disabledTools.has(mcpTool)) continue
      const description = String(rawTool?.description || '').trim()
      const inputSchema = rawTool?.inputSchema && typeof rawTool.inputSchema === 'object'
        ? rawTool.inputSchema
        : { type: 'object', properties: {}, additionalProperties: true }
      specs.push({
        type: 'function',
        name,
        description,
        inputSchema,
        ...(rawTool.deferLoading === true ? { deferLoading: true } : {}),
      })
      toolMap.set(name, { server: server.name, tool: mcpTool })
      seen.add(name)
    }
  }

  return { specs, toolMap }
}

function imageModelRequestToolEnabled(servers = []) {
  const server = (servers || []).find((item) => item?.name === EVAI_IMAGEGEN_MCP_NAME)
  if (!server?.enabled || server.available === false) return false
  const disabled = new Set(server.disabledTools || [])
  return !disabled.has('evai_generate_image') && !disabled.has(EVAI_IMAGE_MODEL_REQUEST_TOOL_NAME)
}

function imageModelRequestToolSpec() {
  return {
    type: 'function',
    name: EVAI_IMAGE_MODEL_REQUEST_TOOL_NAME,
    description: EVAI_IMAGE_MODEL_REQUEST_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          enum: ['generate', 'change'],
          description: 'Use change only when the user explicitly asks to choose or change the image model.',
        },
        requested_model: {
          type: 'string',
          description: 'An image model ID explicitly requested by the user, auto, or the published Flux2-klein/Qwen-image2.1 model group ID. Other configured workflows use the ComfyUI list/get/run tools directly. Omit when the user did not name one.',
        },
        aspect_ratio: {
          type: 'string',
          description: 'An image aspect ratio explicitly requested by the user, including dynamic ratios such as 1:3. Exact-size models accept compliant ratios outside presets. Omit when unspecified.',
        },
        resolution: {
          type: 'string',
          description: 'A 1k/2k/4k image resolution explicitly requested by the user. Omit when unspecified.',
        },
        requires_exact_size: {
          type: 'boolean',
          description: 'True for explicit WIDTHxHEIGHT dimensions or when dynamic size capability is required. Only models with exact-size capability qualify. Preserve any explicitly requested aspect_ratio and describe dimensions in requirement_summary.',
        },
        image_count: { type: 'integer', minimum: 0, description: 'Number of source/reference image inputs; preserve their order.' },
        requirement_summary: {
          type: 'string',
          description: 'A short Chinese summary of the hard requirement, used only in a capability-conflict card.',
        },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  }
}

function videoModelRequestToolEnabled(servers = []) {
  const server = (servers || []).find((item) => item?.name === EVAI_IMAGEGEN_MCP_NAME)
  if (!server?.enabled || server.available === false) return false
  const disabled = new Set(server.disabledTools || [])
  return !disabled.has('evai_generate_video') && !disabled.has(EVAI_VIDEO_MODEL_REQUEST_TOOL_NAME)
}

function videoModelRequestToolSpec() {
  return {
    type: 'function',
    name: EVAI_VIDEO_MODEL_REQUEST_TOOL_NAME,
    description: EVAI_VIDEO_MODEL_REQUEST_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          enum: ['generate', 'change'],
          description: 'Use change only when the user explicitly asks to choose or change the video model.',
        },
        requested_model: {
          type: 'string',
          description: 'A video model ID explicitly requested by the user, or a stable ID returned by evai_list_configured_workflows. Omit when the user did not name one.',
        },
        reference_mode: {
          type: 'string',
          enum: ['auto', 'frame', 'reference'],
          description: 'The required reference routing mode. Use auto when the user did not require a mode.',
        },
        image_count: { type: 'integer', minimum: 0, description: 'Number of image inputs for this generation.' },
        video_count: { type: 'integer', minimum: 0, description: 'Number of video reference inputs.' },
        audio_count: { type: 'integer', minimum: 0, description: 'Number of audio reference inputs.' },
        aspect_ratio: {
          type: 'string',
          description: 'A hard aspect-ratio requirement. Omit when unspecified.',
        },
        resolution: {
          type: 'string',
          description: 'A hard resolution requirement. Omit when unspecified.',
        },
        duration: { type: 'integer', minimum: 1, description: 'Required video duration in seconds, validated against the selected published schema.' },
        generate_audio: { type: 'boolean', description: 'Whether this task requires generated audio.' },
        real_person_mode: { type: 'boolean', description: 'Whether this task requires real-person mode.' },
        return_last_frame: { type: 'boolean', description: 'Whether this task requires returning the last frame.' },
        requirement_summary: {
          type: 'string',
          description: 'A short Chinese summary shown when a saved model conflicts with this task.',
        },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  }
}

function applyImageModelCatalogToMcpServers(servers = [], catalog = []) {
  catalog = catalog.filter(model => !model.local && !isConfiguredWorkflow(model))
  const modelIds = catalog.map((model) => model.id)
  return (servers || []).map((server) => {
    if (server?.name !== EVAI_IMAGEGEN_MCP_NAME) return server
    return {
      ...server,
      env: {
        ...(server.env || {}),
        EVAI_IMAGE_MODELS_JSON: JSON.stringify(catalog),
      },
      dynamicTools: (server.dynamicTools || []).map((tool) => (
        tool?.name === 'evai_generate_image'
          ? {
            ...tool,
            inputSchema: {
              ...tool.inputSchema,
              properties: {
                ...(tool.inputSchema?.properties || {}),
                model: {
                  ...(tool.inputSchema?.properties?.model || {}),
                  enum: modelIds,
                },
              },
            },
          }
          : tool
      )),
    }
  })
}

function applyVideoModelCatalogToMcpServers(servers = [], catalog = []) {
  const officialCatalog = catalog.filter(model => !model.local && !isConfiguredWorkflow(model))
  const modelIds = officialCatalog.map((model) => model.id)
  return (servers || []).map((server) => {
    if (server?.name !== EVAI_IMAGEGEN_MCP_NAME) return server
    return {
      ...server,
      env: {
        ...(server.env || {}),
        EVAI_VIDEO_MODELS_JSON: JSON.stringify(officialCatalog),
      },
      dynamicTools: (server.dynamicTools || []).map((tool) => (
        tool?.name === 'evai_generate_video'
          ? {
            ...tool,
            inputSchema: {
              ...tool.inputSchema,
              properties: {
                ...(tool.inputSchema?.properties || {}),
                model: {
                  ...(tool.inputSchema?.properties?.model || {}),
                  enum: modelIds,
                },
              },
            },
          }
          : tool
      )),
    }
  })
}

function nonNegativeInteger(value) {
  const numeric = Number(value)
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : 0
}

function videoRequirementsFromArgs(args = {}, selectionOnly = false) {
  const referenceMode = String(args.reference_mode || '').trim().toLowerCase()
  const aspectRatio = String(args.aspect_ratio || '').trim().toLowerCase()
  const resolution = String(args.resolution || '').trim().toLowerCase()
  return {
    selectionOnly,
    referenceMode: referenceMode === 'auto' ? '' : referenceMode,
    imageCount: nonNegativeInteger(args.image_count),
    videoCount: nonNegativeInteger(args.video_count),
    audioCount: nonNegativeInteger(args.audio_count),
    aspectRatio: aspectRatio === 'auto' ? '' : aspectRatio,
    resolution: resolution === 'auto' ? '' : resolution,
    duration: nonNegativeInteger(args.duration),
    generateAudio: args.generate_audio === true,
    realPersonMode: args.real_person_mode === true,
    returnLastFrame: args.return_last_frame === true,
    summary: String(args.requirement_summary || '').trim(),
  }
}

function hasVideoGenerationRequirements(args = {}) {
  const basicRequirement = [
    args.reference_mode,
    args.image_count,
    args.video_count,
    args.audio_count,
    args.aspect_ratio,
    args.resolution,
    args.duration,
  ].some((value) => value !== undefined && value !== null && value !== '' && value !== 'auto')
  return basicRequirement || args.generate_audio === true || args.real_person_mode === true ||
    args.return_last_frame === true
}

function videoCatalogWithCompatibility(catalog, requirements) {
  return catalog.map((model) => ({
    ...model,
    compatibility: requirements?.selectionOnly && !isConfiguredWorkflow(model) && model?.comfyuiAvailable !== false
      ? { compatible: true, reasons: [] }
      : videoModelAvailabilityCompatibility(model, requirements),
  }))
}

function videoModelAvailabilityCompatibility(model, requirements = {}) {
  if (isConfiguredWorkflow(model)) {
    const reasons = configuredWorkflowRequirementReasons(model, requirements)
    const capabilities = model.workflow.agent.capabilities
    const roles = Object.values(model.workflow.agent.parameterRoles)
    if (requirements.selectionOnly) return { compatible: reasons.length === 0, reasons }
    const images = nonNegativeInteger(requirements.imageCount ?? requirements.image_count)
    const frame = requirements.referenceMode === 'frame'
    const singleReferenceFrame = frame && images === 1 && !roles.includes('first_frame') && capabilities.includes('image-to-video') && roles.includes('reference_image')
    const count = singleReferenceFrame ? 1 : roles.filter(role => (frame ? ['first_frame', 'last_frame'] : ['reference_image', 'first_frame', 'last_frame']).includes(role)).length
    if (images > count) reasons.push(`工作流最多接收 ${count} 张图片`)
    if (!images && !capabilities.includes('text-to-video') && !requirements.selectionOnly) reasons.push('工作流需要参考图片')
    if (frame && images && !roles.includes('first_frame') && !singleReferenceFrame) reasons.push('工作流未配置首帧输入')
    if (frame && images > 1 && !roles.includes('last_frame')) reasons.push('工作流未配置尾帧输入')
    if (nonNegativeInteger(requirements.videoCount) > roles.filter(role => role === 'reference_video').length) reasons.push('工作流未配置足够的视频参考输入')
    if (nonNegativeInteger(requirements.audioCount) > roles.filter(role => role === 'reference_audio').length) reasons.push('工作流未配置足够的音频参考输入')
    if (requirements.generateAudio || requirements.realPersonMode || requirements.returnLastFrame) reasons.push('工作流未声明所需的音频生成、真人模式或返回尾帧控制')
    return { compatible: reasons.length === 0, reasons }
  }
  const compatibility = videoModelCompatibility(model, requirements)
  if (model?.local && model.comfyuiAvailable === false) {
    return {
      compatible: false,
      reasons: [model.comfyuiUnavailableReason || '本地 ComfyUI 工作流依赖未就绪', ...compatibility.reasons],
    }
  }
  return compatibility
}

function configuredWorkflowRequirementReasons(model, requirements = {}) {
  const reasons = []
  if (model.available === false || model.comfyuiAvailable === false) reasons.push(model.disabledReason || model.comfyuiUnavailableReason || '工作流不可用')
  const roles = model.workflow.agent.parameterRoles
  for (const [role, value, label] of [['aspect_ratio', requirements.aspectRatio, '画面比例'], ['resolution', requirements.resolution, '分辨率'], ['duration', requirements.duration, '时长']]) {
    if (!value || value === 'auto') continue
    const parameter = model.workflow.parameters.find(item => roles[item.id] === role)
    if (!parameter) {
      if (role === 'aspect_ratio' && Object.values(roles).includes('width') && Object.values(roles).includes('height')) continue
      reasons.push(`工作流未配置${label}参数`)
      continue
    }
    const rules = parameter.validation || {}
    if (rules.values?.length && !rules.values.some(option => String(option).toLowerCase() === String(value).toLowerCase())) reasons.push(`工作流不支持 ${value} ${label}`)
    if (typeof value === 'number' && (rules.minimum !== undefined && value < rules.minimum || rules.maximum !== undefined && value > rules.maximum || rules.step && Math.abs((value - (rules.minimum || 0)) / rules.step - Math.round((value - (rules.minimum || 0)) / rules.step)) > 1e-8)) reasons.push(`工作流${label}超出允许范围或步长`)
  }
  return reasons
}

function videoModelDefaults(model, requirements = {}) {
  if (isConfiguredWorkflow(model)) return { aspectRatio: '', resolution: '', duration: 0 }
  return videoModelParameters(model, undefined, requirements)
}

function dynamicContentItemsFromMcpResult(result = {}) {
  const content = Array.isArray(result.content) ? result.content : []
  const items = []
  let structuredDuplicate = false
  for (const entry of content) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.type === 'text') {
      items.push({ type: 'inputText', text: String(entry.text || '') })
      if (result.structuredContent != null) {
        try { structuredDuplicate ||= require('node:util').isDeepStrictEqual(JSON.parse(entry.text), result.structuredContent) } catch { /* Plain text content is independent. */ }
      }
    } else if (entry.type === 'image' && entry.data) {
      const mimeType = String(entry.mimeType || 'image/png')
      items.push({ type: 'inputImage', imageUrl: `data:${mimeType};base64,${entry.data}` })
    } else {
      items.push({ type: 'inputText', text: JSON.stringify(entry) })
    }
  }
  if (result.structuredContent != null && !structuredDuplicate) {
    items.push({ type: 'inputText', text: JSON.stringify(result.structuredContent, null, 2) })
  }
  if (items.length === 0) {
    items.push({ type: 'inputText', text: JSON.stringify(result, null, 2) })
  }
  return items
}

function turnTimestampMs(value) {
  const timestamp = Number(value)
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 0
  return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp
}

function turnDurationMs(value) {
  const duration = Number(value)
  return Number.isFinite(duration) && duration >= 0 ? duration : null
}

function turnTimingFromPayload(turnId, turn = {}, activeTurn = null, fallbackNow = Date.now()) {
  const id = String(turnId || turn?.id || turn?.turnId || turn?.turn_id || '').trim()
  if (!id) return null
  const startedAt = turnTimestampMs(turn?.startedAt) || activeTurn?.startedAt || 0
  const durationMs = turnDurationMs(turn?.durationMs)
  const completedAt =
    turnTimestampMs(turn?.completedAt) ||
    (startedAt && durationMs != null ? startedAt + durationMs : 0)
  const timing = { id }
  if (startedAt) timing.startedAt = startedAt
  if (completedAt) timing.completedAt = completedAt
  if (durationMs != null) {
    timing.durationMs = durationMs
  } else if (startedAt && completedAt) {
    timing.durationMs = Math.max(0, completedAt - startedAt)
  } else if (startedAt && turn?.status && turn.status !== 'inProgress') {
    timing.completedAt = fallbackNow
    timing.durationMs = Math.max(0, fallbackNow - startedAt)
  }
  return Object.keys(timing).length > 1 ? timing : null
}

function normalizeThreadRecord(
  result,
  projectPath,
  title,
  fallbackModel = '',
  fallbackModelProvider = '',
  fallbackReasoningEffort = DEFAULT_CODEX_AGENT_REASONING_EFFORT
) {
  const thread = result?.thread || result || {}
  if (!thread.id) {
    throw new Error('Codex app-server did not return a thread id.')
  }
  return {
    id: thread.id,
    projectPath,
    title: thread.name || title || truncateTitle(thread.preview),
    preview: thread.preview || title || '',
    model: result?.model || thread.model || fallbackModel || '',
    modelProvider: fallbackModelProvider || result?.modelProvider || thread.modelProvider || CODEX_MODEL_PROVIDER,
    reasoningEffort: normalizeCodexReasoningEffort(
      result?.reasoningEffort ||
      result?.modelReasoningEffort ||
      thread.reasoningEffort ||
      thread.modelReasoningEffort ||
      fallbackReasoningEffort
    ),
    createdAt: thread.createdAt ? thread.createdAt * 1000 : Date.now(),
    updatedAt: thread.updatedAt ? thread.updatedAt * 1000 : Date.now(),
  }
}

function runtimeSkillName(skill) {
  return String(skill?.name || '').trim().toLowerCase()
}

function isHiddenRuntimeSkill(skill) {
  return HIDDEN_RUNTIME_SKILL_NAMES.has(runtimeSkillName(skill))
}

function withDefaultDisabledSkills(capabilities = {}) {
  const skills = Array.isArray(capabilities.skills) ? capabilities.skills : []
  const hiddenNames = new Set(DEFAULT_DISABLED_SKILL_NAMES.map((name) => name.toLowerCase()))
  const nextSkills = skills
    .filter((skill) => !hiddenNames.has(String(skill?.name || '').trim().toLowerCase()))
    .map((skill) => ({ ...skill }))

  for (const name of DEFAULT_DISABLED_SKILL_NAMES) {
    nextSkills.push({ name, enabled: false })
  }

  return {
    ...capabilities,
    skills: nextSkills,
  }
}

function publicMcpServers(servers = []) {
  return (servers || []).filter((server) => server?.visibility !== 'internal')
}

function internalMcpServerNames(servers = []) {
  return new Set(
    (servers || [])
      .filter((server) => server?.visibility === 'internal')
      .map((server) => String(server.name || '').trim())
      .filter(Boolean)
  )
}

function evaiMediaSkillName(payload = {}, bundledSkillsRoot = '') {
  const name = String(payload.name || '').trim()
  if (EVAI_MEDIA_SKILL_TO_TOOL[name]) return name
  const requestedPath = String(payload.path || '').trim()
  if (!requestedPath || !bundledSkillsRoot) return ''
  return Object.keys(EVAI_MEDIA_SKILL_TO_TOOL).find((skillName) => (
    isPathWithin(requestedPath, path.join(bundledSkillsRoot, skillName))
  )) || ''
}

function reconcileLegacyEvaiMediaOverride(capabilities = {}, bundledSkillsRoot = '') {
  const override = (capabilities.bundledMcpOverrides || []).find(
    (item) => item.name === EVAI_IMAGEGEN_MCP_NAME
  )
  if (!override || override.enabled !== false || (override.disabledTools || []).length > 0) {
    return capabilities
  }

  const disabledTools = (capabilities.skills || [])
    .filter((skill) => skill.enabled === false)
    .map((skill) => EVAI_MEDIA_SKILL_TO_TOOL[evaiMediaSkillName(skill, bundledSkillsRoot)])
    .filter(Boolean)
  if (disabledTools.length === 0) return capabilities

  const disabled = new Set(disabledTools)
  return upsertBundledMcpOverride(capabilities, {
    name: EVAI_IMAGEGEN_MCP_NAME,
    enabled: !Object.values(EVAI_MEDIA_SKILL_TO_TOOL).every((name) => disabled.has(name)),
    disabledTools: [...disabled],
  })
}

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(String(targetPath || '').trim())
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isPathWithin(targetPath, rootPath) {
  const target = normalizePathForCompare(targetPath)
  const root = normalizePathForCompare(rootPath)
  return target === root || target.startsWith(`${root}${path.sep}`)
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function fileUrlToOpenPath(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'file:') return ''
    const pathname = decodePathSegment(url.pathname)
    const localPath = /^\/[a-zA-Z]:/.test(pathname) ? pathname.slice(1) : pathname
    return url.host ? `//${url.host}${localPath}` : localPath
  } catch {
    return ''
  }
}

// Markdown 会把 Windows 盘符链接渲染成 /C:/，打开前还原成本地路径。
function normalizeSlashPrefixedWindowsPath(value) {
  return value.replace(/^\/([a-zA-Z]:[\\/])/, '$1')
}

function stripOpenPathLineInfo(value) {
  let targetPath = fileUrlToOpenPath(value) || String(value || '')

  targetPath = targetPath.replace(/\s+\((?:line\s*)?\d+\)\s*$/i, '')

  const hashIndex = targetPath.indexOf('#')
  if (hashIndex >= 0) targetPath = targetPath.slice(0, hashIndex)

  const searchIndex = targetPath.indexOf('?')
  if (searchIndex >= 0) targetPath = targetPath.slice(0, searchIndex)

  const lineSuffix = targetPath.match(/^(.*):\d+(?::\d+)?$/)
  if (lineSuffix && lineSuffix[1] && !/^[a-zA-Z]$/.test(lineSuffix[1])) {
    targetPath = lineSuffix[1]
  }

  return normalizeSlashPrefixedWindowsPath(decodePathSegment(targetPath.trim()))
}

function safeSkillDirName(value) {
  return String(value || '')
    .trim()
    .replace(/[/\\:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'skill'
}

function skillMarkdownPath(skillDir) {
  return path.join(skillDir, 'SKILL.md')
}

function readSkillNameFromMarkdown(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8')
    const frontmatter = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/)
    if (!frontmatter) return ''
    const name = frontmatter[1].match(/(?:^|\r?\n)\s*name\s*:\s*["']?([^"'\r\n]+)["']?\s*(?:\r?\n|$)/)
    return name ? name[1].trim() : ''
  } catch {
    return ''
  }
}

function resolveSkillDirFromPath(targetPath) {
  const resolved = path.resolve(String(targetPath || '').trim())
  return path.basename(resolved).toLowerCase() === 'skill.md' ? path.dirname(resolved) : resolved
}

function existingDirectoryPath(dirPath) {
  const resolved = String(dirPath || '').trim()
  if (!resolved) return ''
  try {
    return fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : ''
  } catch {
    return ''
  }
}

function probeTcpPort({ host = '127.0.0.1', port = 0, timeoutMs = 250 } = {}) {
  const targetPort = Number(port)
  if (!host || !Number.isFinite(targetPort) || targetPort <= 0) return Promise.resolve(false)

  return new Promise((resolve) => {
    const socket = new net.Socket()
    let settled = false
    const settle = (result) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(result)
    }

    socket.setTimeout(timeoutMs)
    socket.once('connect', () => settle(true))
    socket.once('timeout', () => settle(false))
    socket.once('error', () => settle(false))
    socket.connect(targetPort, host)
  })
}

function uniqueExistingSkillRoots(roots = []) {
  const seen = new Set()
  const result = []
  for (const root of roots) {
    const existing = existingDirectoryPath(root)
    if (!existing) continue
    const key = normalizePathForCompare(existing)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(existing)
  }
  return result
}

function uniqueExistingMcpRoots(roots = []) {
  const seen = new Set()
  const result = []
  for (const root of roots) {
    const existing = existingDirectoryPath(root)
    if (!existing) continue
    const key = normalizePathForCompare(existing)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(existing)
  }
  return result
}

function runtimeCapabilitiesCacheKey(cwd) {
  const value = String(cwd || '').trim()
  return value ? normalizePathForCompare(value) : ''
}

class CodexAgentService extends EventEmitter {
  constructor({
    workspaceId = 'evai-x',
    userDataDir,
    documentsDir = '',
    downloadsDir = path.join(os.homedir(), 'Downloads'),
    dialog = electronDialog,
    shell = electronShell,
    fetch = globalThis.fetch,
    bundledSkillsRoot = getBundledSkillsRoot(),
    bundledMcpRoot,
    bundledMcpRoots,
    electronExecPath = process.execPath,
    isPackaged = false,
    clientFactory = (options) => new CodexAppServerClient(options),
    sleep = (delay) => new Promise((resolve) => setTimeout(resolve, delay)),
    now = () => Date.now(),
    computerUse = null,
    canvasToolHandler = null,
    configuredWorkflowRegistry = null,
    managedRuntimeRoots = () => ({}),
    runtimeResolver = resolveCodexAgentRuntime,
  }) {
    super()
    this.workspaceId = workspaceId
    this.userDataDir = userDataDir
    this.downloadsDir = downloadsDir
    this.dialog = dialog
    this.shell = shell
    this.fetch = fetch
    this.bundledSkillsRoot = bundledSkillsRoot
    const hasBundledMcpRoot = Object.prototype.hasOwnProperty.call(arguments[0] || {}, 'bundledMcpRoot')
    this.bundledMcpRoots = uniqueExistingMcpRoots(
      hasBundledMcpRoot
        ? [bundledMcpRoot]
        : Array.isArray(bundledMcpRoots)
          ? bundledMcpRoots
          : getBundledMcpRoots()
    )
    this.bundledMcpRoot = this.bundledMcpRoots[0] || ''
    this.electronExecPath = electronExecPath
    this.isPackaged = isPackaged
    this.managedRuntimeRoots = managedRuntimeRoots
    this.runtimeResolver = runtimeResolver
    this.clientFactory = clientFactory
    this.computerUse = computerUse
    this.canvasToolHandler = canvasToolHandler
    this.configuredWorkflowRegistry = configuredWorkflowRegistry
    this.configuredWorkflowRuns = new Map()
    this.sleep = sleep
    this.now = now
    this.index = new CodexAgentIndexStore({ userDataDir, documentsDir })
    this.client = null
    this.configHash = ''
    this.activeTurnsByThread = Object.create(null)
    this.threadOperationQueues = new Map()
    this.submittingByThread = new Map()
    this.cancellationEpochByThread = new Map()
    this.pendingSubmissions = new Map()
    this.retrySubmissionKeys = new Set()
    this.removingThreads = new Set()
    this.interruptRequests = new Map()
    this.providerRegistry = null
    this.clientThreadProviders = new Map()
    this.clientThreadModelConfigs = new Map()
    this.recoveryState = null
    this.settingsRefreshPending = false
    this.recentEvents = []
    this.runtime = null
    this.clientThreadIds = new Set()
    this.turnCompletionWaiters = new Map()
    this.turnEvidenceByTurn = new Map()
    this.incompleteContinuationAttemptsByThread = new Map()
    this.manualContinuationLocks = new Set()
    this.dynamicMcpToolMap = new Map()
    this.dynamicMcpToolSpecs = []
    this.imageModelSelectionWaiters = new Map()
    this.videoModelSelectionWaiters = new Map()
    this.followUpDispatchLocks = new Set()
    this.followUpItemLocks = new Set()
    this.mcpStartupStatuses = new Map()
    this.runtimeCapabilitiesCache = new Map()
    this.runtimeCapabilitiesInflight = new Map()
    this.skillRootsSignature = ''
    this.retryAttemptsByTurn = new Map()
    this.pendingModelSwitchesByThread = new Map()
    this.expectedClientStops = new WeakSet()
    this.recoveryRunId = 0
    this.recoveryPromise = null
    this.runtimeLifecycleQueue = Promise.resolve()
    this.finalizedTurns = new Map()
    this.subAgentsByParentTurn = new Map()
    this.liveSubAgentThreadIds = new Set()
    this.parentTurnBySubAgentThread = new Map()
    this.deferredParentTerminals = new Map()
    this.eventSequence = 0
    this.processGeneration = 0
    this.clientProcessGenerations = new WeakMap()
    this.sessionFilesByThread = new Map()
    this.sessionMetadataByFile = new Map()
    this.lifecycleDiagnostics = new CodexLifecycleDiagnostics({ userDataDir })
    this.operationDiagnostics = new CodexOperationDiagnostics({ userDataDir, workspaceId: this.workspaceId })
    this.transportDiagnostics = new CodexTransportDiagnostics({ userDataDir })
    this.turnWatchdog = new CodexTurnWatchdog(this)
    pauseUnpausedQueuedFollowUps(this.userDataDir, 'app_restarted')
    const orphanedSelections = cancelPendingImageModelRequests(
      this.userDataDir,
      'app_restarted'
    ).cancelled
    for (const request of orphanedSelections) {
      this.recordImageModelSelectionEvent(request)
    }
    const orphanedVideoSelections = cancelPendingVideoModelRequests(
      this.userDataDir,
      'app_restarted'
    ).cancelled
    for (const request of orphanedVideoSelections) {
      this.recordVideoModelSelectionEvent(request)
    }
  }

  get activeTurn() {
    return Object.values(this.activeTurnsByThread)[0] || null
  }

  set activeTurn(turn) {
    if (turn?.threadId) this.activeTurnsByThread[turn.threadId] = turn
    else this.activeTurnsByThread = Object.create(null)
  }

  enqueueThreadOperation(threadId, operation) {
    const key = String(threadId || '').trim()
    this.submittingByThread.set(key, (this.submittingByThread.get(key) || 0) + 1)
    const request = (this.threadOperationQueues.get(key) || Promise.resolve())
      .catch(() => undefined).then(operation)
    const settled = request.then(() => undefined, () => undefined).finally(() => {
      const count = (this.submittingByThread.get(key) || 1) - 1
      if (count) this.submittingByThread.set(key, count)
      else this.submittingByThread.delete(key)
      if (this.threadOperationQueues.get(key) === settled) this.threadOperationQueues.delete(key)
      if (this.settingsRefreshPending && !this.isTurnBusy()) void Promise.resolve().then(() => this.flushPendingSettingsRefresh()).catch(() => undefined)
    })
    this.threadOperationQueues.set(key, settled)
    return request.then(async result => { await settled; return result }, async error => { await settled; throw error })
  }

  nativeProviderId(provider) {
    return this.providerRegistry?.getNativeProviderId(provider) || CODEX_MODEL_PROVIDER
  }

  threadProviderOptions(provider) {
    const { contextWindow, autoCompactTokenLimit } = resolveContextPolicy(provider)
    return {
      model: provider?.model,
      modelProvider: this.nativeProviderId(provider),
      config: {
        model_context_window: contextWindow,
        model_auto_compact_token_limit: autoCompactTokenLimit,
      },
    }
  }

  getSettings() {
    const settings = readCodexProviderConfig({ userDataDir: this.userDataDir })
    const runtime = this.resolveRuntime()
    this.runtime = runtime
    return { ...settings, runtime }
  }

  resolveRuntime() {
    const roots = typeof this.managedRuntimeRoots === 'function'
      ? this.managedRuntimeRoots() || {}
      : this.managedRuntimeRoots || {}
    return this.runtimeResolver({
      isPackaged: this.isPackaged,
      managedRuntimeRoot: roots.codex,
      managedToolchainRoot: roots.agentToolchain,
    })
  }

  getCapabilities() {
    return readCapabilities({ userDataDir: this.userDataDir })
  }

  getBundledMcpPresets() {
    const presets = listBundledMcpPresets(this.bundledMcpRoots, {
      electronExecPath: this.electronExecPath,
      evaiApiBaseUrl: process.env.EVAI_API_BASEURL,
    })
    return applyVideoModelCatalogToMcpServers(
      applyImageModelCatalogToMcpServers(presets, readImageModelCatalog()),
      readVideoModelCatalog()
    )
  }

  getEffectiveCapabilities(capabilities = this.getCapabilities()) {
    const effective = withDefaultDisabledSkills(
      mergeBundledMcpServers(
        reconcileLegacyEvaiMediaOverride(capabilities, this.bundledSkillsRoot),
        this.getBundledMcpPresets()
      )
    )
    if (this.configuredWorkflowRegistry) effective.mcpServers = effective.mcpServers.filter(server => server.name !== 'comfyui-workflows')
    return effective
  }

  findBundledMcpServer(name) {
    const key = String(name || '').trim().toLowerCase()
    if (!key) return null
    return this.getBundledMcpPresets().find((server) => server.name.toLowerCase() === key) || null
  }

  getStatus() {
    const settings = this.getSettings()
    return {
      workspaceId: this.workspaceId,
      ok: true,
      configured: settings.configured,
      configPath: settings.configPath,
      provider: settings.provider
        ? {
          providerKey: settings.provider.providerKey,
          providerType: settings.provider.providerType,
          baseUrl: settings.provider.baseUrl,
          model: settings.provider.model,
          models: settings.provider.models || [settings.provider.model].filter(Boolean),
          modelMetadata: settings.provider.modelMetadata || {},
          contextWindowTokens: settings.provider.contextWindowTokens || 0,
          displayName: settings.provider.displayName,
        }
        : null,
      providers: (settings.providers || []).map((provider) => ({
        providerKey: provider.providerKey,
        providerType: provider.providerType,
        baseUrl: provider.baseUrl,
        model: provider.model,
        models: provider.models || [provider.model].filter(Boolean),
        modelMetadata: provider.modelMetadata || {},
        contextWindowTokens: provider.contextWindowTokens || 0,
        displayName: provider.displayName,
      })),
      runtime: {
        available: settings.runtime.available,
        platform: settings.runtime.platform,
        arch: settings.runtime.arch,
        cliPath: settings.runtime.cliPath,
        version: settings.runtime.version,
        codeModeHostPath: settings.runtime.codeModeHostPath,
        codeModeHostAvailable: settings.runtime.codeModeHostAvailable,
        orchestrationMode: settings.runtime.orchestrationMode,
        reason: settings.runtime.reason,
      },
      running: Boolean(this.client?.started || this.hasAnyRunningSubAgents()),
      activeTurn: this.activeTurn,
      activeTurnsByThread: { ...this.activeTurnsByThread },
      submittingThreadIds: [...this.submittingByThread.keys()],
      processGeneration: this.processGeneration,
      snapshotSequence: this.eventSequence,
      recoveryState: this.recoveryState,
      subAgents: this.subAgentRuntimeSnapshot(),
      pendingServerRequests: [...(this.client?.pendingServerRequests?.values() || [])].map(({ timer, ...request }) => ({
        method: 'server-request',
        processGeneration: this.processGeneration,
        params: { ...request, workspaceId: this.workspaceId },
      })),
    }
  }

  subAgentRuntimeSnapshot(threadId = '') {
    const result = []
    for (const [key, agents] of this.subAgentsByParentTurn.entries()) {
      if (threadId && !key.startsWith(`${threadId}:`)) continue
      for (const [agentId, agent] of agents.entries()) result.push({ agentId, ...agent })
    }
    return result.sort((left, right) => (left.startedAt || 0) - (right.startedAt || 0))
  }

  listProjects() {
    const listing = this.index.listProjects()
    if (this.workspaceId === 'canvas') return { ok: true, ...listing }

    // Keep canvas history in the shared index, but out of the Evai X sidebar.
    const projects = listing.projects.filter((project) =>
      !canvasProjectForWorkspace(this.userDataDir, project.path)
    )
    const visiblePaths = new Set(projects.map((project) => project.path))
    return {
      ok: true,
      projects,
      recentThreads: listing.recentThreads.filter((thread) => visiblePaths.has(thread.projectPath)),
      activeProjectPath: visiblePaths.has(listing.activeProjectPath)
        ? listing.activeProjectPath
        : projects.find((project) => project.isDefault)?.path || projects[0]?.path || '',
    }
  }

  openProject(projectPath) {
    const project = this.index.upsertProject(projectPath)
    return { ...this.listProjects(), project }
  }

  removeProject({ projectPath }) {
    this.index.removeProject(projectPath)
    return this.listProjects()
  }

  ensureConfigured(...args) {
    const request = this.enqueueRuntimeLifecycle(() => this.ensureConfiguredNow(...args))
    return request
  }

  ensureConfiguredNow(
    projectPath = '',
    requestedModel = '',
    requestedProviderKey = '',
    requestedReasoningEffort = DEFAULT_CODEX_AGENT_REASONING_EFFORT,
    options = {}
  ) {
    if (this.client && this.expectedClientStops.has(this.client)) throw new Error('后台正在停止，请稍后重试。')
    const settings = this.getSettings()
    if (!settings.configured) {
      throw new Error('请先在 Codex 设置中配置自定义渠道。')
    }
    if (!settings.runtime.available) {
      throw new Error(settings.runtime.reason || 'Codex runtime 不可用。')
    }

    const provider = selectProviderModel(
      settings,
      requestedModel,
      requestedProviderKey,
      options
    )
    const reasoningEffort = normalizeCodexReasoningEffort(requestedReasoningEffort)
    const capabilities = this.getEffectiveCapabilities()
    const trustedProjects = projectPath ? [projectPath] : []
    const providerRegistry = createRuntimeProviderRegistry(settings.providers?.length ? settings.providers : [settings.provider])
    const nextHash = hashConfig({ baseUrl: providerRegistry.identity }, [], capabilities)
    if (this.client && this.configHash !== nextHash && (Object.keys(this.activeTurnsByThread).length || this.hasAnyRunningSubAgents() || this.submittingByThread.size > 1)) {
      throw new Error('Codex 设置已变更，请先中断当前任务后再重启。')
    }
    if (this.client && this.configHash !== nextHash) {
      return this.restartClient({
        provider,
        providerRegistry,
        runtime: settings.runtime,
        trustedProjects,
        capabilities,
        reasoningEffort,
      }).then(() => provider)
    }
    if (!this.client) {
      return this.startClient({
        provider,
        providerRegistry,
        runtime: settings.runtime,
        trustedProjects,
        capabilities,
        reasoningEffort,
      }).then(() => provider)
    }
    return Promise.resolve(provider)
  }

  async startClient({
    provider,
    providerRegistry = createRuntimeProviderRegistry([provider]),
    runtime,
    trustedProjects,
    capabilities = this.getEffectiveCapabilities(),
    reasoningEffort = DEFAULT_CODEX_AGENT_REASONING_EFFORT,
  }) {
    const homeDir = getHomeDir(this.userDataDir)
    const resolvedReasoningEffort = normalizeCodexReasoningEffort(reasoningEffort)
    const config = writeCodexConfig({
      userDataDir: this.userDataDir,
      codexHomeDir: homeDir,
      provider,
      providerRegistry,
      trustedProjects,
      capabilities,
      reasoningEffort: resolvedReasoningEffort,
    })

    this.providerRegistry = providerRegistry
    this.configHash = hashConfig({ baseUrl: providerRegistry.identity }, [], capabilities)
    this.mcpStartupStatuses = new Map()
    this.invalidateRuntimeCapabilitiesCache()
    const dynamicTools = dynamicToolsForMcpServers((capabilities.mcpServers || []).filter(server => server.name !== 'comfyui-workflows'))
    // Catalog compatibility checks may wait on the very ComfyUI service the
    // user needs this agent to repair. Tools refresh their catalog on demand.
    void this.refreshConfiguredWorkflowCatalog()
    this.dynamicMcpToolSpecs = [
      contextFileToolSpec(),
      ...(this.configuredWorkflowToolsEnabled(capabilities) ? configuredWorkflowToolSpecs() : []),
      ...(this.canvasToolHandler ? [canvasToolSpec()] : []),
      ...(imageModelRequestToolEnabled(capabilities.mcpServers)
        ? [imageModelRequestToolSpec()]
        : []),
      ...(videoModelRequestToolEnabled(capabilities.mcpServers)
        ? [videoModelRequestToolSpec()]
        : []),
      ...dynamicTools.specs,
      ...(this.computerUse ? [computerUseToolSpec()] : []),
    ]
    this.dynamicMcpToolMap = dynamicTools.toolMap
    this.bundledMediaServers = new Map((capabilities.mcpServers || []).filter(server => server.source === 'bundled' && server.enabled !== false && ['evai-imagegen', 'evai_imagegen'].includes(server.name) && server.transport === 'stdio').map(server => [server.name, server]))
    const client = this.clientFactory({
      runtime,
      codexHomeDir: homeDir,
      apiKey: provider.apiKey,
      providerBaseUrl: provider.baseUrl,
      providerRegistry,
      extraEnv: config.env,
      dynamicToolHandler: (params) => this.handleDynamicToolCall(params),
      serverRequestHandler: (request) => {
        if (this.client !== client || this.expectedClientStops.has(client)) return undefined
        return this.handleServerRequest(request)
      },
    })
    this.client = client
    this.clientThreadIds = new Set()
    this.clientThreadProviders.clear()
    this.clientThreadModelConfigs.clear()
    this.attachClientEvents(client)
    try {
      await this.operationDiagnostics.measure('runtime-initialize', () => client.start())
      await this.operationDiagnostics.measure('register-skills', () => this.registerSkillRoots({ force: true })).catch(() => null)
    } catch (error) {
      this.expectedClientStops.add(client)
      if (this.client === client) this.client = null
      await client.stop().catch(() => null)
      throw error
    }
  }

  async restartClient({
    provider,
    providerRegistry,
    runtime,
    trustedProjects,
    capabilities = this.getEffectiveCapabilities(),
    reasoningEffort = DEFAULT_CODEX_AGENT_REASONING_EFFORT,
  }) {
    await this.stopClient()
    await this.startClient({ provider, providerRegistry, runtime, trustedProjects, capabilities, reasoningEffort })
  }

  invalidateRuntimeCapabilitiesCache() {
    this.runtimeCapabilitiesCache.clear()
    this.runtimeCapabilitiesInflight.clear()
  }

  async registerSkillRoots({ force = false } = {}) {
    if (!this.client) return
    const extraRoots = uniqueExistingSkillRoots([
      this.bundledSkillsRoot,
      getUserSkillsRoot(this.userDataDir),
    ])
    const signature = extraRoots.map(normalizePathForCompare).join('|')
    if (!force && signature && signature === this.skillRootsSignature) return
    await this.client.request('skills/extraRoots/set', {
      extraRoots,
    })
    this.skillRootsSignature = signature
  }

  enqueueRuntimeLifecycle(operation) {
    const request = this.runtimeLifecycleQueue
      .catch(() => undefined)
      .then(operation)
    this.runtimeLifecycleQueue = request.then(() => undefined, () => undefined)
    return request
  }

  refreshSettings(options = {}) {
    const pending = [...this.threadOperationQueues.values()]
    return Promise.all(pending).then(() => this.enqueueRuntimeLifecycle(() => this.refreshSettingsNow(options)))
  }

  async refreshSettingsNow({ interruptActive = false } = {}) {
    if (this.recoveryState) {
      return {
        ok: false,
        code: 'active_turn',
        activeTurn: this.activeTurn,
        recoveryState: this.recoveryState,
      }
    }
    if (this.isTurnBusy() && !interruptActive) {
      return { ok: false, code: 'active_turn', activeTurn: this.activeTurn }
    }
    if (this.isTurnBusy() && interruptActive) {
      for (const turn of Object.values(this.activeTurnsByThread)) {
        const result = await this.interruptTurn({ threadId: turn.threadId, turnId: turn.turnId })
        if (!result.ok) return result
      }
    }
    this.settingsRefreshPending = false
    await this.stopClient()
    const status = this.getStatus()
    this.recordEvent({ method: 'codex-agent/status', params: status })
    return { ok: true, status }
  }

  async requestSettingsRefresh() {
    if (this.activeTurn || this.recoveryState || this.hasAnyRunningSubAgents()) {
      this.settingsRefreshPending = true
      return {
        ok: true,
        pending: true,
        activeTurn: this.activeTurn,
        recoveryState: this.recoveryState,
      }
    }
    return this.refreshSettings()
  }

  async flushPendingSettingsRefresh() {
    if (!this.settingsRefreshPending || this.isTurnBusy()) return null
    try {
      return await this.refreshSettings()
    } catch (error) {
      this.settingsRefreshPending = true
      throw error
    }
  }

  attachClientEvents(client) {
    this.turnWatchdog.start(client)
    if (!this.clientProcessGenerations.has(client)) {
      this.processGeneration += 1
      this.clientProcessGenerations.set(client, this.processGeneration)
    }
    client.on('notification', (event) => {
      if (this.client === client && !this.expectedClientStops.has(client)) this.handleNotification(event)
    })
    client.on('model-transport', record => {
      this.transportDiagnostics.append({ ...record, workspaceId: this.workspaceId, processGeneration: this.clientProcessGenerations.get(client) })
    })
    client.on('server-request', (event) => {
      if (this.client !== client) return
      this.emit('server-request', event)
    })
    client.on('stderr', (message) => {
      if (this.client !== client) return
      this.recordEvent({ method: 'stderr', params: { message: String(message || '').slice(0, 2000) } })
    })
    client.on('server-request-settled', ({ request, reason }) => {
      if (this.client !== client) return
      this.recordEvent({
        method: 'server-request/resolved', params: {
          id: request.id, threadId: request.params?.threadId, turnId: request.params?.turnId, reason,
        }
      })
    })
    client.on('exit', (payload) => this.handleClientExit(client, payload || {}))
  }

  handleServerRequest(request) {
    this.recordEvent({ method: `serverRequest/${request.method}`, params: request.params })
    this.recordEvent({
      method: 'server-request', params: {
        ...request, threadId: request.params?.threadId, turnId: request.params?.turnId,
      }
    })
    // Approval and elicitation requests stay pending until the renderer or an
    // owning orchestrator explicitly resolves them through respondServerRequest.
    return undefined
  }

  async respondServerRequest(id, result, error = null, context = {}) {
    if (!this.client) return false
    const client = this.client
    const processGeneration = this.processGeneration
    const pendingRequest = client.pendingServerRequests?.get(id) || null
    if (context.processGeneration !== undefined && context.processGeneration !== this.processGeneration) return false
    if (context.threadId && context.threadId !== pendingRequest?.params?.threadId) return false
    if (context.turnId && context.turnId !== pendingRequest?.params?.turnId) return false
    const resolved = await (error
      ? client.respondServerRequestError(id, error)
      : client.respondServerRequest(id, result))
    if (this.client !== client || this.processGeneration !== processGeneration) return false
    if (resolved) {
      // Only the protocol response carries secrets; never retain them in UI history or journals.
      let historyResult = result
      if (result?.answers && Array.isArray(pendingRequest?.params?.questions)) {
        historyResult = { ...result, answers: { ...result.answers } }
        for (const question of pendingRequest.params.questions) {
          if (question.isSecret && historyResult.answers[question.id]?.answers?.length) {
            historyResult.answers[question.id] = { answers: ['••••••'] }
          }
        }
      }
      const activeTurn = this.activeTurnsByThread[pendingRequest?.params?.threadId] || {}
      const threadId = String(pendingRequest?.params?.threadId || activeTurn.threadId || '').trim()
      const turnId = String(pendingRequest?.params?.turnId || activeTurn.turnId || '').trim()
      const event = {
        method: 'server-request/resolved',
        params: {
          id,
          request: pendingRequest
            ? { method: pendingRequest.method, params: pendingRequest.params || {} }
            : null,
          ...(historyResult === undefined ? {} : { result: historyResult }),
          error: error || null,
          ...(threadId ? { threadId } : {}),
          ...(turnId ? { turnId } : {}),
        },
      }
      if (threadId) {
        try {
          this.recordThreadTimelineEvent(threadId, turnId, event)
        } catch (persistenceError) {
          this.recordEvent({
            method: 'warning',
            params: {
              threadId,
              turnId,
              warning: `Failed to persist server request response (${String(persistenceError?.message || persistenceError)})`,
              source: 'server_request_persistence',
            },
          })
        }
      }
      this.recordEvent(event)
    }
    return resolved
  }

  handleClientExit(client, payload = {}) {
    const stale = this.client !== client
    const expected = Boolean(payload.expected) || this.expectedClientStops.has(client)
    const affectedTurns = stale ? [] : Object.values(this.activeTurnsByThread).map(turn => ({ ...turn }))
    this.recordEvent({
      method: 'process/exit',
      processGeneration: this.clientProcessGenerations.get(client) || this.processGeneration,
      params: { ...payload, expected, stale, affectedThreadIds: affectedTurns.map(turn => turn.threadId) },
    })
    if (stale) return
    this.turnWatchdog.stop()
    for (const { controller } of this.configuredWorkflowRuns.values()) controller.abort()
    this.retireSubAgentRuntime()
    for (const turn of affectedTurns) {
      if (turn.turnId) this.finalizeTurn({ ...turn, status: 'interrupted', source: 'process_exit', synthetic: true })
      this.pauseFollowUpQueue(turn.threadId, 'process_exited')
    }
    this.activeTurnsByThread = Object.create(null)
    this.client = null
    this.settingsRefreshPending = false
    this.clientThreadIds = new Set()
    this.clientThreadProviders.clear()
    this.clientThreadModelConfigs.clear()
    this.skillRootsSignature = ''
    this.dynamicMcpToolSpecs = []
    this.dynamicMcpToolMap = new Map()
    this.invalidateRuntimeCapabilitiesCache()
    const primary = affectedTurns.find(turn => turn.status !== 'interrupting')
    if (!expected && primary) {
      this.beginProcessRecovery(primary, payload, affectedTurns)
      return
    }
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
  }

  beginProcessRecovery(interruptedTurn, exitPayload = {}, affectedTurns = [interruptedTurn]) {
    const runId = ++this.recoveryRunId
    this.recoveryState = {
      threadId: interruptedTurn.threadId,
      affectedTurns,
      interruptedTurnId: interruptedTurn.turnId,
      phase: 'starting',
      attempt: 0,
      limit: CODEX_RETRY_LIMIT,
      startedAt: this.now(),
      lastAction: 'Codex 运行服务中断，正在恢复',
      lastError: String(exitPayload.error || `exit ${exitPayload.code ?? exitPayload.signal ?? 'unknown'}`),
    }
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    this.recoveryPromise = this.runProcessRecovery(interruptedTurn, runId, affectedTurns)
      .catch((error) => {
        this.finishProcessRecoveryFailure(
          interruptedTurn,
          this.recoveryState?.attempt || 0,
          String(error?.message || error),
          runId
        )
      })
      .finally(() => {
        if (this.recoveryRunId === runId) this.recoveryPromise = null
      })
  }

  async runProcessRecovery(interruptedTurn, runId, affectedTurns = [interruptedTurn]) {
    const existing = this.index.getThread(interruptedTurn.threadId)
    if (!existing) {
      this.finishProcessRecoveryFailure(interruptedTurn, 0, '线程不存在，无法恢复。', runId)
      return
    }

    for (let index = 0; index < CODEX_PROCESS_RECOVERY_DELAYS_MS.length; index += 1) {
      if (this.recoveryRunId !== runId) return
      const attempt = index + 1
      const delay = CODEX_PROCESS_RECOVERY_DELAYS_MS[index]
      const nextRetryAt = this.now() + delay
      this.recoveryState = {
        ...this.recoveryState,
        phase: 'scheduled',
        lastAction: `Codex 运行服务中断，正在恢复 ${attempt}/${CODEX_RETRY_LIMIT}`,
        attempt,
        limit: CODEX_RETRY_LIMIT,
        nextRetryAt,
      }
      this.recordRecoveryEvent('scheduled', interruptedTurn, {
        attempt,
        nextRetryAt,
        delayMs: delay,
      })
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
      await this.sleep(delay)
      if (this.recoveryRunId !== runId) return

      this.recoveryState = {
        ...this.recoveryState,
        phase: 'attempting',
        attempt,
        nextRetryAt: 0,
      }
      this.recordRecoveryEvent('attempting', interruptedTurn, { attempt })
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
      try {
        await this.ensureConfigured(
          existing.projectPath,
          existing.model,
          storedProviderKey(existing.modelProvider),
          existing.reasoningEffort
        )
        if (this.recoveryRunId !== runId) return
        for (const affected of affectedTurns) {
          if (!this.index.getThread(affected.threadId)) continue
          await this.resumeThread({ threadId: affected.threadId })
        }
        if (this.recoveryRunId !== runId) return
        this.retryAttemptsByTurn.delete(`${interruptedTurn.threadId}:${interruptedTurn.turnId}`)
        for (const affected of affectedTurns) this.recordRecoveryEvent('recovered', affected, {
          attempt, canContinue: true, terminal: true,
        })
        this.recoveryState = null
        this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
        return
      } catch (error) {
        const message = String(error?.message || error)
        await this.discardRecoveryClient()
        const terminal = attempt >= CODEX_RETRY_LIMIT
        this.recordRecoveryEvent('failed', interruptedTurn, {
          attempt,
          error: message,
          terminal,
        })
        if (terminal) {
          this.finishProcessRecoveryFailure(interruptedTurn, attempt, message, runId, false)
          return
        }
      }
    }
  }

  async discardRecoveryClient() {
    if (!this.client) return
    const client = this.client
    this.expectedClientStops.add(client)
    this.client = null
    this.clientThreadIds = new Set()
    this.clientThreadModelConfigs.clear()
    await client.stop().catch(() => null)
  }

  finishProcessRecoveryFailure(interruptedTurn, attempt, error, runId, emitEvent = true) {
    if (this.recoveryRunId !== runId) return
    if (emitEvent) {
      this.recordRecoveryEvent('failed', interruptedTurn, {
        attempt,
        error,
        terminal: true,
      })
    }
    const affectedTurns = this.recoveryState?.affectedTurns || [interruptedTurn]
    this.recoveryState = null
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    for (const affected of affectedTurns) this.pauseFollowUpQueue(affected.threadId, 'process_recovery_failed')
  }

  recordRecoveryEvent(phase, interruptedTurn, extra = {}) {
    const event = {
      method: 'codex-agent/recovery',
      params: {
        phase,
        threadId: interruptedTurn.threadId,
        turnId: interruptedTurn.turnId,
        limit: CODEX_RETRY_LIMIT,
        ...extra,
      },
    }
    this.recordThreadTimelineEvent(interruptedTurn.threadId, interruptedTurn.turnId, event)
    this.recordEvent(event)
  }

  cancelProcessRecovery() {
    if (!this.recoveryPromise && !this.recoveryState) return false
    this.recoveryRunId += 1
    this.recoveryPromise = null
    this.recoveryState = null
    return true
  }

  recordEvent(event) {
    this.turnWatchdog?.observe(event)
    const recordedEvent = {
      ...event,
      sequence: ++this.eventSequence,
      processGeneration: event?.processGeneration ?? this.processGeneration,
      ts: event?.ts || new Date(this.now()).toISOString(),
    }
    this.recentEvents.push(recordedEvent)
    if (this.recentEvents.length > 500) this.recentEvents.shift()
    this.lifecycleDiagnostics.append(recordedEvent)
    this.emit('event', recordedEvent)
    return recordedEvent
  }

  pruneTurnEvidence() {
    const expiresBefore = this.now() - COMPLETED_TURN_EVIDENCE_TTL_MS
    for (const [key, evidence] of this.turnEvidenceByTurn) {
      if (!evidence?.updatedAt || evidence.updatedAt < expiresBefore) {
        this.turnEvidenceByTurn.delete(key)
      }
    }
  }

  updateTurnEvidence(threadId, turnId, item) {
    if (!threadId || !turnId || !item || typeof item !== 'object') return
    this.pruneTurnEvidence()
    const key = turnEvidenceKey(threadId, turnId)
    const current = this.turnEvidenceByTurn.get(key) || {
      hasFinalAnswer: false,
      hasContextCompaction: false,
      hasNonCompactionItem: false,
      commentaryCount: 0,
      toolCallCount: 0,
      lastItemType: '',
      updatedAt: this.now(),
    }
    const next = completedTurnEvidence([item])
    this.turnEvidenceByTurn.set(key, {
      hasFinalAnswer: current.hasFinalAnswer || next.hasFinalAnswer,
      hasContextCompaction: current.hasContextCompaction || next.hasContextCompaction,
      hasNonCompactionItem: current.hasNonCompactionItem || next.hasNonCompactionItem,
      commentaryCount: current.commentaryCount + next.commentaryCount,
      toolCallCount: current.toolCallCount + next.toolCallCount,
      lastItemType: next.lastItemType || current.lastItemType,
      updatedAt: this.now(),
    })
  }

  turnCompletionEvidence(threadId, turnId, turn) {
    const persisted = completedTurnEvidence(Array.isArray(turn?.items) ? turn.items : [])
    const cached = this.turnEvidenceByTurn.get(turnEvidenceKey(threadId, turnId))
    return {
      hasFinalAnswer: Boolean(cached?.hasFinalAnswer || persisted.hasFinalAnswer),
      hasContextCompaction: Boolean(cached?.hasContextCompaction || persisted.hasContextCompaction),
      hasNonCompactionItem: Boolean(cached?.hasNonCompactionItem || persisted.hasNonCompactionItem),
      commentaryCount: Number(cached?.commentaryCount || 0) + persisted.commentaryCount,
      toolCallCount: Number(cached?.toolCallCount || 0) + persisted.toolCallCount,
      lastItemType: persisted.lastItemType || cached?.lastItemType || '',
      updatedAt: this.now(),
    }
  }

  incompleteTurnEvent(threadId, turnId, payload) {
    const turn = payload?.turn || {}
    if (turn?.status !== 'completed') return null
    const evidence = this.turnCompletionEvidence(threadId, turnId, turn)
    this.turnEvidenceByTurn.delete(turnEvidenceKey(threadId, turnId))
    if (evidence.hasContextCompaction && !evidence.hasNonCompactionItem) return null
    // A final answer is authoritative. Offers and explanations can mention future
    // tool use without authorizing another turn (or any additional side effects).
    if (evidence.hasFinalAnswer) return null
    return {
      method: 'codex-agent/incomplete-turn',
      params: {
        threadId,
        turnId,
        reason: 'missing_final_answer',
        commentaryCount: evidence.commentaryCount,
        toolCallCount: evidence.toolCallCount,
        lastItemType: evidence.lastItemType,
      },
    }
  }

  shouldAutoContinueIncompleteTurn(threadId, turnId) {
    if (!this.client || this.recoveryState || this.activeTurnsByThread[threadId]) return false
    const attempt = this.incompleteContinuationAttemptsByThread.get(threadId) || 0
    return attempt < INCOMPLETE_TURN_CONTINUATION_LIMIT
  }

  recordIncompleteContinuationExhausted(threadId, turnId, incompleteEvent) {
    this.incompleteContinuationAttemptsByThread.delete(threadId)
    this.recordEvent({
      method: 'codex-agent/incomplete-turn-continuation-exhausted',
      params: {
        ...(incompleteEvent?.params || {}),
        threadId,
        turnId,
        limit: INCOMPLETE_TURN_CONTINUATION_LIMIT,
      },
    })
  }

  scheduleIncompleteTurnContinuation(threadId, turnId, incompleteEvent) {
    const attempt = (this.incompleteContinuationAttemptsByThread.get(threadId) || 0) + 1
    this.incompleteContinuationAttemptsByThread.set(threadId, attempt)
    this.activeTurnsByThread[threadId] = {
      threadId,
      turnId: '',
      previousTurnId: turnId,
      status: 'running',
      startedAt: this.now(),
      lastAction: '正在继续未完成任务',
    }
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })

    const client = this.client
    void Promise.resolve()
      .then(() => this.continueIncompleteTurn({ client, threadId, turnId, attempt, incompleteEvent }))
      .catch((error) => this.handleIncompleteContinuationFailure(threadId, turnId, error, incompleteEvent))
  }

  isIncompleteContinuationActive(threadId, previousTurnId) {
    return Boolean(
      this.activeTurnsByThread[threadId] &&
      this.activeTurnsByThread[threadId].threadId === threadId &&
      this.activeTurnsByThread[threadId].previousTurnId === previousTurnId
    )
  }

  canvasTurnInstructionOverrides(thread, model = thread?.model, reasoningEffort = thread?.reasoningEffort) {
    const projectId = canvasProjectForWorkspace(this.userDataDir, thread?.projectPath)
    if (this.workspaceId !== 'canvas' || !projectId || !model) return {}
    // Native thread/resume retains the historical developer message. A custom
    // collaboration mode is applied at turn start and also survives compaction.
    return { collaborationMode: { mode: 'default', settings: {
      model,
      reasoning_effort: normalizeCodexReasoningEffort(reasoningEffort),
      developer_instructions: `本轮仅操作画布项目 ${JSON.stringify(projectId)}，canvas 的 project_id 必须为该值。\n${CANVAS_RESULT_INSTRUCTIONS}`,
    } } }
  }

  async continueIncompleteTurn({ client, threadId, turnId, attempt, incompleteEvent }) {
    if (!client || this.client !== client || !this.isIncompleteContinuationActive(threadId, turnId)) return
    const existing = this.index.getThread(threadId)
    const result = await client.request('turn/start', {
      ...this.canvasTurnInstructionOverrides(existing),
      model: existing?.model,
      effort: normalizeCodexReasoningEffort(existing?.reasoningEffort),
      threadId,
      ...(existing?.projectPath ? { cwd: existing.projectPath } : {}),
      approvalPolicy: 'never',
      clientUserMessageId: `${INCOMPLETE_TURN_CONTINUATION_CLIENT_ID_PREFIX}${threadId}:${turnId}:${attempt}`,
      responsesapiClientMetadata: {
        evai_internal_continuation: 'missing_final_answer',
        evai_previous_turn_id: turnId,
      },
      input: [{
        type: 'text',
        text: INCOMPLETE_TURN_CONTINUATION_PROMPT,
        text_elements: [],
      }],
    })

    const nextTurnId = result?.turn?.id || ''
    if (this.client === client && this.isIncompleteContinuationActive(threadId, turnId) && nextTurnId) {
      this.activeTurnsByThread[threadId] = {
        ...this.activeTurnsByThread[threadId],
        turnId: nextTurnId,
        lastAction: '正在继续未完成任务',
      }
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    }
    this.recordEvent({
      method: 'codex-agent/incomplete-turn-continuation-started',
      params: {
        ...(incompleteEvent?.params || {}),
        threadId,
        previousTurnId: turnId,
        turnId: nextTurnId,
        attempt,
        limit: INCOMPLETE_TURN_CONTINUATION_LIMIT,
      },
    })
  }

  handleIncompleteContinuationFailure(threadId, turnId, error, incompleteEvent) {
    this.incompleteContinuationAttemptsByThread.delete(threadId)
    this.recordEvent({
      method: 'codex-agent/incomplete-turn-continuation-failed',
      params: {
        ...(incompleteEvent?.params || {}),
        threadId,
        previousTurnId: turnId,
        turnId: this.isIncompleteContinuationActive(threadId, turnId)
          ? this.activeTurnsByThread[threadId]?.turnId || ''
          : '',
        error: String(error?.message || error),
      },
    })
    if (this.isIncompleteContinuationActive(threadId, turnId)) {
      delete this.activeTurnsByThread[threadId]
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    }
    this.pauseFollowUpQueue(threadId, 'incomplete_continuation_failed')
  }

  parentTurnKey(threadId, turnId) {
    return `${String(threadId || '').trim()}:${String(turnId || '').trim()}`
  }

  updateSubAgentRuntime(threadId, turnId, params = {}, method = '', emitUpdates = true) {
    const entries = subAgentLifecycleEntries(params, method)
    if (entries.length === 0) return []
    const type = String(params.item?.type || params.type || '').trim().toLowerCase()
    const updatedParents = new Map()
    for (const entry of entries) {
      const knownParent = type === 'subagentactivity'
        ? this.parentTurnBySubAgentThread.get(entry.agentThreadId)
        : null
      const parentThreadId = knownParent?.threadId || threadId
      const parentTurnId = knownParent?.turnId || turnId
      if (!parentThreadId || !parentTurnId) continue
      const key = this.parentTurnKey(parentThreadId, parentTurnId)
      const agents = this.subAgentsByParentTurn.get(key) || new Map()
      const current = agents.get(entry.agentThreadId)
      const status = SUB_AGENT_TERMINAL_STATUSES.has(entry.status)
        ? entry.status
        : SUB_AGENT_TERMINAL_STATUSES.has(current?.status) &&
          (!emitUpdates || this.liveSubAgentThreadIds.has(entry.agentThreadId))
          ? current.status
          : entry.status
      if (emitUpdates) this.liveSubAgentThreadIds.add(entry.agentThreadId)
      agents.set(entry.agentThreadId, {
        agentId: entry.agentThreadId,
        status,
        name: entry.name || current?.name || '子 agent',
        parentThreadId,
        parentTurnId,
        startedAt: current?.startedAt || Number(params.startedAtMs || params.startedAt || this.now()),
        ...(current?.completedAt ? { completedAt: current.completedAt } : {}),
      })
      this.subAgentsByParentTurn.set(key, agents)
      this.parentTurnBySubAgentThread.set(entry.agentThreadId, {
        threadId: parentThreadId,
        turnId: parentTurnId,
      })
      updatedParents.set(key, { threadId: parentThreadId, turnId: parentTurnId })
    }
    for (const parent of emitUpdates ? updatedParents.values() : []) {
      this.recordEvent({
        method: 'codex-agent/sub-agent-runtime',
        params: { threadId: parent.threadId, turnId: parent.turnId, agents: this.subAgentRuntimeSnapshot(parent.threadId) },
      })
    }
    return [...updatedParents.values()]
  }

  updateSubAgentThreadStatus(agentThreadId, status) {
    const parent = this.parentTurnBySubAgentThread.get(String(agentThreadId || '').trim())
    if (!parent) return null
    const agents = this.subAgentsByParentTurn.get(this.parentTurnKey(parent.threadId, parent.turnId))
    const current = agents?.get(agentThreadId)
    if (!agents || !current) return parent
    this.liveSubAgentThreadIds.add(agentThreadId)
    agents.set(agentThreadId, {
      ...current,
      status,
      ...(SUB_AGENT_TERMINAL_STATUSES.has(status) ? { completedAt: this.now() } : {}),
    })
    return parent
  }

  hasRunningSubAgents(threadId, turnId) {
    const agents = this.subAgentsByParentTurn.get(this.parentTurnKey(threadId, turnId))
    return Boolean(agents && [...agents.values()].some((agent) => !SUB_AGENT_TERMINAL_STATUSES.has(agent.status)))
  }

  hasAnyRunningSubAgents() {
    for (const agents of this.subAgentsByParentTurn.values()) {
      if ([...agents.values()].some((agent) => !SUB_AGENT_TERMINAL_STATUSES.has(agent.status))) return true
    }
    return false
  }

  retireSubAgentRuntime() {
    // Called only after the owning process has stopped (or no longer exists).
    // Preserve history for display, but it can no longer represent live work.
    this.deferredParentTerminals.clear()
    this.liveSubAgentThreadIds.clear()
    for (const agents of this.subAgentsByParentTurn.values()) {
      let parent = null
      for (const [agentId, agent] of agents) {
        if (SUB_AGENT_TERMINAL_STATUSES.has(agent.status)) continue
        agents.set(agentId, { ...agent, status: 'interrupted', completedAt: this.now() })
        parent = agent
      }
      if (parent) this.recordEvent({
        method: 'codex-agent/sub-agent-runtime',
        params: {
          threadId: parent.parentThreadId,
          turnId: parent.parentTurnId,
          agents: this.subAgentRuntimeSnapshot(parent.parentThreadId),
        },
      })
    }
  }

  deferParentTerminal(threadId, turnId, params) {
    const key = this.parentTurnKey(threadId, turnId)
    this.deferredParentTerminals.set(key, { threadId, turnId, params })
    if (this.isActiveTurn(threadId, turnId)) {
      this.activeTurnsByThread[threadId] = { ...this.activeTurnsByThread[threadId], lastAction: '正在等待子 agent' }
    }
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
  }

  finalizeCompletedTurnNotification(threadId, turnId, params) {
    const incompleteEvent = this.incompleteTurnEvent(threadId, turnId, params)
    const terminal = this.finalizeTurn({
      threadId,
      turnId,
      turn: params.turn,
      params,
      source: 'native',
    })
    if (!terminal.finalized || this.activeTurnsByThread[threadId]) return
    if (incompleteEvent) {
      this.recordEvent(incompleteEvent)
      if (this.shouldAutoContinueIncompleteTurn(threadId, turnId)) {
        this.scheduleIncompleteTurnContinuation(threadId, turnId, incompleteEvent)
        return
      }
      this.recordIncompleteContinuationExhausted(threadId, turnId, incompleteEvent)
      this.pauseFollowUpQueue(threadId, 'incomplete_continuation_exhausted')
      return
    }
    this.incompleteContinuationAttemptsByThread.delete(threadId)
    const terminalStatus = String(terminal.event?.params?.turn?.status || '')
    if (terminalStatus === 'completed') {
      this.scheduleQueuedFollowUp(threadId)
    } else if (!(
      terminalStatus === 'interrupted' &&
      getQueuedFollowUps(this.userDataDir, threadId).pausedReason === 'interrupted'
    )) {
      this.pauseFollowUpQueue(threadId, 'previous_turn_failed')
    }
    if (this.settingsRefreshPending && !this.isTurnBusy()) {
      void Promise.resolve()
        .then(() => this.flushPendingSettingsRefresh())
        .catch((error) => this.recordEvent({
          method: 'codex-agent/settings-refresh-failed',
          params: { error: String(error?.message || error) },
        }))
    }
  }

  finalizeDeferredParentTerminal(threadId, turnId) {
    const key = this.parentTurnKey(threadId, turnId)
    const deferred = this.deferredParentTerminals.get(key)
    if (!deferred || this.hasRunningSubAgents(threadId, turnId)) return false
    this.deferredParentTerminals.delete(key)
    this.finalizeCompletedTurnNotification(threadId, turnId, deferred.params)
    return true
  }

  finalizeTurn({
    threadId,
    turnId,
    turn = {},
    params = {},
    status = '',
    source = 'native',
    synthetic = false,
  } = {}) {
    const resolvedThreadId = String(threadId || '').trim()
    const resolvedTurnId = String(turnId || turn?.id || '').trim()
    if (!resolvedThreadId || !resolvedTurnId) return { finalized: false, reason: 'missing_id' }
    this.client?.clearServerRequestsForTurn?.(resolvedThreadId, resolvedTurnId)

    const key = `${resolvedThreadId}:${resolvedTurnId}`
    const existing = this.finalizedTurns.get(key)
    if (existing) {
      this.resolveTurnCompletion(resolvedThreadId, resolvedTurnId, existing.event.params)
      return { finalized: false, reason: 'duplicate', event: existing.event }
    }

    const requestedStatus = String(status || turn?.status || '').trim()
    const terminalStatus = ['completed', 'failed', 'interrupted'].includes(requestedStatus)
      ? requestedStatus
      : 'failed'
    this.cancelImageModelSelections({
      threadId: resolvedThreadId,
      turnId: resolvedTurnId,
      error: `turn_${terminalStatus}`,
    })
    this.cancelVideoModelSelections({
      threadId: resolvedThreadId,
      turnId: resolvedTurnId,
      error: `turn_${terminalStatus}`,
    })
    const completedAt = turn?.completedAt || (synthetic ? this.now() : undefined)
    const terminalTurn = {
      ...turn,
      id: resolvedTurnId,
      status: terminalStatus,
      ...(completedAt ? { completedAt } : {}),
    }
    const event = eventWithThreadTurnContext({
      method: 'turn/completed',
      params: {
        ...params,
        threadId: resolvedThreadId,
        turnId: resolvedTurnId,
        turn: terminalTurn,
        terminalSource: source,
        synthetic: Boolean(synthetic),
      },
    }, resolvedThreadId, resolvedTurnId)
    const createdAt = this.now()

    this.finalizedTurns.set(key, { event, createdAt })
    while (this.finalizedTurns.size > 500) {
      this.finalizedTurns.delete(this.finalizedTurns.keys().next().value)
    }

    const persistenceErrors = []
    try {
      this.recordTurnTimingFromPayload(resolvedThreadId, resolvedTurnId, event.params)
    } catch (error) {
      persistenceErrors.push(`turn timing: ${String(error?.message || error)}`)
    }
    try {
      this.recordThreadTimelineEvent(resolvedThreadId, resolvedTurnId, event, createdAt)
    } catch (error) {
      persistenceErrors.push(`timeline: ${String(error?.message || error)}`)
    }
    this.recordEvent(event)
    this.resolveTurnCompletion(resolvedThreadId, resolvedTurnId, event.params)
    this.retryAttemptsByTurn.delete(key)
    const pendingModelSwitch = this.pendingModelSwitchesByThread.get(resolvedThreadId)
    if (pendingModelSwitch && (!pendingModelSwitch.turnId || pendingModelSwitch.turnId === resolvedTurnId)) {
      if (terminalStatus === 'completed') {
        this.pendingModelSwitchesByThread.delete(resolvedThreadId)
      } else {
        this.pendingModelSwitchesByThread.set(resolvedThreadId, {
          ...pendingModelSwitch,
          turnId: '',
        })
      }
    }
    if (this.isActiveTurn(resolvedThreadId, resolvedTurnId)) delete this.activeTurnsByThread[resolvedThreadId]
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    if (persistenceErrors.length > 0) {
      this.recordEvent({
        method: 'warning',
        params: {
          threadId: resolvedThreadId,
          turnId: resolvedTurnId,
          warning: `Failed to persist terminal state (${persistenceErrors.join('; ')})`,
          source: 'terminal_persistence',
        },
      })
    }
    return { finalized: true, event }
  }

  isTurnBusy(threadId = '') {
    const active = threadId ? this.activeTurnsByThread[threadId] : this.activeTurn
    const children = threadId ? this.subAgentRuntimeSnapshot(threadId).some(agent => !SUB_AGENT_TERMINAL_STATUSES.has(agent.status)) : this.hasAnyRunningSubAgents()
    return Boolean(active || this.recoveryState || children || (!threadId && this.submittingByThread.size) ||
      (this.client && this.expectedClientStops.has(this.client)))
  }

  isActiveTurn(threadId, turnId) {
    const active = threadId ? this.activeTurnsByThread[threadId] : this.activeTurn
    return Boolean(active && (!turnId || active.turnId === turnId))
  }

  waitForTurnCompletion(threadId, turnId, timeoutMs) {
    const key = `${threadId}:${turnId}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.turnCompletionWaiters.delete(key)
        resolve(null)
      }, timeoutMs)
      this.turnCompletionWaiters.set(key, {
        resolve: (payload) => {
          clearTimeout(timer)
          resolve(payload)
        },
      })
    })
  }

  resolveTurnCompletion(threadId, turnId, payload) {
    const key = `${threadId}:${turnId}`
    const waiter = this.turnCompletionWaiters.get(key)
    if (!waiter) return
    this.turnCompletionWaiters.delete(key)
    waiter.resolve(payload)
  }

  recordTurnTimingFromPayload(threadId, turnId, params = {}) {
    const timing = turnTimingFromPayload(turnId, params.turn || {}, this.activeTurnsByThread[threadId], this.now())
    if (!timing) return null
    return this.index.recordTurnTiming(threadId, timing)
  }

  recordThreadTimelineEvent(threadId, turnId, event, createdAt = this.now()) {
    const timelineEvent = persistedTimelineEvent(event, threadId, turnId, createdAt)
    if (!threadId || !timelineEvent) return null
    return this.index.recordThreadEvent(threadId, timelineEvent)
  }

  loadThreadTimelineEvents(threadId) {
    const timelineEvents = this.index.getThreadTimelineEvents(threadId)
    const eventKey = (event) => {
      const params = event?.params || {}
      const item = params.item || {}
      return [
        event?.method || '',
        params.threadId || threadId,
        params.turnId || '',
        params.id == null ? '' : `${typeof params.id}:${params.id}:${event.processGeneration ?? ''}`,
        item.id || item.type || params.terminalSource || '',
        item.agentThreadId || item.agent_thread_id || '',
        item.kind || item.status || params.status || '',
      ].join(':')
    }
    const known = new Set(timelineEvents.map(eventKey))
    for (const event of this.loadCodexSessionMetadata(threadId).timelineEvents) {
      if (known.has(eventKey(event))) continue
      known.add(eventKey(event))
      timelineEvents.push(event)
      this.index.recordThreadEvent(threadId, event)
    }
    const parentTurnByAgentThread = new Map()
    for (const event of timelineEvents) {
      const params = event?.params || {}
      const item = params.item || {}
      if (String(item.type || '').toLowerCase() !== 'subagentactivity') continue
      const agentThreadId = String(item.agentThreadId || item.agent_thread_id || '').trim()
      const parentTurnId = String(params.turnId || params.turn_id || '').trim()
      if (agentThreadId && parentTurnId) parentTurnByAgentThread.set(agentThreadId, parentTurnId)
    }
    for (const filePath of collectAllCodexSessionFiles(getHomeDir(this.userDataDir))) {
      for (const event of subAgentEventsFromChildSession(filePath, threadId, parentTurnByAgentThread)) {
        if (known.has(eventKey(event))) continue
        known.add(eventKey(event))
        timelineEvents.push(event)
        this.index.recordThreadEvent(threadId, event)
      }
    }
    return timelineEvents
      .sort((left, right) => Number(left.createdAt || 0) - Number(right.createdAt || 0))
      .slice(-500)
  }

  codexSessionFiles(threadId) {
    const cached = this.sessionFilesByThread.get(threadId) || []
    if (cached.length > 0 && cached.every((filePath) => fs.existsSync(filePath))) return cached
    const files = collectCodexSessionFiles(getHomeDir(this.userDataDir), threadId)
    this.sessionFilesByThread.set(threadId, files)
    return files
  }

  loadCodexSessionFileMetadata(filePath, threadId) {
    let stat
    try {
      stat = fs.statSync(filePath)
    } catch {
      return metadataFromCodexSessionFile('', threadId)
    }
    const signature = `${stat.size}:${stat.mtimeMs}`
    const cached = this.sessionMetadataByFile.get(filePath)
    if (cached?.signature === signature) return cached.metadata
    const metadata = metadataFromCodexSessionFile(filePath, threadId)
    this.sessionMetadataByFile.set(filePath, { signature, metadata })
    return metadata
  }

  loadCodexSessionMetadata(threadId) {
    return mergeCodexSessionMetadata(
      this.codexSessionFiles(threadId).map((filePath) =>
        this.loadCodexSessionFileMetadata(filePath, threadId)
      )
    )
  }

  enrichRawThreadWithPersistedTurnTiming(rawThread, threadId) {
    const timings = this.index.getThreadTurnTimings(threadId)
    const sessionMetadata = this.loadCodexSessionMetadata(threadId)
    if (sessionMetadata.pendingModelSwitch) {
      this.pendingModelSwitchesByThread.set(threadId, sessionMetadata.pendingModelSwitch)
    }
    const timelineEvents = this.loadThreadTimelineEvents(threadId)
    const nextRawThread = rawThread && typeof rawThread === 'object' ? rawThread : {}
    if (
      !timings.length &&
      !timelineEvents.length &&
      !sessionMetadata.turnTimings.size &&
      !sessionMetadata.itemTimestamps.size &&
      !sessionMetadata.modelSwitches.size
    ) {
      return rawThread
    }
    if (!Array.isArray(nextRawThread.turns)) {
      return timelineEvents.length ? { ...nextRawThread, timelineEvents } : nextRawThread
    }
    const timingByTurnId = new Map(timings.map((timing) => [timing.id, timing]))
    return {
      ...nextRawThread,
      turns: nextRawThread.turns.map((turn) => {
        if (!turn || typeof turn !== 'object') return turn
        const id = String(turn?.id || '').trim()
        const timing = {
          ...(sessionMetadata.turnTimings.get(id) || {}),
          ...(timingByTurnId.get(id) || {}),
        }
        let compactionIndex = 0
        const compactionModelSwitches = sessionMetadata.modelSwitches.get(id) || []
        const items = Array.isArray(turn.items)
          ? turn.items.map((item) => {
            if (!item || typeof item !== 'object') return item
            let nextItem = item
            if (!turnTimestampMs(item.createdAtMs) && !turnTimestampMs(item.createdAt) && !turnTimestampMs(item.timestamp)) {
              const createdAtMs = sessionItemIdentityKeys(item)
                .map((itemId) => sessionMetadata.itemTimestamps.get(sessionItemTimestampKey(id, itemId)))
                .find(Boolean)
              if (createdAtMs) nextItem = { ...nextItem, createdAtMs }
            }
            const modelSwitch = item.type === 'contextCompaction'
              ? compactionModelSwitches[compactionIndex++]
              : null
            return modelSwitch ? { ...nextItem, modelSwitch } : nextItem
          })
          : turn.items
        return {
          ...turn,
          ...(turn?.startedAt || timing.startedAt ? { startedAt: turn?.startedAt || timing.startedAt } : {}),
          ...(turn?.completedAt || timing.completedAt ? { completedAt: turn?.completedAt || timing.completedAt } : {}),
          ...(turnDurationMs(turn?.durationMs) != null || turnDurationMs(timing.durationMs) != null
            ? { durationMs: turnDurationMs(turn?.durationMs) != null ? turn.durationMs : timing.durationMs }
            : {}),
          ...(Array.isArray(turn.items) ? { items } : {}),
        }
      }),
      ...(timelineEvents.length ? { timelineEvents } : {}),
    }
  }

  rebuildSubAgentRuntime(threadId, rawThread = {}) {
    const prefix = `${String(threadId || '').trim()}:`
    const currentAgents = this.subAgentRuntimeSnapshot(threadId)
      .filter((agent) => this.liveSubAgentThreadIds.has(agent.agentId))
    for (const key of this.subAgentsByParentTurn.keys()) {
      if (key.startsWith(prefix)) this.subAgentsByParentTurn.delete(key)
    }
    for (const [agentThreadId, parent] of this.parentTurnBySubAgentThread) {
      if (parent.threadId === threadId) this.parentTurnBySubAgentThread.delete(agentThreadId)
    }
    const ingest = (method, params = {}) => {
      const parentThreadId = eventThreadId(params) || threadId
      const parentTurnId = eventTurnId(params) || (params.childSession
        ? String(rawThread?.turns?.[rawThread.turns.length - 1]?.id || '').trim()
        : '')
      this.updateSubAgentRuntime(parentThreadId, parentTurnId, params, method, false)
    }
    for (const turn of Array.isArray(rawThread?.turns) ? rawThread.turns : []) {
      const turnId = String(turn?.id || turn?.turnId || '').trim()
      for (const item of Array.isArray(turn?.items) ? turn.items : []) {
        ingest('item/completed', { threadId, turnId, item })
      }
    }
    for (const event of Array.isArray(rawThread?.timelineEvents) ? rawThread.timelineEvents : []) {
      ingest(event?.method || '', event?.params || {})
    }
    // Replaying a historical spawn is not evidence of a live task. A fresh
    // app-server does not resume child execution merely by reading a thread.
    for (const [key, agents] of this.subAgentsByParentTurn) {
      if (!key.startsWith(prefix)) continue
      for (const [agentId, agent] of agents) {
        if (!SUB_AGENT_TERMINAL_STATUSES.has(agent.status)) {
          agents.set(agentId, { ...agent, status: 'interrupted' })
        }
      }
    }
    // Live notifications take precedence over incomplete or stale history,
    // including entries omitted from a paginated/partial thread response.
    for (const agent of currentAgents) {
      const key = this.parentTurnKey(agent.parentThreadId, agent.parentTurnId)
      const agents = this.subAgentsByParentTurn.get(key) || new Map()
      agents.set(agent.agentId, agent)
      this.subAgentsByParentTurn.set(key, agents)
      this.parentTurnBySubAgentThread.set(agent.agentId, {
        threadId: agent.parentThreadId, turnId: agent.parentTurnId,
      })
    }
    for (const [key, agents] of this.subAgentsByParentTurn) {
      if (!key.startsWith(prefix) || !agents.size) continue
      this.recordEvent({
        method: 'codex-agent/sub-agent-runtime',
        params: { threadId, turnId: agents.values().next().value.parentTurnId, agents: this.subAgentRuntimeSnapshot(threadId) },
      })
    }
  }

  async recoverFromInterruptedTurn(activeTurn, source) {
    this.finalizeTurn({
      threadId: activeTurn.threadId,
      turnId: activeTurn.turnId,
      status: 'interrupted',
      source,
      synthetic: true,
    })
    await this.stopClient()
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
  }

  async handleDynamicToolCall(params = {}) {
    if (params.tool === CONTEXT_FILE_TOOL) return readContextFile(params.arguments)
    const result = await this.executeDynamicToolCall(params)
    const threadId = String(params.threadId || '')
    if (!threadId) return result
    return externalizeToolResult(result, getThreadAttachmentsDir(this.userDataDir, threadId))
  }

  async readUserText({ threadId, path: filePath } = {}) {
    const id = String(threadId || '')
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !this.index.getThread(id)) throw new Error('找不到原始消息所属会话。')
    const directory = getThreadAttachmentsDir(this.userDataDir, id)
    const target = path.resolve(String(filePath || ''))
    if (path.dirname(target) !== path.resolve(directory) || !/^user-text-[a-f0-9]{64}\.txt$/.test(path.basename(target))) {
      throw new Error('只能读取此会话保存的原始长文字。')
    }
    const realDirectory = await fs.promises.realpath(directory)
    const realTarget = await fs.promises.realpath(target)
    if (path.dirname(realTarget) !== realDirectory || (await fs.promises.lstat(target)).isSymbolicLink()) throw new Error('原始文字路径无效。')
    return { ok: true, text: await fs.promises.readFile(realTarget, 'utf8') }
  }

  async executeDynamicToolCall(params = {}) {
    const toolName = String(params.tool || '').trim()
    if (CONFIGURED_WORKFLOW_TOOLS.includes(toolName)) {
      if (!this.configuredWorkflowToolsEnabled()) throw new Error('指定工作流服务未启用，请检查 ComfyUI 本地工作流 Skill 设置')
      const args = params.arguments || {}
      if (toolName === 'evai_list_configured_workflows') {
        const directory = await this.configuredWorkflowRegistry.list(args)
        return { contentItems: [{ type: 'inputText', text: JSON.stringify(directory) }], success: true }
      }
      if (toolName === 'evai_get_configured_workflow') {
        const model = await this.configuredWorkflowRegistry.get(args.model_id, { workflowId: args.workflow_id, workflowVersion: args.workflow_version })
        return { contentItems: [{ type: 'inputText', text: JSON.stringify(model) }], success: true }
      }
      const threadId = String(params.threadId || '')
      const thread = this.index.getThread(threadId)
      if (!thread?.projectPath) throw new Error('工作流执行缺少有效会话')
      const controller = new AbortController()
      const key = crypto.randomUUID()
      this.configuredWorkflowRuns.set(key, { controller, threadId, turnId: params.turnId })
      const abort = () => controller.abort()
      if (params.signal?.aborted) abort()
      else params.signal?.addEventListener('abort', abort, { once: true })
      try {
        return await this.configuredWorkflowRegistry.run(args, { projectPath: thread.projectPath, threadId, turnId: params.turnId, signal: controller.signal,
          onProgress: (progress) => {
            if (controller.signal.aborted) return
            const labels = { preprocessing: '正在处理工作流输入', queued: '工作流排队中', running: '正在运行工作流', completed: '正在保存生成素材', failed: '工作流执行失败', cancelled: '工作流已取消' }
            const lastAction = labels[progress.status] || '正在运行工作流'
            if (this.isActiveTurn(threadId, params.turnId) && this.activeTurnsByThread[threadId].lastAction !== lastAction) {
              this.activeTurnsByThread[threadId] = { ...this.activeTurnsByThread[threadId], lastAction }
              this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
            }
            this.recordEvent({ method: 'codex-agent/workflow-progress', params: { threadId, turnId: params.turnId, ...progress } })
          } })
      } finally { params.signal?.removeEventListener('abort', abort); this.configuredWorkflowRuns.delete(key) }
    }
    if (toolName === CANVAS_TOOL_NAME) {
      if (typeof this.canvasToolHandler !== 'function') throw new Error('Canvas runtime is unavailable.')
      const thread = this.index.getThread(params.threadId)
      const projectId = canvasProjectForWorkspace(this.userDataDir, thread?.projectPath)
      let args = bindCanvasRequest(params.arguments && typeof params.arguments === 'object' ? params.arguments : {}, projectId)
      if (args.action === 'import_assets') {
        if (!projectId) throw new Error('自动落图需要画布所属会话。')
        args = { ...args, assets: await prepareCanvasAssets(args.assets, thread.projectPath, params.signal) }
        params.signal?.throwIfAborted()
      }
      return this.canvasToolHandler({
        ...params,
        arguments: args,
      })
    }
    if (toolName === 'computer_use') {
      if (!this.computerUse?.orchestrator) throw new Error('Computer Use runtime is unavailable.')
      return executeComputerUseTool(this.computerUse.orchestrator, {
        ...params,
        callId: params.callId || params.toolCallId,
      }, { threadId: params.threadId, turnId: params.turnId, signal: params.signal })
    }
    if (toolName === EVAI_IMAGE_MODEL_REQUEST_TOOL_NAME) {
      return this.handleImageModelRequestTool(params)
    }
    if (toolName === EVAI_VIDEO_MODEL_REQUEST_TOOL_NAME) {
      return this.handleVideoModelRequestTool(params)
    }
    const mapping = this.dynamicMcpToolMap.get(toolName)
    if (!mapping) throw new Error(`Unknown dynamic tool: ${toolName}`)
    let toolArgs = params.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {}
    const isMediaServer = ['evai-imagegen', 'evai_imagegen'].includes(mapping.server)
    const bundledMediaServer = this.bundledMediaServers?.get(mapping.server)
    const isMediaGeneration = isMediaServer && ['evai_generate_image', 'evai_generate_video'].includes(mapping.tool)
    if (isMediaGeneration) {
      const identity = params.callId ? crypto.createHash('sha256').update(JSON.stringify([this.workspaceId, params.threadId, params.turnId, params.callId])).digest('hex') : crypto.randomUUID().replace(/-/g, '')
      toolArgs.task_id = String(toolArgs.task_id || '').trim() || `media_${identity}`
      toolArgs.canvas_id = canvasProjectForWorkspace(this.userDataDir, this.index.getThread(params.threadId)?.projectPath) || ''
    }
    let result
    try {
      if (!this.client) throw new Error('Codex app-server is not running.')
      result = isMediaServer && bundledMediaServer?.args?.[0]
        ? await runBundledMediaTool(bundledMediaServer, mapping.tool, toolArgs, { homeDir: getHomeDir(this.userDataDir), signal: params.signal })
        : await this.client.request('mcpServer/tool/call', {
        threadId: params.threadId,
        server: mapping.server,
        tool: mapping.tool,
        arguments: toolArgs,
      }, isMediaServer ? 210000 : 30 * 60 * 1000, { signal: params.signal })
    } catch (error) {
      if (params.signal?.aborted || error?.name === 'AbortError') throw error
      if (!isMediaServer || !toolArgs.task_id) throw error
      return { success: false, contentItems: [{ type: 'inputText', text: `Media tool transport interrupted: ${error.message}. task_id: ${toolArgs.task_id}. Continue evai_recover_media_task with this original task_id; do not start another generation.` }] }
    }

    return {
      contentItems: dynamicContentItemsFromMcpResult(result),
      success: result?.isError !== true,
    }
  }

  followUpQueueSnapshot(threadId) {
    return { ok: true, ...getQueuedFollowUps(this.userDataDir, threadId) }
  }

  recordFollowUpQueueEvent(threadId) {
    return this.recordEvent({
      method: 'codex-agent/queued-follow-ups',
      params: this.followUpQueueSnapshot(threadId),
    })
  }

  listFollowUpQueue({ threadId } = {}) {
    return this.followUpQueueSnapshot(threadId)
  }

  setFollowUpQueueMode({ mode, threadId = '' } = {}) {
    const state = setFollowUpQueueMode(this.userDataDir, mode)
    if (threadId) this.recordFollowUpQueueEvent(threadId)
    return { ok: true, mode: state.mode }
  }

  enqueueFollowUp(payload = {}, { allowIdle = false } = {}) {
    const threadId = String(payload.threadId || '').trim()
    const active = this.activeTurnsByThread[threadId]?.threadId === threadId ? this.activeTurnsByThread[threadId] : null
    if ((!active || active.status !== 'running' || this.recoveryState) && !allowIdle) {
      return {
        ok: false,
        code: 'no_active_turn',
        error: '当前任务已经结束，请重新发送。',
      }
    }
    const id = String(payload.queueId || '').trim() || crypto.randomUUID()
    const existingItem = getQueuedFollowUps(this.userDataDir, threadId).items
      .find((item) => item.id === id)
    if (existingItem) {
      return {
        ok: true,
        queued: true,
        item: existingItem,
        queue: this.followUpQueueSnapshot(threadId),
      }
    }
    const sourceImages = Array.isArray(payload.imagePaths) ? payload.imagePaths : []
    const imagePaths = copyImagesForThread({
      userDataDir: this.userDataDir,
      threadId,
      imagePaths: sourceImages,
    })
    if (imagePaths.length !== sourceImages.length) {
      throw new Error('排队消息中的图片附件已不可用，请重新添加。')
    }
    const { item } = enqueueQueuedFollowUp(this.userDataDir, {
      id,
      threadId,
      createdAt: this.now(),
      payload: { ...payload, threadId, imagePaths },
    })
    const queue = this.followUpQueueSnapshot(threadId)
    this.recordFollowUpQueueEvent(threadId)
    return { ok: true, queued: true, item, queue }
  }

  async submitFollowUp({ behavior = '', ...payload } = {}) {
    const threadId = String(payload.threadId || '').trim()
    const active = this.activeTurnsByThread[threadId]?.threadId === threadId ? this.activeTurnsByThread[threadId] : null
    const snapshot = getQueuedFollowUps(this.userDataDir, threadId)
    if (!active && snapshot.items.length > 0) {
      const queued = this.enqueueFollowUp(payload, { allowIdle: true })
      this.scheduleQueuedFollowUp(threadId)
      return queued
    }
    if (!active) return this.sendTurn(payload)
    const mode = snapshot.mode
    const action = ['queue', 'steer'].includes(behavior) ? behavior : mode
    if (action === 'queue') return this.enqueueFollowUp(payload)
    return this.sendTurn({
      ...payload,
      clientUserMessageId: payload.clientUserMessageId || (
        payload.queueId ? `evai-follow-up:${payload.queueId}` : ''
      ),
      model: '',
      modelProvider: '',
      reasoningEffort: '',
    })
  }

  updateFollowUp({ threadId, queueId, ...patch } = {}) {
    this.assertFollowUpMutable(threadId, queueId)
    const { item } = updateQueuedFollowUp(this.userDataDir, threadId, queueId, patch)
    if (!item) throw new Error('排队消息不存在。')
    this.recordFollowUpQueueEvent(threadId)
    return { ok: true, item, queue: this.followUpQueueSnapshot(threadId) }
  }

  removeFollowUp({ threadId, queueId } = {}) {
    this.assertFollowUpMutable(threadId, queueId)
    const before = getQueuedFollowUps(this.userDataDir, threadId)
    const { item } = removeQueuedFollowUp(this.userDataDir, threadId, queueId)
    if (
      item &&
      before.pausedReason === 'queue_item_failed' &&
      before.items[0]?.id === item.id
    ) {
      resumeQueuedFollowUps(this.userDataDir, threadId)
      this.scheduleQueuedFollowUp(threadId)
    }
    this.recordFollowUpQueueEvent(threadId)
    return { ok: true, item, queue: this.followUpQueueSnapshot(threadId) }
  }

  reorderFollowUps({ threadId, queueIds } = {}) {
    const snapshot = getQueuedFollowUps(this.userDataDir, threadId)
    if (this.followUpDispatchLocks.has(String(threadId || '').trim())) {
      throw new Error('队首消息正在发送，暂时不能排序。')
    }
    if (
      snapshot.pausedReason === 'queue_item_failed' &&
      snapshot.items[0]?.pausedReason &&
      queueIds?.[0] !== snapshot.items[0].id
    ) {
      throw new Error('请先重试或删除失败的队首消息。')
    }
    reorderQueuedFollowUps(this.userDataDir, threadId, queueIds)
    this.recordFollowUpQueueEvent(threadId)
    return this.followUpQueueSnapshot(threadId)
  }

  async steerQueuedFollowUp({ threadId, queueId } = {}) {
    const lockKey = `${String(threadId || '').trim()}:${String(queueId || '').trim()}`
    this.assertFollowUpMutable(threadId, queueId, { ignoreItemLock: true })
    if (this.followUpItemLocks.has(lockKey)) {
      return { ok: false, code: 'queue_item_busy', error: '这条消息正在提交。' }
    }
    const item = getQueuedFollowUps(this.userDataDir, threadId).items
      .find((entry) => entry.id === String(queueId || '').trim())
    if (!item) throw new Error('排队消息不存在。')
    this.followUpItemLocks.add(lockKey)
    try {
      const result = await this.steerTurn({
        ...item.payload,
        threadId,
        clientUserMessageId: `evai-queued-follow-up:${item.id}`,
        model: '',
        modelProvider: '',
        reasoningEffort: '',
      })
      if (!result.ok || !result.steered) {
        return {
          ...result,
          ok: false,
          error: result.error || '当前任务已结束，无法引导。',
        }
      }
      removeQueuedFollowUp(this.userDataDir, threadId, item.id)
      this.recordFollowUpQueueEvent(threadId)
      return { ...result, queue: this.followUpQueueSnapshot(threadId) }
    } finally {
      this.followUpItemLocks.delete(lockKey)
      const queuedItemStillExists = getQueuedFollowUps(this.userDataDir, threadId).items
        .some((entry) => entry.id === item.id)
      if (queuedItemStillExists) this.scheduleQueuedFollowUp(threadId)
    }
  }

  resumeFollowUpQueue({ threadId } = {}) {
    const snapshot = getQueuedFollowUps(this.userDataDir, threadId)
    const head = snapshot.items[0]
    if (
      head?.pausedReason &&
      (head.pausedReason !== 'sending' || !this.followUpDispatchLocks.has(String(threadId || '').trim()))
    ) {
      updateQueuedFollowUp(this.userDataDir, threadId, head.id, { pausedReason: '' })
    }
    resumeQueuedFollowUps(this.userDataDir, threadId)
    this.recordFollowUpQueueEvent(threadId)
    this.scheduleQueuedFollowUp(threadId)
    return this.followUpQueueSnapshot(threadId)
  }

  pauseFollowUpQueue(threadId, reason) {
    const snapshot = getQueuedFollowUps(this.userDataDir, threadId)
    if (snapshot.items.length === 0) return snapshot
    pauseQueuedFollowUps(this.userDataDir, threadId, reason)
    this.recordFollowUpQueueEvent(threadId)
    return getQueuedFollowUps(this.userDataDir, threadId)
  }

  assertFollowUpMutable(threadId, queueId, { ignoreItemLock = false } = {}) {
    const id = String(threadId || '').trim()
    const itemLockKey = `${id}:${String(queueId || '').trim()}`
    if (!ignoreItemLock && this.followUpItemLocks.has(itemLockKey)) {
      throw new Error('这条消息正在发送。')
    }
    if (!this.followUpDispatchLocks.has(id)) return
    const head = getQueuedFollowUps(this.userDataDir, id).items[0]
    if (head?.id === String(queueId || '').trim()) {
      throw new Error('这条消息正在发送。')
    }
  }

  scheduleQueuedFollowUp(threadId) {
    void Promise.resolve()
      .then(() => this.dispatchQueuedFollowUp(threadId))
      .catch((error) => {
        this.pauseFollowUpQueue(threadId, String(error?.message || error))
      })
  }

  async dispatchQueuedFollowUp(threadId) {
    const id = String(threadId || '').trim()
    if (!id || this.followUpDispatchLocks.has(id)) return false
    if (this.isTurnBusy(id)) return false
    const snapshot = getQueuedFollowUps(this.userDataDir, id)
    const item = snapshot.items[0]
    if (!item || snapshot.pausedReason) return false
    const itemLockKey = `${id}:${item.id}`
    if (this.followUpItemLocks.has(itemLockKey)) return false
    this.followUpDispatchLocks.add(id)
    this.followUpItemLocks.add(itemLockKey)
    try {
      updateQueuedFollowUp(this.userDataDir, id, item.id, { pausedReason: 'sending' })
      this.recordFollowUpQueueEvent(id)
      const result = await this.sendTurn({
        ...item.payload,
        threadId: id,
        clientUserMessageId: `evai-queued-follow-up:${item.id}`,
      }, { queueDispatch: true })
      if (!result?.ok) throw new Error(result?.error || '排队消息发送失败。')
      if (result.queued) {
        updateQueuedFollowUp(this.userDataDir, id, item.id, { pausedReason: '' })
        this.recordFollowUpQueueEvent(id)
        return false
      }
      removeQueuedFollowUp(this.userDataDir, id, item.id)
      this.recordFollowUpQueueEvent(id)
      return true
    } catch (error) {
      updateQueuedFollowUp(this.userDataDir, id, item.id, {
        pausedReason: String(error?.message || error),
      })
      this.pauseFollowUpQueue(id, 'queue_item_failed')
      return false
    } finally {
      this.followUpDispatchLocks.delete(id)
      this.followUpItemLocks.delete(itemLockKey)
    }
  }

  configuredWorkflowToolsEnabled(capabilities = this.getEffectiveCapabilities()) {
    return Boolean(this.configuredWorkflowRegistry) && !(capabilities.skills || []).some(skill => skill.enabled === false &&
      (skill.name === 'comfyui-workflows' || this.bundledSkillsRoot && skill.path && isPathWithin(skill.path, path.join(this.bundledSkillsRoot, 'comfyui-workflows'))))
  }

  configuredModels(outputType) {
    const models = this.configuredWorkflowRegistry?.models(outputType) || []
    const reason = !this.configuredWorkflowToolsEnabled() ? 'ComfyUI 本地工作流 Skill 已关闭' : this.configuredWorkflowCatalogError
    return reason ? models.map(model => ({ ...model, available: false, comfyuiAvailable: false, disabledReason: reason, comfyuiUnavailableReason: reason })) : models
  }

  imageCatalog() {
    return imageGenerationCatalog(this.configuredModels('image'))
  }

  videoCatalog() {
    return [...this.configuredModels('video'), ...readVideoModelCatalog().filter(model => !model.local && model.id !== 'comfyui-minimax-h3')]
  }

  async refreshConfiguredWorkflowCatalog() {
    if (!this.configuredWorkflowRegistry) return
    if (this.configuredWorkflowCatalogRefresh) return this.configuredWorkflowCatalogRefresh
    const refresh = this.operationDiagnostics.measure('workflow-catalog-refresh', async () => {
      try {
        await this.configuredWorkflowRegistry.refresh()
        this.configuredWorkflowCatalogError = ''
        this.configuredWorkflowCatalogLoaded = true
      } catch (error) {
        this.configuredWorkflowCatalogError = String(error?.message || error)
        throw error
      }
    }).catch(() => undefined)
    this.configuredWorkflowCatalogRefresh = refresh
    try { await refresh }
    finally { if (this.configuredWorkflowCatalogRefresh === refresh) this.configuredWorkflowCatalogRefresh = null }
  }

  async imageModelSettingsAsync() {
    await this.refreshConfiguredWorkflowCatalog()
    return this.imageModelSettings()
  }

  imageModelPreferenceState() {
    const catalog = this.imageCatalog()
    const state = readImageModelPreferences(this.userDataDir)
    const preference = state.preference.mode === 'fixed' &&
      !imageModelById(state.preference.modelId, catalog) &&
      (!state.preference.modelId.startsWith('comfyui-workflow:') || this.configuredWorkflowCatalogLoaded && !this.configuredWorkflowCatalogError)
      ? setImageModelPreference(this.userDataDir, { mode: 'unset' }).preference
      : state.preference
    return { preference, catalog, requests: state.requests }
  }

  imageModelSettings() {
    const { preference, catalog, requests } = this.imageModelPreferenceState()
    return {
      ok: true,
      preference,
      catalog,
      pendingRequests: requests.filter((request) => request.status === 'pending'),
      ...(this.configuredWorkflowCatalogError ? { workflowCatalogError: this.configuredWorkflowCatalogError } : {}),
    }
  }

  setImageModelPreference(payload = {}) {
    const catalog = this.imageCatalog()
    const mode = String(payload.mode || '').trim()
    const modelId = String(payload.modelId || '').trim()
    if (!['unset', 'auto', 'fixed'].includes(mode)) {
      throw new Error('图片模型偏好格式不正确。')
    }
    const model = mode === 'fixed' ? imageModelById(modelId, catalog) : null
    if (mode === 'fixed' && !model) {
      throw new Error('所选图片模型当前不可用。')
    }
    let parameters
    if (mode === 'auto') {
      if (payload.parameters) {
        const validation = validateAutoImageModelParameters(catalog, payload.parameters)
        if (!validation.compatible) throw new Error(`默认参数不可用：${validation.reasons.join('；')}`)
      }
      parameters = autoImageModelParameters(catalog, payload.parameters)
    } else if (isConfiguredWorkflow(model)) {
      if (model.available === false || model.comfyuiAvailable === false) throw new Error(model.disabledReason || model.comfyuiUnavailableReason || '工作流不可用')
      parameters = { aspectRatio: '', resolution: '' }
    } else if (model) {
      if (payload.parameters) {
        const validation = validateImageModelParameters(model, payload.parameters)
        if (!validation.compatible) throw new Error(`默认参数不可用：${validation.reasons.join('；')}`)
      }
      parameters = imageModelParameters(model, payload.parameters)
    }
    const state = setImageModelPreference(this.userDataDir, {
      mode,
      modelId,
      ...(parameters ? { parameters } : {}),
    })
    return { ok: true, preference: state.preference, catalog }
  }

  imageSelectionParameters(selection, parameters, requirements = {}, catalog = this.imageCatalog()) {
    const validateExplicit = (options, value = {}) => {
      const aspectRatio = String(value.aspectRatio || '').trim().toLowerCase()
      const resolution = String(value.resolution || '').trim().toLowerCase()
      const reasons = []
      if (aspectRatio && !options.aspectRatios.includes(aspectRatio)) {
        reasons.push(`不支持 ${aspectRatio} 画面比例`)
      }
      if (resolution && !options.resolutions.includes(resolution)) {
        reasons.push(`不支持 ${resolution.toUpperCase()} 分辨率`)
      }
      if (reasons.length > 0) throw new Error(`所选图片参数不可用：${reasons.join('；')}`)
    }
    const configured = catalog.find(model => model.id === selection && isConfiguredWorkflow(model))
    if (configured) {
      const reasons = configuredWorkflowRequirementReasons(configured, requirements)
      if (reasons.length) throw new Error(reasons.join('；'))
      const roles = Object.values(configured.workflow.agent.parameterRoles)
      if (requirements.exactSize && !(roles.includes('width') && roles.includes('height'))) throw new Error('工作流未配置宽高参数')
      const capacity = roles.filter(role => role === 'reference_image').length
      if (requirements.imageCount > capacity) throw new Error(`工作流最多接收 ${capacity} 张参考图片`)
      return { aspectRatio: '', resolution: '' }
    }
    if (selection === 'auto') {
      catalog = catalog.filter(model => !model.local && !isConfiguredWorkflow(model) && model.enabled !== false && model.available !== false)
      if (catalog.length === 0) throw new Error('所选图片参数不可用：暂无可用图片模型')
      if (requirements.exactSize && !catalog.some((model) => model.capabilities?.includes('exact-size'))) {
        throw new Error('所选图片参数不可用：暂无支持精确像素尺寸的模型')
      }
      const options = autoImageModelParameterOptions(catalog)
      validateExplicit(options, parameters)
      validateExplicit(options, requirements)
      const normalized = autoImageModelParameters(catalog, parameters, requirements)
      const validation = validateAutoImageModelParameters(catalog, normalized)
      if (!validation.compatible) throw new Error(`所选图片参数不可用：${validation.reasons.join('；')}`)
      return normalized
    }
    const model = imageModelById(selection, catalog)
    if (!model) throw new Error(`所选图片模型当前不可用：${selection}`)
    if (requirements.exactSize && !model.capabilities?.includes('exact-size')) {
      throw new Error(`所选图片参数不可用：${model.displayName || model.id} 不支持精确像素尺寸`)
    }
    const options = imageModelParameterOptions(model, {
      aspectRatio: requirements.aspectRatio || parameters?.aspectRatio,
      resolution: requirements.resolution || parameters?.resolution,
    })
    validateExplicit(imageModelParameterOptions(model, parameters), parameters)
    validateExplicit(options, requirements)
    const normalized = imageModelParameters(model, parameters, requirements)
    const validation = validateImageModelParameters(model, normalized)
    if (!validation.compatible) throw new Error(`所选图片参数不可用：${validation.reasons.join('；')}`)
    return normalized
  }

  imageModelToolResult(selection, parameters, extra = {}, requirements = {}) {
    const configured = this.imageCatalog().find(model => model.id === selection && isConfiguredWorkflow(model))
    if (configured) {
      this.imageSelectionParameters(selection, parameters, requirements)
      return { contentItems: [{ type: 'inputText', text: JSON.stringify({ status: 'selected', mode: 'fixed', model: selection, route: 'configured_workflow', workflow: configured.workflow, requirements, tool: 'evai_run_configured_workflow', ...extra }) }], success: true }
    }
    const mode = selection === 'auto' ? 'auto' : 'fixed'
    const normalized = this.imageSelectionParameters(selection, parameters, requirements)
    const selectedModel = this.imageCatalog().find(model => model.id === selection)
    const dynamicSize = selectedModel && !selectedModel.aspectRatios?.includes(normalized.aspectRatio)
      ? dynamicImageSize(selectedModel, normalized.aspectRatio, normalized.resolution) : ''
    return {
      contentItems: [{
        type: 'inputText',
        text: JSON.stringify({
          status: 'selected',
          mode,
          model: mode === 'fixed' ? selection : '',
          route: 'official',
          defaults: {
            aspect_ratio: normalized.aspectRatio,
            resolution: normalized.resolution,
            ...(dynamicSize ? { size: dynamicSize } : {}),
          },
          ...extra,
        }),
      }],
      success: true,
    }
  }

  async handleImageModelRequestTool(params = {}) {
    if (this.configuredWorkflowRegistry) await this.refreshConfiguredWorkflowCatalog()
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    const threadId = String(params.threadId || '').trim()
    const turnId = String(params.turnId || this.activeTurnsByThread[threadId]?.turnId || '').trim()
    if (!threadId) throw new Error('图片模型选择缺少 threadId。')

    const { preference, catalog, requests } = this.imageModelPreferenceState()
    const requirements = {
      exactSize: args.requires_exact_size === true,
      imageCount: nonNegativeInteger(args.image_count),
      aspectRatio: String(args.aspect_ratio || '').trim().toLowerCase(),
      resolution: String(args.resolution || '').trim().toLowerCase(),
      summary: String(args.requirement_summary || '').trim(),
    }
    const requestedModel = String(args.requested_model || '').trim()
    if (requestedModel) {
      if (requestedModel !== 'auto' &&
        !imageModelById(requestedModel, catalog)) {
        throw new Error(`所选图片模型当前不可用：${requestedModel}`)
      }
      return this.imageModelToolResult(requestedModel, undefined, {
        remembered: false,
        source: 'explicit_user_request',
      }, requirements)
    }

    const existingPending = requests.find((request) => (
      request.status === 'pending' &&
      request.threadId === threadId &&
      (!turnId || !request.turnId || request.turnId === turnId)
    ))
    if (existingPending) {
      const waiter = this.imageModelSelectionWaiters.get(existingPending.requestId)
      if (waiter) return waiter.promise
    }

    const forceChange = String(args.reason || '') === 'change'
    let reason = forceChange ? 'change' : 'first_use'
    if (preference.mode !== 'unset') {
      const savedSelection = preference.mode === 'auto' ? 'auto' : preference.modelId
      if (forceChange) {
        requirements.currentModelId = savedSelection
      } else {
        try {
          return this.imageModelToolResult(savedSelection, preference.parameters, {
            remembered: true,
            source: 'saved_preference',
          }, requirements)
        } catch (error) {
          reason = 'capability_conflict'
          requirements.currentModelId = savedSelection
          requirements.conflictReasons = [error instanceof Error ? error.message : String(error)]
          requirements.suggestedModelId = catalog.find((model) => {
            try {
              this.imageSelectionParameters(model.id, undefined, requirements, catalog)
              return true
            } catch {
              return false
            }
          })?.id || ''
        }
      }
    }

    return this.requestImageModelSelection({ threadId, turnId, reason, requirements, catalog })
  }

  requestImageModelSelection({ threadId, turnId, reason, requirements, catalog }) {
    const request = {
      requestId: crypto.randomUUID(),
      threadId,
      turnId,
      reason,
      requirements,
      status: 'pending',
      step: 'model',
      createdAt: this.now(),
    }
    upsertImageModelRequest(this.userDataDir, request)
    this.recordImageModelSelectionEvent(request, catalog)
    if (this.activeTurnsByThread[threadId]) {
      this.activeTurnsByThread[threadId] = { ...this.activeTurnsByThread[threadId], lastAction: '等待选择图片模型' }
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    }

    let resolveWaiter
    const promise = new Promise((resolve) => {
      resolveWaiter = resolve
    })
    this.imageModelSelectionWaiters.set(request.requestId, {
      request,
      promise,
      resolve: resolveWaiter,
    })
    return promise
  }

  recordImageModelSelectionEvent(request, catalog = this.imageCatalog()) {
    const completed = request.status !== 'pending'
    const event = {
      method: completed ? 'item/completed' : 'item/started',
      params: {
        threadId: request.threadId,
        turnId: request.turnId,
        item: {
          id: `evai-image-model-selection:${request.requestId}`,
          type: 'imageModelSelection',
          requestId: request.requestId,
          reason: request.reason,
          status: request.status,
          step: request.step,
          requirements: request.requirements,
          selection: request.selection,
          parameters: request.parameters,
          remember: request.remember,
          error: request.error,
          catalog,
        },
      },
    }
    this.recordThreadTimelineEvent(
      request.threadId,
      request.turnId,
      event,
      completed ? request.resolvedAt || this.now() : request.createdAt
    )
    this.recordEvent(event)
  }

  resolveImageModelSelection(payload = {}) {
    const requestId = String(payload.requestId || '').trim()
    const selection = String(payload.modelId || '').trim()
    const remember = payload.remember === true
    const waiter = this.imageModelSelectionWaiters.get(requestId)
    const state = readImageModelPreferences(this.userDataDir)
    const existing = state.requests.find((request) => request.requestId === requestId)
    if (!existing) throw new Error('图片模型选择请求不存在或已过期。')
    if (existing.status !== 'pending') return { ok: true, request: existing }

    const catalog = this.imageCatalog()
    if (selection !== 'auto' &&
      !imageModelById(selection, catalog)) {
      throw new Error('所选图片模型当前不可用。')
    }
    if (!waiter) throw new Error('图片模型选择请求已失效，请重新发起生成。')
    const parameters = this.imageSelectionParameters(
      selection,
      payload.parameters,
      existing.requirements,
      catalog
    )

    if (remember) {
      setImageModelPreference(this.userDataDir, selection === 'auto'
        ? { mode: 'auto', parameters }
        : { mode: 'fixed', modelId: selection, parameters })
    }
    const resolved = resolveImageModelRequest(this.userDataDir, requestId, {
      selection,
      parameters,
      remember,
      status: 'resolved',
      resolvedAt: this.now(),
    }).request
    if (!resolved) return { ok: true, request: existing }

    this.imageModelSelectionWaiters.delete(requestId)
    this.recordImageModelSelectionEvent(resolved, catalog)
    waiter.resolve(this.imageModelToolResult(selection, parameters, {
      remembered: remember,
      source: 'user_selection',
    }, existing.requirements))
    if (this.activeTurnsByThread[resolved.threadId]?.threadId === resolved.threadId) {
      this.activeTurnsByThread[resolved.threadId] = { ...this.activeTurnsByThread[resolved.threadId], lastAction: '正在继续生成' }
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    }
    return { ok: true, request: resolved, preference: this.imageModelPreferenceState().preference }
  }

  updateImageModelSelection(payload = {}) {
    const requestId = String(payload.requestId || '').trim()
    const selection = String(payload.modelId || '').trim()
    const step = payload.step === 'parameters' ? 'parameters' : 'model'
    const state = readImageModelPreferences(this.userDataDir)
    const existing = state.requests.find((request) => request.requestId === requestId)
    if (!existing) throw new Error('图片模型选择请求不存在或已过期。')
    if (existing.status !== 'pending') return { ok: true, request: existing }

    const catalog = this.imageCatalog()
    if (selection !== 'auto' &&
      !imageModelById(selection, catalog)) {
      throw new Error('所选图片模型当前不可用。')
    }
    const parameters = this.imageSelectionParameters(
      selection,
      payload.parameters,
      existing.requirements,
      catalog
    )
    const updated = updateImageModelRequest(this.userDataDir, requestId, {
      step,
      selection,
      parameters,
    }).request
    if (!updated) return { ok: true, request: existing }
    this.recordImageModelSelectionEvent(updated, catalog)
    return { ok: true, request: updated }
  }

  cancelImageModelSelection(payload = {}) {
    const requestId = String(payload.requestId || '').trim()
    const waiter = this.imageModelSelectionWaiters.get(requestId)
    const state = readImageModelPreferences(this.userDataDir)
    const existing = state.requests.find((request) => request.requestId === requestId)
    if (!existing) return { ok: true }
    if (existing.status !== 'pending') return { ok: true, request: existing }
    const resolved = resolveImageModelRequest(this.userDataDir, requestId, {
      status: 'cancelled',
      error: String(payload.error || 'user_cancelled'),
      resolvedAt: this.now(),
    }).request
    if (!resolved) return { ok: true }
    this.imageModelSelectionWaiters.delete(requestId)
    this.recordImageModelSelectionEvent(resolved)
    waiter?.resolve({
      contentItems: [{
        type: 'inputText',
        text: JSON.stringify({ status: 'cancelled', reason: resolved.error }),
      }],
      success: true,
    })
    return { ok: true, request: resolved }
  }

  cancelImageModelSelections({ threadId = '', turnId = '', error = 'turn_cancelled' } = {}) {
    const state = readImageModelPreferences(this.userDataDir)
    const pending = state.requests.filter((request) => (
      request.status === 'pending' &&
      (!threadId || request.threadId === threadId) &&
      (!turnId || !request.turnId || request.turnId === turnId)
    ))
    for (const request of pending) {
      this.cancelImageModelSelection({ requestId: request.requestId, error })
    }
  }

  videoModelPreferenceState() {
    const catalog = this.videoCatalog()
    const state = readVideoModelPreferences(this.userDataDir)
    const preference = state.preference.mode === 'fixed' && !videoModelById(state.preference.modelId, catalog) &&
      (!state.preference.modelId.startsWith('comfyui-workflow:') || this.configuredWorkflowCatalogLoaded && !this.configuredWorkflowCatalogError)
      ? setVideoModelPreference(this.userDataDir, { mode: 'unset' }).preference
      : state.preference
    return { preference, catalog, requests: state.requests }
  }

  videoModelSettings() {
    const { preference, catalog, requests } = this.videoModelPreferenceState()
    return {
      ok: true,
      preference,
      catalog,
      pendingRequests: requests
        .filter((request) => request.status === 'pending')
        .map((request) => ({
          ...request,
          catalog: videoCatalogWithCompatibility(catalog, request.requirements),
        })),
    }
  }

  async videoModelSettingsAsync() {
    await this.refreshConfiguredWorkflowCatalog()
    return this.videoModelSettings()
  }

  setVideoModelPreference(payload = {}) {
    const catalog = this.videoCatalog()
    const mode = String(payload.mode || '').trim()
    const modelId = String(payload.modelId || '').trim()
    if (!['unset', 'fixed'].includes(mode)) throw new Error('视频模型偏好格式不正确。')
    const model = mode === 'fixed' ? videoModelById(modelId, catalog) : null
    if (mode === 'fixed' && !model) {
      throw new Error('所选视频模型当前不可用。')
    }
    if (isConfiguredWorkflow(model) && (model.available === false || model.comfyuiAvailable === false)) throw new Error(model.disabledReason || model.comfyuiUnavailableReason || '工作流不可用')
    if (model && !isConfiguredWorkflow(model) && payload.parameters) {
      const validation = validateVideoModelParameters(model, payload.parameters)
      if (!validation.compatible) throw new Error(`默认参数不可用：${validation.reasons.join('；')}`)
    }
    const preference = model
      ? { mode, modelId, parameters: isConfiguredWorkflow(model) ? { aspectRatio: '', resolution: '', duration: 0 } : videoModelParameters(model, payload.parameters) }
      : { mode: 'unset', modelId: '' }
    const state = setVideoModelPreference(this.userDataDir, preference)
    return { ok: true, preference: state.preference, catalog }
  }

  videoModelToolResult(modelId, requirements = {}, extra = {}) {
    const model = videoModelById(modelId, this.videoCatalog())
    if (!model) throw new Error(`所选视频模型当前不可用：${modelId}`)
    if (isConfiguredWorkflow(model)) {
      const compatibility = videoModelAvailabilityCompatibility(model, requirements)
      if (!compatibility.compatible) throw new Error(compatibility.reasons.join('；'))
      return { contentItems: [{ type: 'inputText', text: JSON.stringify({ status: 'selected', mode: 'fixed', model: modelId, route: 'configured_workflow', workflow: model.workflow, requirements, tool: 'evai_run_configured_workflow', ...extra }) }], success: true }
    }
    const { parameters, ...metadata } = extra
    return {
      contentItems: [{
        type: 'inputText',
        text: JSON.stringify({
          status: 'selected',
          mode: 'fixed',
          model: model.id,
          route: 'official',
          defaults: videoModelParameters(model, parameters, requirements),
          capabilities: model.capabilities || [],
          ...metadata,
        }),
      }],
      success: true,
    }
  }

  async handleVideoModelRequestTool(params = {}) {
    if (this.configuredWorkflowRegistry) await this.refreshConfiguredWorkflowCatalog()
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    const threadId = String(params.threadId || '').trim()
    const turnId = String(params.turnId || this.activeTurnsByThread[threadId]?.turnId || '').trim()
    if (!threadId) throw new Error('视频模型选择缺少 threadId。')

    const { preference, catalog, requests } = this.videoModelPreferenceState()
    const forceChange = String(args.reason || '') === 'change'
    const requirements = videoRequirementsFromArgs(
      args,
      forceChange && !hasVideoGenerationRequirements(args)
    )
    const requestedModel = String(args.requested_model || '').trim()
    if (requestedModel) {
      const model = videoModelById(requestedModel, catalog)
      if (!model) throw new Error(`所选视频模型当前不可用：${requestedModel}`)
      const compatibility = requirements.selectionOnly && !isConfiguredWorkflow(model) && model.comfyuiAvailable !== false
        ? { compatible: true, reasons: [] }
        : videoModelAvailabilityCompatibility(model, requirements)
      if (!compatibility.compatible) {
        throw new Error(`${model.displayName || model.id} 与当前需求不兼容：${compatibility.reasons.join('；')}`)
      }
      return this.videoModelToolResult(model.id, requirements, {
        remembered: false,
        source: 'explicit_user_request',
      })
    }

    const existingPending = requests.find((request) => (
      request.status === 'pending' &&
      request.threadId === threadId &&
      (!turnId || !request.turnId || request.turnId === turnId)
    ))
    if (existingPending) {
      const waiter = this.videoModelSelectionWaiters.get(existingPending.requestId)
      if (waiter) return waiter.promise
    }

    let reason = forceChange ? 'change' : 'first_use'
    if (preference.mode === 'fixed') requirements.currentModelId = preference.modelId
    if (!forceChange && preference.mode === 'fixed') {
      const model = videoModelById(preference.modelId, catalog)
      const compatibility = videoModelAvailabilityCompatibility(model, requirements)
      if (compatibility.compatible) {
        return this.videoModelToolResult(model.id, requirements, {
          parameters: preference.parameters,
          remembered: true,
          source: 'saved_preference',
        })
      }
      reason = 'capability_conflict'
      requirements.conflictReasons = compatibility.reasons
    }

    return this.requestVideoModelSelection({ threadId, turnId, reason, requirements, catalog })
  }

  requestVideoModelSelection({ threadId, turnId, reason, requirements, catalog }) {
    const request = {
      requestId: crypto.randomUUID(),
      threadId,
      turnId,
      reason,
      requirements,
      status: 'pending',
      step: 'model',
      createdAt: this.now(),
    }
    upsertVideoModelRequest(this.userDataDir, request)
    this.recordVideoModelSelectionEvent(request, catalog)
    if (this.activeTurnsByThread[threadId]) {
      this.activeTurnsByThread[threadId] = { ...this.activeTurnsByThread[threadId], lastAction: '等待选择视频模型' }
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    }

    let resolveWaiter
    const promise = new Promise((resolve) => {
      resolveWaiter = resolve
    })
    this.videoModelSelectionWaiters.set(request.requestId, {
      request,
      promise,
      resolve: resolveWaiter,
    })
    return promise
  }

  recordVideoModelSelectionEvent(request, catalog = this.videoCatalog()) {
    const completed = request.status !== 'pending'
    const event = {
      method: completed ? 'item/completed' : 'item/started',
      params: {
        threadId: request.threadId,
        turnId: request.turnId,
        item: {
          id: `evai-video-model-selection:${request.requestId}`,
          type: 'videoModelSelection',
          requestId: request.requestId,
          reason: request.reason,
          status: request.status,
          step: request.step,
          requirements: request.requirements,
          selection: request.selection,
          parameters: request.parameters,
          remember: request.remember,
          error: request.error,
          catalog: videoCatalogWithCompatibility(catalog, request.requirements),
        },
      },
    }
    this.recordThreadTimelineEvent(
      request.threadId,
      request.turnId,
      event,
      completed ? request.resolvedAt || this.now() : request.createdAt
    )
    this.recordEvent(event)
  }

  resolveVideoModelSelection(payload = {}) {
    const requestId = String(payload.requestId || '').trim()
    const selection = String(payload.modelId || '').trim()
    const remember = payload.remember === true
    const waiter = this.videoModelSelectionWaiters.get(requestId)
    const state = readVideoModelPreferences(this.userDataDir)
    const existing = state.requests.find((request) => request.requestId === requestId)
    if (!existing) throw new Error('视频模型选择请求不存在或已过期。')
    if (existing.status !== 'pending') return { ok: true, request: existing }

    const catalog = this.videoCatalog()
    const model = videoModelById(selection, catalog)
    if (!model) throw new Error('所选视频模型当前不可用。')
    const compatibility = existing.requirements?.selectionOnly && !isConfiguredWorkflow(model) && model.comfyuiAvailable !== false
      ? { compatible: true, reasons: [] }
      : videoModelAvailabilityCompatibility(model, existing.requirements)
    if (!compatibility.compatible) {
      throw new Error(`${model.displayName || model.id} 与当前需求不兼容：${compatibility.reasons.join('；')}`)
    }
    if (!waiter) throw new Error('视频模型选择请求已失效，请重新发起生成。')

    const parameters = payload.parameters
      ? {
        aspectRatio: String(payload.parameters.aspectRatio || '').trim().toLowerCase(),
        resolution: String(payload.parameters.resolution || '').trim().toLowerCase(),
        duration: nonNegativeInteger(payload.parameters.duration),
      }
      : videoModelDefaults(model, existing.requirements)
    const parameterValidation = isConfiguredWorkflow(model) ? { compatible: true } : validateVideoModelParameters(model, parameters, existing.requirements)
    if (!parameterValidation.compatible) {
      throw new Error(`所选视频参数不可用：${parameterValidation.reasons.join('；')}`)
    }

    if (remember) setVideoModelPreference(this.userDataDir, { mode: 'fixed', modelId: selection, parameters })
    const resolved = resolveVideoModelRequest(this.userDataDir, requestId, {
      selection,
      parameters,
      remember,
      status: 'resolved',
      resolvedAt: this.now(),
    }).request
    if (!resolved) return { ok: true, request: existing }

    this.videoModelSelectionWaiters.delete(requestId)
    this.recordVideoModelSelectionEvent(resolved, catalog)
    waiter.resolve(this.videoModelToolResult(selection, existing.requirements, {
      parameters,
      remembered: remember,
      source: 'user_selection',
    }))
    if (this.activeTurnsByThread[resolved.threadId]?.threadId === resolved.threadId) {
      this.activeTurnsByThread[resolved.threadId] = { ...this.activeTurnsByThread[resolved.threadId], lastAction: '正在继续生成' }
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    }
    return { ok: true, request: resolved, preference: this.videoModelPreferenceState().preference }
  }

  updateVideoModelSelection(payload = {}) {
    const requestId = String(payload.requestId || '').trim()
    const selection = String(payload.modelId || '').trim()
    const step = payload.step === 'parameters' ? 'parameters' : 'model'
    const state = readVideoModelPreferences(this.userDataDir)
    const existing = state.requests.find((request) => request.requestId === requestId)
    if (!existing) throw new Error('视频模型选择请求不存在或已过期。')
    if (existing.status !== 'pending') return { ok: true, request: existing }

    const catalog = this.videoCatalog()
    const model = videoModelById(selection, catalog)
    if (!model) throw new Error('所选视频模型当前不可用。')
    const compatibility = existing.requirements?.selectionOnly && !isConfiguredWorkflow(model) && model.comfyuiAvailable !== false
      ? { compatible: true, reasons: [] }
      : videoModelAvailabilityCompatibility(model, existing.requirements)
    if (!compatibility.compatible) {
      throw new Error(`${model.displayName || model.id} 与当前需求不兼容：${compatibility.reasons.join('；')}`)
    }
    const parameters = payload.parameters
      ? {
        aspectRatio: String(payload.parameters.aspectRatio || '').trim().toLowerCase(),
        resolution: String(payload.parameters.resolution || '').trim().toLowerCase(),
        duration: nonNegativeInteger(payload.parameters.duration),
      }
      : videoModelDefaults(model, existing.requirements)
    const parameterValidation = isConfiguredWorkflow(model) ? { compatible: true } : validateVideoModelParameters(model, parameters, existing.requirements)
    if (!parameterValidation.compatible) {
      throw new Error(`所选视频参数不可用：${parameterValidation.reasons.join('；')}`)
    }
    const updated = updateVideoModelRequest(this.userDataDir, requestId, {
      step,
      selection,
      parameters,
    }).request
    if (!updated) return { ok: true, request: existing }
    this.recordVideoModelSelectionEvent(updated, catalog)
    return { ok: true, request: updated }
  }

  cancelVideoModelSelection(payload = {}) {
    const requestId = String(payload.requestId || '').trim()
    const waiter = this.videoModelSelectionWaiters.get(requestId)
    const state = readVideoModelPreferences(this.userDataDir)
    const existing = state.requests.find((request) => request.requestId === requestId)
    if (!existing) return { ok: true }
    if (existing.status !== 'pending') return { ok: true, request: existing }
    const resolved = resolveVideoModelRequest(this.userDataDir, requestId, {
      status: 'cancelled',
      error: String(payload.error || 'user_cancelled'),
      resolvedAt: this.now(),
    }).request
    if (!resolved) return { ok: true }
    this.videoModelSelectionWaiters.delete(requestId)
    this.recordVideoModelSelectionEvent(resolved)
    waiter?.resolve({
      contentItems: [{
        type: 'inputText',
        text: JSON.stringify({ status: 'cancelled', reason: resolved.error }),
      }],
      success: true,
    })
    return { ok: true, request: resolved }
  }

  cancelVideoModelSelections({ threadId = '', turnId = '', error = 'turn_cancelled' } = {}) {
    const state = readVideoModelPreferences(this.userDataDir)
    const pending = state.requests.filter((request) => (
      request.status === 'pending' &&
      (!threadId || request.threadId === threadId) &&
      (!turnId || !request.turnId || request.turnId === turnId)
    ))
    for (const request of pending) {
      this.cancelVideoModelSelection({ requestId: request.requestId, error })
    }
  }

  handleNotification(event) {
    const method = String(event.method || '')
    let params = event.params || {}
    let incomingThreadId = eventThreadId(params)
    let incomingTurnId = eventTurnId(params)
    if (!incomingThreadId && incomingTurnId) {
      incomingThreadId = Object.values(this.activeTurnsByThread).find(turn => turn.turnId === incomingTurnId)?.threadId || ''
    }
    if (incomingThreadId && !incomingTurnId) incomingTurnId = this.activeTurnsByThread[incomingThreadId]?.turnId || ''
    const eventReceivedAt = this.now()
    let flushSettings = false
    const childParent = this.parentTurnBySubAgentThread.get(incomingThreadId)
    const isChildTurnEvent = Boolean(childParent && childParent.threadId !== incomingThreadId)

    if (isChildTurnEvent && (method === 'turn/started' || method === 'turn/completed')) {
      const status = method === 'turn/started'
        ? 'running'
        : turnCompletionStatus(params)
      const parent = this.updateSubAgentThreadStatus(incomingThreadId, status)
      event = eventWithThreadTurnContext(event, incomingThreadId, incomingTurnId)
      this.recordEvent(event)
      if (parent) {
        this.recordEvent({
          method: 'codex-agent/sub-agent-runtime',
          params: {
            threadId: parent.threadId,
            turnId: parent.turnId,
            agents: this.subAgentRuntimeSnapshot(parent.threadId),
          },
        })
      }
      if (parent && SUB_AGENT_TERMINAL_STATUSES.has(status)) {
        this.finalizeDeferredParentTerminal(parent.threadId, parent.turnId)
      }
      return
    }

    if (method.startsWith('item/') && isModelActivityItem(params.item)) {
      const pendingModelSwitch = this.pendingModelSwitchesByThread.get(incomingThreadId)
      if (pendingModelSwitch && (
        !pendingModelSwitch.turnId ||
        !incomingTurnId ||
        pendingModelSwitch.turnId === incomingTurnId
      )) {
        this.pendingModelSwitchesByThread.delete(incomingThreadId)
      }
    }

    if (method.startsWith('item/') && params.item?.type === 'contextCompaction') {
      const modelSwitch = this.pendingModelSwitchesByThread.get(incomingThreadId)
      if (modelSwitch && (!modelSwitch.turnId || !incomingTurnId || modelSwitch.turnId === incomingTurnId)) {
        const { previousModel, nextModel } = modelSwitch
        params = {
          ...params,
          item: { ...params.item, modelSwitch: { previousModel, nextModel } },
        }
        event = { ...event, params }
        if (method === 'item/completed') {
          this.pendingModelSwitchesByThread.delete(incomingThreadId)
        }
      }
    }

    if (method.startsWith('item/') && params.item) {
      this.updateTurnEvidence(incomingThreadId, incomingTurnId, params.item)
    }

    if (method === 'error') {
      const errorThreadId = incomingThreadId || this.activeTurnsByThread[incomingThreadId]?.threadId || ''
      const errorTurnId = incomingTurnId || this.activeTurnsByThread[incomingThreadId]?.turnId || ''
      const retryKey = `${errorThreadId}:${errorTurnId}`
      const retryAttempt = params.willRetry
        ? (errorThreadId && errorTurnId ? (this.retryAttemptsByTurn.get(retryKey) || 0) + 1 : 1)
        : this.retryAttemptsByTurn.get(retryKey) || 0
      if (params.willRetry && errorThreadId && errorTurnId) this.retryAttemptsByTurn.set(retryKey, retryAttempt)
      params = enrichCodexErrorNotification({
        ...params,
        ...(params.threadId || !errorThreadId ? {} : { threadId: errorThreadId }),
        ...(params.turnId || !errorTurnId ? {} : { turnId: errorTurnId }),
      }, retryAttempt)
      event = { ...event, params }
      if (params.willRetry && this.isActiveTurn(errorThreadId, errorTurnId)) {
        this.activeTurnsByThread[incomingThreadId] = {
          ...this.activeTurnsByThread[incomingThreadId],
          lastAction: `连接中断，正在自动重试 ${retryAttempt}/${CODEX_RETRY_LIMIT}`,
        }
      }
    }

    if (method === 'turn/started') {
      if (!incomingThreadId || !incomingTurnId) return
      if (this.finalizedTurns.has(`${incomingThreadId}:${incomingTurnId}`)) return
      this.retryAttemptsByTurn.delete(`${incomingThreadId}:${incomingTurnId}`)
      this.turnEvidenceByTurn.delete(turnEvidenceKey(incomingThreadId, incomingTurnId))
      const sameActiveThread = this.activeTurnsByThread[incomingThreadId]?.threadId === incomingThreadId
      const continuesCompaction = sameActiveThread &&
        this.activeTurnsByThread[incomingThreadId].lastAction === '正在压缩上下文' &&
        (!this.activeTurnsByThread[incomingThreadId].turnId || this.activeTurnsByThread[incomingThreadId].turnId === incomingTurnId)
      const previousTurnId = sameActiveThread
        ? this.activeTurnsByThread[incomingThreadId].previousTurnId
        : ''
      const lastAction = continuesCompaction
        ? this.activeTurnsByThread[incomingThreadId].lastAction
        : '正在思考'
      const manualCompaction = continuesCompaction && this.activeTurnsByThread[incomingThreadId].manualCompaction
      this.activeTurnsByThread[incomingThreadId] = {
        threadId: incomingThreadId,
        turnId: incomingTurnId,
        ...(previousTurnId ? { previousTurnId } : {}),
        status: sameActiveThread && this.activeTurnsByThread[incomingThreadId].status === 'interrupting' ? 'interrupting' : 'running',
        startedAt: turnTimestampMs(params.turn?.startedAt) || eventReceivedAt,
        lastAction,
        ...(manualCompaction ? { manualCompaction: true } : {}),
      }
      const pendingModelSwitch = this.pendingModelSwitchesByThread.get(incomingThreadId)
      if (pendingModelSwitch && (!pendingModelSwitch.turnId || pendingModelSwitch.turnId === incomingTurnId)) {
        this.pendingModelSwitchesByThread.set(incomingThreadId, {
          ...pendingModelSwitch,
          turnId: incomingTurnId,
        })
      }
      this.recordTurnTimingFromPayload(incomingThreadId, incomingTurnId, params)
    }
    const updatedSubAgentParents = this.updateSubAgentRuntime(incomingThreadId, incomingTurnId, params, method)
    if (method === 'turn/completed') {
      const terminalKey = `${incomingThreadId}:${incomingTurnId}`
      if (this.finalizedTurns.has(terminalKey)) {
        this.resolveTurnCompletion(incomingThreadId, incomingTurnId, params)
        return
      }
      if (turnCompletionStatus(params) === 'completed' &&
        this.hasRunningSubAgents(incomingThreadId, incomingTurnId)) {
        this.deferParentTerminal(incomingThreadId, incomingTurnId, params)
        return
      }
      this.finalizeCompletedTurnNotification(incomingThreadId, incomingTurnId, params)
      return
    }
    event = eventWithThreadTurnContext(event, incomingThreadId, incomingTurnId)
    this.recordThreadTimelineEvent(incomingThreadId, incomingTurnId, event, eventReceivedAt)
    if (method === 'thread/compacted' || method === 'context/compacted') {
      if (this.activeTurnsByThread[incomingThreadId]?.threadId === incomingThreadId) {
        this.activeTurnsByThread[incomingThreadId] = { ...this.activeTurnsByThread[incomingThreadId], lastAction: '上下文已压缩' }
        this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
      }
    }
    if (method === 'thread/queue/changed' && incomingThreadId) {
      this.recordEvent({
        method: 'codex-agent/queue-snapshot',
        params: { threadId: incomingThreadId, queue: params.queue || params },
      })
    }
    if (method === 'thread/status/changed') {
      this.reconcileThreadStatus(incomingThreadId, params.status)
    }
    if (method === 'thread/name/updated') {
      this.index.renameThread(params.threadId || params.thread?.id, params.name || params.thread?.name || '')
    }
    if (method === 'mcpServer/startupStatus/updated') {
      const name = String(params.name || '').trim()
      if (name) {
        this.mcpStartupStatuses.set(name, {
          status: String(params.status || ''),
          error: params.error ? String(params.error) : '',
        })
      }
    }
    if (method === 'thread/deleted') {
      const deletedThreadId = params.threadId || params.thread?.id
      this.index.deleteThread(deletedThreadId)
      clearQueuedFollowUps(this.userDataDir, deletedThreadId)
    }
    if (method === 'thread/archived') {
      const archivedThreadId = params.threadId || params.thread?.id
      this.index.deleteThread(archivedThreadId)
      clearQueuedFollowUps(this.userDataDir, archivedThreadId)
    }
    this.recordEvent(event)
    for (const parent of updatedSubAgentParents) {
      this.finalizeDeferredParentTerminal(parent.threadId, parent.turnId)
    }
    if (method === 'turn/started') {
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
      this.schedulePendingInterrupt(incomingThreadId, incomingTurnId)
    }
    if (flushSettings) {
      void Promise.resolve()
        .then(() => this.flushPendingSettingsRefresh())
        .catch((error) => this.recordEvent({
          method: 'codex-agent/settings-refresh-failed',
          params: { error: String(error?.message || error) },
        }))
    }
  }

  reconcileThreadStatus(threadId, status) {
    const statusType = String(status?.type || '')
    if (!['idle', 'systemError'].includes(statusType)) return
    if (!this.activeTurnsByThread[threadId] || this.activeTurnsByThread[threadId].threadId !== threadId || !this.client) return
    const activeTurn = { ...this.activeTurnsByThread[threadId] }
    const client = this.client
    void client.request('thread/read', { threadId, includeTurns: true })
      .then((result) => {
        if (this.client !== client || !this.isActiveTurn(threadId, activeTurn.turnId)) return
        const turns = Array.isArray(result?.thread?.turns) ? result.thread.turns : []
        const turn = turns.find((entry) => entry?.id === activeTurn.turnId) || turns[turns.length - 1]
        if (!turn || !['completed', 'failed', 'interrupted'].includes(turn.status)) return
        this.handleNotification({ method: 'turn/completed', params: { threadId, turn } })
      })
      .catch((error) => this.recordEvent({
        method: 'codex-agent/status-reconcile-failed',
        params: { threadId, turnId: activeTurn.turnId, error: String(error?.message || error) },
      }))
  }

  async stopClient() {
    this.turnWatchdog.stop()
    for (const { controller } of this.configuredWorkflowRuns.values()) controller.abort()
    this.settingsRefreshPending = false
    this.cancelProcessRecovery()
    this.cancelImageModelSelections({ error: 'service_stopped' })
    this.cancelVideoModelSelections({ error: 'service_stopped' })
    for (const turn of Object.values(this.activeTurnsByThread)) {
      if (turn.turnId) this.finalizeTurn({ ...turn, status: 'interrupted', source: 'service_stop', synthetic: true })
    }
    this.activeTurnsByThread = Object.create(null)
    this.clientThreadModelConfigs.clear()
    if (!this.client) {
      this.activeTurn = null
      this.retireSubAgentRuntime()
      return
    }
    const client = this.client
    this.expectedClientStops.add(client)
    this.activeTurn = null
    this.clientThreadIds = new Set()
    this.skillRootsSignature = ''
    this.invalidateRuntimeCapabilitiesCache()
    await client.stop()
    if (this.client === client || !this.client) {
      this.client = null
      this.activeTurn = null
      this.retireSubAgentRuntime()
    }
  }

  startThread(payload) {
    const submissionId = payload.submissionId || crypto.randomUUID()
    const submission = { cancelled: false, threadId: '' }
    this.pendingSubmissions.set(submissionId, submission)
    return this.operationDiagnostics.measure('start-thread-total', () => this.enqueueThreadOperation('new:' + submissionId, () => this.startThreadNow({ ...payload, submissionId })))
      .finally(() => { if (this.pendingSubmissions.get(submissionId) === submission) this.pendingSubmissions.delete(submissionId) })
  }

  async startThreadNow({
    submissionId = '',
    projectPath,
    model = '',
    modelProvider = '',
    reasoningEffort = DEFAULT_CODEX_AGENT_REASONING_EFFORT,
    prompt = '',
    textElements = [],
    imagePaths = [],
    mentions = [],
    skills = [],
  }) {
    if (this.recoveryState) throw new Error('Codex 运行服务正在恢复。')

    const project = this.index.upsertProject(projectPath)
    const selectedReasoningEffort = normalizeCodexReasoningEffort(reasoningEffort)
    const provider = await this.ensureConfigured(project.path, model, modelProvider, selectedReasoningEffort)

    if (this.pendingSubmissions.get(submissionId)?.cancelled) throw new Error('任务提交已取消。')
    const requestClient = this.client
    const title = truncateTitle(prompt)
    const result = await this.operationDiagnostics.measure('thread-create', () => requestClient.request('thread/start', {
      ...evaiThreadInstructionOverrides(canvasProjectForWorkspace(this.userDataDir, project.path), this.workspaceId),
      cwd: project.path,
      ...this.threadProviderOptions(provider),
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      serviceName: 'Evai Codex Agent',
      threadSource: CODEX_AGENT_THREAD_SOURCE,
      ...(this.dynamicMcpToolSpecs.length > 0 ? { dynamicTools: this.dynamicMcpToolSpecs } : {}),
    }))
    if (this.client !== requestClient) throw new Error('Codex 运行服务已重启，请重试。')
    const record = this.index.upsertThread(
      normalizeThreadRecord(
        result,
        project.path,
        title,
        provider?.model || model,
        provider?.providerKey || modelProvider,
        selectedReasoningEffort
      )
    )
    this.clientThreadIds.add(record.id)
    this.clientThreadProviders.set(record.id, this.nativeProviderId(provider))
    this.clientThreadModelConfigs.set(record.id, JSON.stringify(this.threadProviderOptions(provider)))

    const submission = this.pendingSubmissions.get(submissionId)
    if (submission) submission.threadId = record.id
    this.recordEvent({ method: 'codex-agent/thread-created', params: { submissionId, thread: record } })
    if (title) {
      await this.operationDiagnostics.measure('thread-name', () => requestClient.request('thread/name/set', { threadId: record.id, name: title })).catch(() => null)
      this.index.renameThread(record.id, title)
      record.title = title
    }

    if (!submission?.cancelled && (
      String(prompt || '').trim() ||
      imagePaths.length > 0 ||
      mentions.length > 0 ||
      skills.length > 0
    )) {
      await this.sendTurnNow({
        threadId: record.id,
        model: provider?.model || model,
        modelProvider: provider?.providerKey || modelProvider,
        reasoningEffort: selectedReasoningEffort,
        prompt,
        textElements,
        imagePaths,
        mentions,
        skills,
      }, { submissionState: submission })
    }

    return { ok: true, thread: record, project }
  }

  resumeThread(payload) {
    return this.operationDiagnostics.measure('resume-thread-total', () => this.enqueueThreadOperation(payload.threadId, () => this.resumeThreadNow(payload)))
  }

  async resumeThreadNow({ threadId }) {
    const existing = this.index.getThread(threadId)
    if (!existing) throw new Error('线程不存在或项目路径已丢失。')
    this.index.upsertProject(existing.projectPath)
    const provider = await this.ensureConfigured(
        existing.projectPath,
        existing.model,
        storedProviderKey(existing.modelProvider),
        existing.reasoningEffort,
        { fallbackToAvailable: true }
      )
    const requestClient = this.client
    const alreadyLoaded = this.clientThreadIds.has(threadId)
    if (!alreadyLoaded) syncThreadTools(getHomeDir(this.userDataDir), threadId, this.dynamicMcpToolSpecs)
    const result = await this.operationDiagnostics.measure(alreadyLoaded ? 'thread-read' : 'thread-resume', async () => alreadyLoaded
      ? await requestClient.request('thread/read', { threadId, includeTurns: true })
      : await requestClient.request('thread/resume', {
          ...evaiThreadInstructionOverrides(canvasProjectForWorkspace(this.userDataDir, existing.projectPath), this.workspaceId),
          threadId,
          cwd: existing.projectPath,
          ...this.threadProviderOptions(provider),
          approvalPolicy: 'never',
          sandbox: 'danger-full-access',
        }))
    if (this.client !== requestClient) throw new Error('Codex 运行服务已重启，请重试。')
    const record = this.index.upsertThread(
      normalizeThreadRecord(
        result,
        existing.projectPath,
        existing.title,
        provider?.model || existing.model,
        provider?.providerKey || storedProviderKey(existing.modelProvider),
        existing.reasoningEffort
      )
    )
    this.clientThreadIds.add(record.id)
    if (!alreadyLoaded) {
      this.clientThreadProviders.set(record.id, this.nativeProviderId(provider))
      this.clientThreadModelConfigs.set(record.id, JSON.stringify(this.threadProviderOptions(provider)))
    }
    const rawThread = this.enrichRawThreadWithPersistedTurnTiming(result.thread, record.id)
    this.rebuildSubAgentRuntime(record.id, rawThread)
    return {
      ok: true,
      thread: record,
      rawThread,
    }
  }

  async listThreadTurns({ threadId, cursor = null, limit = null, itemsView = 'summary', sortDirection = 'desc' } = {}) {
    const resolvedThreadId = String(threadId || '').trim()
    if (!resolvedThreadId || !this.index.getThread(resolvedThreadId)) throw new Error('线程不存在或项目路径已丢失。')
    const result = await this.operationDiagnostics.measure('history-turns', () => this.client.request('thread/turns/list', {
      threadId: resolvedThreadId,
      cursor: cursor || null,
      limit: Number.isInteger(limit) && limit >= 0 ? limit : null,
      itemsView: itemsView || 'summary',
      sortDirection: sortDirection === 'asc' ? 'asc' : 'desc',
    }))
    const enriched = this.enrichRawThreadWithPersistedTurnTiming({
      turns: Array.isArray(result?.data) ? result.data : [],
    }, resolvedThreadId)
    return { ok: true, data: enriched.turns, nextCursor: result?.nextCursor ?? null, backwardsCursor: result?.backwardsCursor ?? null }
  }

  async listThreadItems({ threadId, turnId, cursor = null, limit = null, sortDirection = 'asc' } = {}) {
    const resolvedThreadId = String(threadId || '').trim()
    const resolvedTurnId = String(turnId || '').trim()
    if (!resolvedThreadId || !resolvedTurnId || !this.index.getThread(resolvedThreadId)) throw new Error('线程或轮次不存在。')
    const result = await this.operationDiagnostics.measure('history-items', () => this.client.request('thread/items/list', {
      threadId: resolvedThreadId,
      turnId: resolvedTurnId,
      cursor: cursor || null,
      limit: Number.isInteger(limit) && limit >= 0 ? limit : null,
      sortDirection: sortDirection === 'desc' ? 'desc' : 'asc',
    }))
    const entries = Array.isArray(result?.data) ? result.data : []
    const itemsByTurn = new Map()
    for (const entry of entries) {
      if (!entry?.item) continue
      const id = String(entry.turnId || resolvedTurnId)
      if (!itemsByTurn.has(id)) itemsByTurn.set(id, [])
      itemsByTurn.get(id).push(entry.item)
    }
    const enriched = this.enrichRawThreadWithPersistedTurnTiming({
      turns: [...itemsByTurn].map(([id, items]) => ({ id, items })),
    }, resolvedThreadId)
    const enrichedItems = new Map(enriched.turns.flatMap((turn) =>
      turn.items.map((item) => [`${turn.id}\u0000${item.id}`, item])
    ))
    const data = entries.map((entry) => entry?.item ? {
      ...entry,
      item: enrichedItems.get(`${entry.turnId || resolvedTurnId}\u0000${entry.item.id}`) || entry.item,
    } : entry)
    return { ok: true, data, nextCursor: result?.nextCursor ?? null, backwardsCursor: result?.backwardsCursor ?? null }
  }

  retryFailedTurn(payload = {}) {
    const key = String(payload.threadId || '') + ':' + String(payload.failedTurnId || '')
    if (this.retrySubmissionKeys.has(key)) return Promise.resolve({ ok: false, code: 'retry_in_progress', error: '正在重试该任务。' })
    this.retrySubmissionKeys.add(key)
    return this.enqueueThreadOperation(payload.threadId, () => this.retryFailedTurnNow(payload)).finally(() => this.retrySubmissionKeys.delete(key))
  }

  async retryFailedTurnNow({
    threadId,
    failedTurnId,
    model = '',
    modelProvider = '',
    reasoningEffort = '',
  } = {}) {
    const resolvedThreadId = String(threadId || '').trim()
    const resolvedFailedTurnId = String(failedTurnId || '').trim()
    if (!resolvedThreadId || !resolvedFailedTurnId) throw new Error('重试任务缺少线程或轮次信息。')

    const lockKey = `${resolvedThreadId}:${resolvedFailedTurnId}`
    if (this.manualContinuationLocks.has(lockKey)) {
      return { ok: false, code: 'retry_in_progress', error: '正在重试该任务。' }
    }
    if (this.isTurnBusy(resolvedThreadId)) {
      return {
        ok: false,
        code: 'active_turn',
        activeTurn: this.activeTurnsByThread[resolvedThreadId],
        recoveryState: this.recoveryState,
        error: this.recoveryState ? 'Codex Agent 正在恢复运行状态。' : 'Codex Agent 正在执行任务。',
      }
    }

    this.manualContinuationLocks.add(lockKey)
    try {
      const existing = this.index.getThread(resolvedThreadId)
      if (!existing) throw new Error('线程不存在或项目路径已丢失。')
      const selectedReasoningEffort = normalizeCodexReasoningEffort(
        reasoningEffort || existing.reasoningEffort
      )
      const provider = await this.ensureConfigured(
        existing.projectPath,
        model || existing.model,
        modelProvider || storedProviderKey(existing.modelProvider),
        selectedReasoningEffort
      )
      if (this.isTurnBusy(resolvedThreadId)) {
        return {
          ok: false,
          code: 'active_turn',
          activeTurn: this.activeTurnsByThread[resolvedThreadId],
          recoveryState: this.recoveryState,
          error: 'Codex Agent 正在执行任务。',
        }
      }

      const targetThread = await this.ensureThreadAvailable(
        existing,
        provider?.model || existing.model,
        provider?.providerKey || modelProvider,
        selectedReasoningEffort
      )
      if (!targetThread) throw new Error('线程不存在，无法继续失败任务。')
      const snapshot = await this.client.request('thread/read', {
        threadId: targetThread.id,
        includeTurns: true,
      })
      const turns = Array.isArray(snapshot?.thread?.turns) ? snapshot.thread.turns : []
      const latestTurn = turns[turns.length - 1]
      if (String(latestTurn?.id || '') !== resolvedFailedTurnId || latestTurn?.status !== 'failed') {
        return this.sendVisibleRetryFallback({
          threadId: resolvedThreadId,
          previousTurnId: resolvedFailedTurnId,
          model: provider?.model || model || existing.model,
          modelProvider: provider?.providerKey || modelProvider || existing.modelProvider,
          reasoningEffort: selectedReasoningEffort,
        })
      }
      if (this.isTurnBusy(resolvedThreadId)) {
        return {
          ok: false,
          code: 'active_turn',
          activeTurn: this.activeTurnsByThread[resolvedThreadId],
          recoveryState: this.recoveryState,
          error: 'Codex Agent 正在执行任务。',
        }
      }

      const client = this.client
      const clientUserMessageId = `${MANUAL_TURN_CONTINUATION_CLIENT_ID_PREFIX}${resolvedThreadId}:${resolvedFailedTurnId}:${crypto.randomUUID()}`
      this.activeTurnsByThread[resolvedThreadId] = {
        threadId: targetThread.id,
        turnId: '',
        previousTurnId: resolvedFailedTurnId,
        status: 'running',
        startedAt: this.now(),
        lastAction: '正在从中断处继续',
      }
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })

      let result
      try {
        result = await client.request('turn/start', {
          ...this.canvasTurnInstructionOverrides(targetThread, provider?.model || targetThread.model, selectedReasoningEffort),
          model: provider?.model || targetThread.model,
          effort: selectedReasoningEffort,
          threadId: targetThread.id,
          cwd: targetThread.projectPath,
          approvalPolicy: 'never',
          clientUserMessageId,
          responsesapiClientMetadata: {
            evai_internal_continuation: 'manual_retry',
            evai_previous_turn_id: resolvedFailedTurnId,
          },
          input: [{
            type: 'text',
            text: MANUAL_TURN_CONTINUATION_PROMPT,
            text_elements: [],
          }],
        })
      } catch (error) {
        if (
          this.client === client &&
          this.activeTurnsByThread[resolvedThreadId]?.threadId === targetThread.id &&
          this.activeTurnsByThread[resolvedThreadId]?.previousTurnId === resolvedFailedTurnId
        ) {
          delete this.activeTurnsByThread[resolvedThreadId]
          this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
        }
        throw error
      }

      const nextTurnId = String(result?.turn?.id || '').trim()
      if (
        nextTurnId &&
        this.client === client &&
        this.activeTurnsByThread[resolvedThreadId]?.threadId === targetThread.id &&
        this.activeTurnsByThread[resolvedThreadId]?.previousTurnId === resolvedFailedTurnId
      ) {
        this.activeTurnsByThread[resolvedThreadId] = {
          ...this.activeTurnsByThread[resolvedThreadId],
          turnId: nextTurnId,
          lastAction: '正在从中断处继续',
        }
        this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
      }

      const record = this.index.upsertThread({
        ...targetThread,
        model: provider?.model || targetThread.model,
        modelProvider: provider?.providerKey || storedProviderKey(targetThread.modelProvider) || CODEX_MODEL_PROVIDER,
        reasoningEffort: selectedReasoningEffort,
        updatedAt: Date.now(),
      })
      return {
        ok: true,
        mode: 'internal_continuation',
        previousTurnId: resolvedFailedTurnId,
        turnId: nextTurnId,
        thread: record,
      }
    } finally {
      this.manualContinuationLocks.delete(lockKey)
    }
  }

  async sendVisibleRetryFallback({
    threadId,
    previousTurnId,
    model = '',
    modelProvider = '',
    reasoningEffort = '',
  } = {}) {
    const result = await this.sendTurnNow({
      threadId,
      clientUserMessageId: `${MANUAL_TURN_FALLBACK_CLIENT_ID_PREFIX}${crypto.randomUUID()}`,
      model,
      modelProvider,
      reasoningEffort,
      prompt: '继续',
    })
    return {
      ...result,
      mode: 'visible_continue',
      previousTurnId,
    }
  }

  async ensureThreadAvailable(
    existing,
    fallbackModel = '',
    fallbackModelProvider = '',
    fallbackReasoningEffort = DEFAULT_CODEX_AGENT_REASONING_EFFORT,
    { onClientRestart, allowRuntimeRestart = true } = {}
  ) {
    const requestClient = this.client
    const provider = this.providerRegistry
      ? selectProviderModel(this.getSettings(), fallbackModel || existing.model, fallbackModelProvider || storedProviderKey(existing.modelProvider), { fallbackToAvailable: true })
      : { model: fallbackModel || existing.model, providerKey: fallbackModelProvider || existing.modelProvider }
    const nativeProviderId = this.nativeProviderId(provider)
    const modelConfig = JSON.stringify(this.threadProviderOptions(provider))
    const alreadyLoaded = this.clientThreadIds.has(existing.id)
    if (alreadyLoaded) {
      const loadedProvider = this.clientThreadProviders.get(existing.id)
      const providerChanged = loadedProvider && loadedProvider !== nativeProviderId
      const loadedModelConfig = this.clientThreadModelConfigs.get(existing.id)
      const modelConfigChanged = loadedModelConfig !== undefined && loadedModelConfig !== modelConfig
      if (!providerChanged && !modelConfigChanged) return existing
      if (this.isTurnBusy(existing.id)) {
        if (providerChanged) throw new Error('请等待当前会话任务结束后再切换渠道。')
        // Steering adds input to the current turn; apply the selected model's
        // context budget when the conversation next starts an idle turn.
        return existing
      }
      await requestClient.request('thread/unsubscribe', { threadId: existing.id })
      if (this.client !== requestClient) throw new Error('Codex 运行服务已重启，请重试。')
      this.clientThreadIds.delete(existing.id)
      this.clientThreadProviders.delete(existing.id)
      this.clientThreadModelConfigs.delete(existing.id)
    }

    try {
      // Model-only reattachment retains this process's tool contract. Rewriting
      // a live rollout can conflict with the native writer's open file handle.
      if (!alreadyLoaded) syncThreadTools(getHomeDir(this.userDataDir), existing.id, this.dynamicMcpToolSpecs)
      const result = await requestClient.request('thread/resume', {
        ...evaiThreadInstructionOverrides(canvasProjectForWorkspace(this.userDataDir, existing.projectPath), this.workspaceId),
        threadId: existing.id,
        cwd: existing.projectPath,
        ...this.threadProviderOptions(provider),
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
      })
      if (this.client !== requestClient) throw new Error('Codex 运行服务已重启，请重试。')
      const actualProviderId = String(result?.modelProvider || result?.thread?.modelProvider || '').trim()
      if (actualProviderId && actualProviderId !== nativeProviderId) {
        // Native 0.153.4 cannot cold-resume a loaded systemError thread. It
        // silently rejoins the old provider even after unsubscribe succeeds.
        // Track the actual binding and never start a turn on that stale route.
        this.clientThreadIds.add(existing.id)
        this.clientThreadProviders.set(existing.id, actualProviderId)
        this.clientThreadModelConfigs.delete(existing.id)
        if (!allowRuntimeRestart) throw new Error('渠道切换未生效，请重启应用后重试。')
        await this.enqueueRuntimeLifecycle(async () => {
          if (this.client !== requestClient) throw new Error('Codex 运行服务已重启，请重试。')
          const otherSubmission = [...this.submittingByThread.keys()].some(id => id !== existing.id)
          if (Object.keys(this.activeTurnsByThread).length || this.hasAnyRunningSubAgents() || otherSubmission || this.recoveryState) {
            throw new Error('当前失败会话切换渠道需要重载运行服务，请等待其他会话任务结束后重试。')
          }
          const settings = this.getSettings()
          await this.restartClient({
            provider,
            providerRegistry: this.providerRegistry,
            runtime: settings.runtime,
            trustedProjects: [existing.projectPath],
            reasoningEffort: fallbackReasoningEffort,
          })
          onClientRestart?.(this.client)
        })
        return this.ensureThreadAvailable(existing, fallbackModel, fallbackModelProvider, fallbackReasoningEffort, { allowRuntimeRestart: false })
      }
      const record = this.index.upsertThread(
        normalizeThreadRecord(
          result,
          existing.projectPath,
          existing.title,
          fallbackModel || existing.model,
          fallbackModelProvider || storedProviderKey(existing.modelProvider),
          fallbackReasoningEffort || existing.reasoningEffort
        )
      )
      this.clientThreadIds.add(record.id)
      this.clientThreadProviders.set(record.id, nativeProviderId)
      this.clientThreadModelConfigs.set(record.id, modelConfig)
      return record
    } catch (error) {
      if (/thread not found/i.test(String(error?.message || error))) return null
      throw error
    }
  }

  compactThread(payload = {}) {
    return this.enqueueThreadOperation(payload.threadId, () => this.compactThreadNow(payload))
  }

  async compactThreadNow({ threadId } = {}) {
    const resolvedThreadId = String(threadId || '').trim()
    if (!resolvedThreadId) throw new Error('压缩上下文缺少线程信息。')
    if (this.isTurnBusy(resolvedThreadId)) {
      return {
        ok: false,
        code: 'active_turn',
        activeTurn: this.activeTurnsByThread[resolvedThreadId],
        recoveryState: this.recoveryState,
        error: this.recoveryState ? 'Codex Agent 正在恢复运行状态。' : 'Codex Agent 正在执行任务。',
      }
    }

    const existing = this.index.getThread(resolvedThreadId)
    if (!existing) throw new Error('线程不存在。')
    const selectedReasoningEffort = normalizeCodexReasoningEffort(existing.reasoningEffort)
    const provider = await this.ensureConfigured(
      existing.projectPath,
      existing.model,
      storedProviderKey(existing.modelProvider),
      selectedReasoningEffort
    )
    const targetThread = await this.ensureThreadAvailable(
      existing,
      provider?.model || existing.model,
      provider?.providerKey || storedProviderKey(existing.modelProvider),
      selectedReasoningEffort
    )
    if (!targetThread) throw new Error('线程不存在，无法压缩上下文。')
    if (this.isTurnBusy(resolvedThreadId)) {
      return {
        ok: false,
        code: 'active_turn',
        activeTurn: this.activeTurnsByThread[resolvedThreadId],
        recoveryState: this.recoveryState,
        error: 'Codex Agent 正在执行任务。',
      }
    }

    const client = this.client
    this.activeTurnsByThread[resolvedThreadId] = {
      threadId: targetThread.id,
      turnId: '',
      status: 'running',
      startedAt: this.now(),
      lastAction: '正在压缩上下文',
      manualCompaction: true,
    }
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })

    try {
      const result = await client.request('thread/compact/start', { threadId: targetThread.id })
      return { ok: true, thread: targetThread, result }
    } catch (error) {
      if (this.client === client && this.activeTurnsByThread[resolvedThreadId]?.threadId === targetThread.id && !this.activeTurnsByThread[resolvedThreadId].turnId) {
        delete this.activeTurnsByThread[resolvedThreadId]
        this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
      }
      throw error
    }
  }

  sendTurn(payload, options) {
    const submissionEpoch = this.cancellationEpochByThread.get(payload.threadId) || 0
    return this.enqueueThreadOperation(payload.threadId, () => this.sendTurnNow(payload, { ...options, submissionEpoch }))
  }

  async sendTurnNow({
    threadId,
    queueId = '',
    clientUserMessageId = '',
    requireActiveTurn = false,
    model = '',
    modelProvider = '',
    reasoningEffort = '',
    prompt = '',
    textElements = [],
    imagePaths = [],
    mentions = [],
    skills = [],
  }, { recoveryClient = null, queueDispatch = false, submissionState = null, submissionEpoch = this.cancellationEpochByThread.get(threadId) || 0 } = {}) {
    const cancelled = () => submissionState?.cancelled || this.removingThreads.has(threadId) || submissionEpoch !== (this.cancellationEpochByThread.get(threadId) || 0)
    const cancellation = () => ({ ok: false, code: 'submission_cancelled', error: '任务提交已取消。' })
    if (cancelled()) return cancellation()
    const submittedAt = this.now()
    const submission = {
      threadId, queueId, clientUserMessageId, model, modelProvider, reasoningEffort,
      prompt, textElements, imagePaths, mentions, skills,
    }
    const noActiveTurn = () => ({
      ok: false,
      code: 'no_active_turn',
      error: '当前任务已经结束或状态已变化，请重新发送。',
    })
    if (this.recoveryState) {
      return {
        ok: false,
        code: 'active_turn',
        activeTurn: this.activeTurnsByThread[threadId] || null,
        recoveryState: this.recoveryState,
        error: 'Codex Agent 正在恢复运行状态。',
      }
    }
    const existing = this.index.getThread(threadId)
    if (!existing) throw new Error('线程不存在。')
    const selectedReasoningEffort = normalizeCodexReasoningEffort(
      reasoningEffort || existing.reasoningEffort
    )
    const provider = await this.ensureConfigured(
      existing.projectPath,
      model || existing.model,
      modelProvider || storedProviderKey(existing.modelProvider),
      selectedReasoningEffort
    )
    // A recovery may only start in the idle runtime that rejected the input.
    // Never steer a newer turn that appeared while configuration was awaited.
    if (recoveryClient && (this.client !== recoveryClient || this.isTurnBusy(threadId))) {
      return noActiveTurn()
    }
    let active = this.activeTurnsByThread[threadId]?.threadId === threadId ? this.activeTurnsByThread[threadId] : null
    if (this.isTurnBusy(threadId) && !active) {
      return {
        ok: false,
        code: 'active_turn',
        activeTurn: this.activeTurnsByThread[threadId],
        error: 'Codex Agent 正在执行任务，请先回到运行中的线程。',
      }
    }
    if (active && active.status !== 'running') {
      return {
        ok: false,
        code: 'active_turn',
        activeTurn: this.activeTurnsByThread[threadId],
        error: active.status === 'interrupting' ? 'Codex Agent 正在停止当前任务。' : 'Codex Agent 正在恢复运行状态。',
      }
    }
    if (requireActiveTurn && !active) {
      return {
        ok: false,
        code: 'no_active_turn',
        error: '当前任务已经结束，无法引导。',
      }
    }
    if (active && !active.turnId) {
      active = await this.waitForSteerableTurn(threadId)
      if (!active) {
        if (requireActiveTurn || this.isTurnBusy(threadId)) {
          return noActiveTurn()
        }
      }
    }

    // A completed parent is still busy while children run, but the engine
    // cannot accept turn/steer for it. Preserve ordinary input in the FIFO.
    if (active && this.deferredParentTerminals.has(this.parentTurnKey(threadId, active.turnId))) {
      if (requireActiveTurn) return noActiveTurn()
      if (queueDispatch) return { ok: true, queued: true }
      return this.enqueueFollowUp(submission)
    }

    if (cancelled()) return cancellation()
    let configuredClient = this.client
    const targetThread = active
      ? existing
      : await this.ensureThreadAvailable(
        existing,
        provider?.model || existing.model,
        provider?.providerKey || modelProvider,
        selectedReasoningEffort,
        { onClientRestart: client => { configuredClient = client } }
      )
    if (cancelled()) return cancellation()
    if (this.client !== configuredClient || this.recoveryState) return noActiveTurn()
    if (!targetThread) {
      if (cancelled()) return cancellation()
      // Retain the original view's stop target until the replacement thread
      // and its first turn have both been accepted.
      const replacementId = crypto.randomUUID()
      const replacement = { cancelled: false, ownerThreadId: threadId, threadId: '' }
      this.pendingSubmissions.set(replacementId, replacement)
      try {
        const result = await this.startThreadNow({
          submissionId: replacementId,
          projectPath: existing.projectPath,
          model: provider?.model || existing.model,
          modelProvider: provider?.providerKey || modelProvider,
          reasoningEffort: selectedReasoningEffort,
          prompt,
          textElements,
          imagePaths,
          mentions,
          skills,
        })
        if (replacement.cancelled && replacement.threadId && this.isTurnBusy(replacement.threadId)) {
          const stopped = await this.interruptTurn({ threadId: replacement.threadId })
          if (!stopped.ok) return stopped
        }
        return result
      } finally {
        if (this.pendingSubmissions.get(replacementId) === replacement) this.pendingSubmissions.delete(replacementId)
      }
    }
    if (recoveryClient && (this.client !== recoveryClient || this.isTurnBusy(threadId))) {
      return noActiveTurn()
    }

    if (cancelled()) return cancellation()
    const copiedImages = copyImagesForThread({ userDataDir: this.userDataDir, threadId: targetThread.id, imagePaths })
    const input = toUserInput({
      prompt,
      textElements,
      imagePaths: copiedImages,
      mentions,
      skills,
      contextDirectory: getThreadAttachmentsDir(this.userDataDir, targetThread.id),
    })
    if (input.length === 0) throw new Error('请输入消息或添加图片。')
    const submittedClientUserMessageId = active
      ? String(clientUserMessageId || '').trim() || `evai-steer:${crypto.randomUUID()}`
      : String(clientUserMessageId || '').trim() || `${EVAI_TURN_CLIENT_ID_PREFIX}${crypto.randomUUID()}`

    if (!active) {
      const submittedModel = String(provider?.model || model || existing.model || '').trim()
      const existingModel = String(existing.model || '').trim()
      const pendingModelSwitch = this.pendingModelSwitchesByThread.get(threadId)
      if (pendingModelSwitch?.previousModel === submittedModel) {
        this.pendingModelSwitchesByThread.delete(threadId)
      } else if (pendingModelSwitch?.nextModel === submittedModel) {
        this.pendingModelSwitchesByThread.set(threadId, {
          ...pendingModelSwitch,
          turnId: '',
        })
      } else if (submittedModel && existingModel && submittedModel !== existingModel) {
        this.pendingModelSwitchesByThread.set(threadId, {
          previousModel: pendingModelSwitch?.previousModel || existingModel,
          nextModel: submittedModel,
          turnId: '',
        })
      }
      this.activeTurnsByThread[threadId] = {
        threadId: targetThread.id,
        turnId: '',
        status: 'running',
        startedAt: this.now(),
        lastAction: '正在思考',
      }
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    }

    const startingReservation = !active ? this.activeTurnsByThread[threadId] : null
    let result
    const requestParams = active
      ? {
        threadId: targetThread.id,
        expectedTurnId: active.turnId,
        clientUserMessageId: submittedClientUserMessageId,
        input,
      }
      : {
        ...this.canvasTurnInstructionOverrides(targetThread, provider?.model || model || targetThread.model, selectedReasoningEffort),
        model: provider?.model || model || targetThread.model,
        effort: selectedReasoningEffort,
        threadId: targetThread.id,
        cwd: targetThread.projectPath,
        approvalPolicy: 'never',
        clientUserMessageId: submittedClientUserMessageId,
        input,
      }
    const requestClient = this.client
    try {
      result = await this.operationDiagnostics.measure(active ? 'turn-steer' : 'turn-start', () => requestClient.request(active ? 'turn/steer' : 'turn/start', requestParams))
    } catch (error) {
      if (active && /^no active turn to steer[.!]?$/i.test(String(error?.message || error).trim())) {
        // Only an explicit rejection proves that the input was not accepted.
        // Timeouts and disconnected transports must never take this path.
        const hadQueuedFollowUps = getQueuedFollowUps(this.userDataDir, threadId).items.length > 0
        await this.reconcileRejectedSteer(requestClient, active)
        // Reconciliation can overlap Stop; cancelled input must not be queued
        // or restarted after the old turn becomes idle.
        if (cancelled()) return cancellation()
        // Reconciliation may already have dispatched the old FIFO head.
        // Keep the rejected new input behind it even if that head is now busy.
        if (!requireActiveTurn && !queueDispatch && hadQueuedFollowUps &&
          this.client === requestClient && !this.recoveryState &&
          (!this.activeTurnsByThread[threadId] || this.activeTurnsByThread[threadId].threadId === threadId)) {
          const queued = this.enqueueFollowUp(submission, { allowIdle: true })
          this.scheduleQueuedFollowUp(threadId)
          return queued
        }
        if (!requireActiveTurn && !recoveryClient && this.client === requestClient && !this.isTurnBusy(threadId)) {
          const retrySubmission = { ...submission, clientUserMessageId: submittedClientUserMessageId }
          if (!queueDispatch && getQueuedFollowUps(this.userDataDir, threadId).items.length > 0) {
            const queued = this.enqueueFollowUp(retrySubmission, { allowIdle: true })
            this.scheduleQueuedFollowUp(threadId)
            return queued
          }
          // The retry is already inside the lifecycle operation; enqueueing it
          // would wait for this same operation to finish and deadlock.
          return this.sendTurnNow(retrySubmission, {
            recoveryClient: requestClient,
            queueDispatch,
            submissionState,
            submissionEpoch,
          })
        }
        if (!requireActiveTurn && this.client === requestClient &&
          this.activeTurnsByThread[threadId]?.threadId === threadId && this.activeTurnsByThread[threadId]?.turnId === active.turnId &&
          this.deferredParentTerminals.has(this.parentTurnKey(threadId, active.turnId))) {
          if (queueDispatch) return { ok: true, queued: true }
          return this.enqueueFollowUp(submission)
        }
        return noActiveTurn()
      }
      if (!active && isTransientStreamDisconnectError(error) && this.client === requestClient) {
        // The server may have accepted the turn but lost the response stream.
        // Reusing the client id makes the retry idempotent on supported servers.
        try {
          result = await requestClient.request('turn/start', requestParams)
        } catch (retryError) {
          if (!active && this.activeTurnsByThread[threadId]?.threadId === targetThread.id && !this.activeTurnsByThread[threadId].turnId) {
            delete this.activeTurnsByThread[threadId]
            this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
          }
          throw retryError
        }
      } else {
        if (!active && this.activeTurnsByThread[threadId]?.threadId === targetThread.id && !this.activeTurnsByThread[threadId].turnId) {
          delete this.activeTurnsByThread[threadId]
          this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
        }
        throw error
      }
    }

    if (this.client !== requestClient) return noActiveTurn()
    if (!active && result?.turn?.id && this.client === requestClient && this.activeTurnsByThread[threadId] === startingReservation &&
      !this.finalizedTurns.has(this.parentTurnKey(threadId, result.turn.id))) {
      this.activeTurnsByThread[threadId] = { ...startingReservation, turnId: result.turn.id }
      this.schedulePendingInterrupt(threadId, result.turn.id)
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    }
    if (active) {
      this.recordEvent({
        method: 'item/completed',
        params: {
          threadId: targetThread.id,
          turnId: active.turnId,
          createdAtMs: submittedAt,
          item: {
            id: submittedClientUserMessageId,
            type: 'userMessage',
            clientId: submittedClientUserMessageId,
            threadId: targetThread.id,
            turnId: active.turnId,
            content: input,
          },
        },
      })
    }

    const record = this.index.upsertThread({
      ...targetThread,
      model: provider?.model || targetThread.model,
      modelProvider: provider?.providerKey || storedProviderKey(targetThread.modelProvider) || CODEX_MODEL_PROVIDER,
      reasoningEffort: selectedReasoningEffort,
      updatedAt: Date.now(),
    })
    return { ok: true, result, steered: Boolean(active), thread: record }
  }

  async steerTurn(payload) {
    return this.sendTurn({ ...payload, requireActiveTurn: true })
  }

  async reconcileRejectedSteer(client, active) {
    if (this.client !== client) return
    try {
      const result = await client.request('thread/read', { threadId: active.threadId, includeTurns: true })
      if (this.client !== client || (this.activeTurnsByThread[active.threadId] && (
        this.activeTurnsByThread[active.threadId].threadId !== active.threadId || this.activeTurnsByThread[active.threadId].turnId !== active.turnId
      ))) return
      const turn = result?.thread?.turns?.find((entry) => entry?.id === active.turnId)
      if (!turn || !['completed', 'failed', 'interrupted'].includes(turn.status)) return
      this.handleNotification({ method: 'turn/completed', params: { threadId: active.threadId, turn } })
    } catch (error) {
      this.recordEvent({
        method: 'codex-agent/status-reconcile-failed',
        params: { threadId: active.threadId, turnId: active.turnId, error: String(error?.message || error) },
      })
    }
  }

  async waitForSteerableTurn(threadId) {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const active = this.activeTurnsByThread[threadId]?.threadId === threadId ? this.activeTurnsByThread[threadId] : null
      if (!active || active.status !== 'running') return null
      if (active.turnId) return active
      await this.sleep(25)
    }
    return null
  }

  capabilityMutationBlocked() {
    return this.isTurnBusy()
      ? {
        ok: false,
        code: 'active_turn',
        activeTurn: this.activeTurn,
        recoveryState: this.recoveryState,
        error: 'Codex Agent 正在执行任务，请先停止当前任务后再修改能力配置。',
      }
      : null
  }

  capabilityCwd({ projectPath = '', threadId = '' } = {}) {
    const existing = threadId ? this.index.getThread(threadId) : null
    return existing?.projectPath || projectPath || this.index.listProjects().activeProjectPath || ''
  }

  async fetchRuntimeCapabilities(cwd, { force = false } = {}) {
    const cacheKey = runtimeCapabilitiesCacheKey(cwd)
    const now = Date.now()
    const cached = this.runtimeCapabilitiesCache.get(cacheKey)
    if (!force && cached && cached.expiresAt > now) return cached.value
    const pending = this.runtimeCapabilitiesInflight.get(cacheKey)
    if (!force && pending) return pending

    // 强制刷新 catalog 时同步刷新 skill roots，避免新导入 skill 仍被缓存挡住。
    const request = this.loadRuntimeCapabilities(cwd, { forceSkillRoots: force })
      .then((runtime) => {
        this.runtimeCapabilitiesCache.set(cacheKey, {
          value: runtime,
          expiresAt: Date.now() + RUNTIME_CAPABILITIES_CACHE_TTL_MS,
        })
        return runtime
      })
      .finally(() => {
        this.runtimeCapabilitiesInflight.delete(cacheKey)
      })
    this.runtimeCapabilitiesInflight.set(cacheKey, request)
    return request
  }

  cachedRuntimeCapabilities(cwd) {
    const cacheKey = runtimeCapabilitiesCacheKey(cwd)
    const cached = this.runtimeCapabilitiesCache.get(cacheKey)
    return cached?.value || null
  }

  async loadRuntimeCapabilities(cwd, { forceSkillRoots = false } = {}) {
    await this.registerSkillRoots({ force: forceSkillRoots }).catch(() => null)
    const [skillsResult, mcpResult] = await Promise.all([
      this.client.request('skills/list', { cwds: cwd ? [cwd] : [] }).catch((error) => ({ error })),
      this.client.request('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', limit: 100 }).catch((error) => ({ error })),
    ])

    const skills = []
    const seenSkills = new Set()
    for (const entry of skillsResult?.data || []) {
      for (const skill of entry?.skills || []) {
        if (isHiddenRuntimeSkill(skill)) continue
        const item = toCatalogSkill(skill, this.bundledSkillsRoot)
        const key = `${item.name}:${item.path}`
        if (!item.name || seenSkills.has(key)) continue
        seenSkills.add(key)
        skills.push(item)
      }
    }

    const mcpStatuses = new Map()
    for (const server of mcpResult?.data || []) {
      const item = toCatalogMcpServer(server)
      if (item.name) mcpStatuses.set(item.name, item)
    }

    return {
      skills,
      mcpStatuses,
      errors: {
        skills: skillsResult?.error ? String(skillsResult.error?.message || skillsResult.error) : '',
        mcp: mcpResult?.error ? String(mcpResult.error?.message || mcpResult.error) : '',
      },
    }
  }

  async refreshMcpProbeStatuses(servers = [], mcpStatuses = new Map()) {
    await Promise.all(servers.map(async (server) => {
      const startup = this.mcpStartupStatuses.get(server.name)
      const status = mcpStatuses.get(server.name)
      if (
        server?.enabled === false ||
        server?.transport !== 'streamable_http' ||
        status?.toolCount > 0 ||
        startup?.status === 'failed'
      ) {
        return
      }

      const probe = await probeStreamableHttpMcp(server, this.fetch)
      if (probe?.status === 'failed') this.mcpStartupStatuses.set(server.name, probe)
    }))
  }

  async refreshBundledMcpPluginStatuses(servers = []) {
    await Promise.all(servers.map(async (server) => {
      if (server?.source !== 'bundled' || !server.plugin?.healthCheck) return
      const healthCheck = server.plugin.healthCheck
      if (healthCheck.type === 'tcp') {
        server.plugin.running = await probeTcpPort({
          host: healthCheck.host || '127.0.0.1',
          port: healthCheck.port,
        })
      }
    }))
  }

  listCapabilities(payload = {}) {
    return this.runtimeLifecycleQueue.then(() => this.listCapabilitiesNow(payload))
  }

  async listCapabilitiesNow(payload = {}) {
    const storedCapabilities = this.getCapabilities()
    const capabilities = this.getEffectiveCapabilities(storedCapabilities)
    const exposedMcpServers = publicMcpServers(capabilities.mcpServers)
    const settings = this.getSettings()
    const cwd = this.capabilityCwd(payload)
    const response = {
      ok: true,
      configured: settings.configured,
      running: Boolean(this.client?.started),
      activeTurn: this.activeTurn,
      recoveryState: this.recoveryState,
      runtime: {
        available: settings.runtime.available,
        reason: settings.runtime.reason,
      },
      mcpServers: exposedMcpServers.map((server) => ({ ...server, status: null })),
      skills: [],
      catalogAvailable: false,
      reason: '',
      errors: {},
    }

    if (!settings.configured) {
      response.reason = '请先在 Codex 设置中配置自定义渠道。'
      return response
    }
    if (!settings.runtime.available) {
      response.reason = settings.runtime.reason || 'Codex runtime 不可用。'
      return response
    }

    if (this.isTurnBusy()) {
      const runtime = this.cachedRuntimeCapabilities(cwd)
      await this.refreshBundledMcpPluginStatuses(capabilities.mcpServers)
      response.catalogAvailable = Boolean(runtime)
      response.running = Boolean(this.client?.started)
      response.reason = runtime
        ? 'Codex Agent 正在执行任务，已显示缓存的 MCP/Skill 状态。'
        : 'Codex Agent 正在执行任务，暂不刷新 MCP/Skill 状态。'
      response.errors = runtime?.errors || {}
      response.skills = runtime?.skills || []
      response.mcpServers = exposedMcpServers.map((server) => ({
        ...server,
        status: withMcpStartupStatus(
          runtime?.mcpStatuses?.get(server.name),
          this.mcpStartupStatuses.get(server.name),
          server.name
        ),
      }))
      return response
    }

    // Catalog reads must not replace the selected model/provider with defaults.
    if (!this.client) await this.ensureConfigured(cwd)
    const runtime = await this.fetchRuntimeCapabilities(cwd, { force: payload.refresh === true })
    await this.refreshMcpProbeStatuses(capabilities.mcpServers, runtime.mcpStatuses)
    await this.refreshBundledMcpPluginStatuses(capabilities.mcpServers)
    const internalNames = internalMcpServerNames(capabilities.mcpServers)
    response.catalogAvailable = true
    response.running = Boolean(this.client?.started)
    response.errors = runtime.errors
    response.skills = runtime.skills
    response.mcpServers = exposedMcpServers.map((server) => ({
      ...server,
      status: withMcpStartupStatus(
        runtime.mcpStatuses.get(server.name),
        this.mcpStartupStatuses.get(server.name),
        server.name
      ),
    }))

    for (const [name, status] of runtime.mcpStatuses) {
      if (internalNames.has(name)) continue
      if (response.mcpServers.some((server) => server.name === name)) continue
      response.mcpServers.push({
        name,
        enabled: true,
        transport: 'external',
        source: 'external',
        canEdit: false,
        canDelete: false,
        available: true,
        disabledTools: [],
        status: withMcpStartupStatus(status, this.mcpStartupStatuses.get(name), name),
      })
    }

    return response
  }

  applyCapabilityConfig(payload = {}) {
    return this.enqueueRuntimeLifecycle(() => this.applyCapabilityConfigNow(payload))
  }

  async applyCapabilityConfigNow(payload = {}) {
    const blocked = this.capabilityMutationBlocked()
    if (blocked) return blocked
    const settings = this.getSettings()
    if (!settings.configured || !settings.runtime.available) {
      return this.listCapabilitiesNow(payload)
    }

    const cwd = this.capabilityCwd(payload)
    const provider = selectProviderModel(settings.provider)
    const providerRegistry = createRuntimeProviderRegistry(settings.providers?.length ? settings.providers : [provider])
    const capabilities = this.getEffectiveCapabilities()
    const trustedProjects = cwd ? [cwd] : []

    if (this.client) {
      await this.restartClient({ provider, providerRegistry, runtime: settings.runtime, trustedProjects, capabilities })
    } else {
      await this.startClient({ provider, providerRegistry, runtime: settings.runtime, trustedProjects, capabilities })
    }
    await this.client.request('config/mcpServer/reload', undefined).catch(() => null)
    return this.listCapabilitiesNow({ projectPath: cwd })
  }

  async saveMcpServer(payload = {}) {
    const blocked = this.capabilityMutationBlocked()
    if (blocked) return blocked

    const server = payload.server || payload
    if (server?.source === 'bundled') throw new Error('内置 MCP 不能改写为用户 MCP。')
    const previousName = String(payload.previousName || '').trim()
    const nextName = String(server?.name || '').trim()
    const current = previousName && previousName.toLowerCase() !== nextName.toLowerCase()
      ? removeMcpServer(this.getCapabilities(), previousName)
      : this.getCapabilities()
    const next = upsertMcpServer(current, server)
    writeCapabilities({ userDataDir: this.userDataDir, capabilities: next })
    return this.applyCapabilityConfig(payload)
  }

  async deleteMcpServer(payload = {}) {
    const blocked = this.capabilityMutationBlocked()
    if (blocked) return blocked

    const capabilities = this.getCapabilities()
    const name = String(payload.name || '').trim()
    const userServer = capabilities.mcpServers.find((item) => item.name.toLowerCase() === name.toLowerCase())
    if (!userServer && this.findBundledMcpServer(name)) {
      throw new Error('内置 MCP 不能删除，只能停用。')
    }

    const next = removeMcpServer(capabilities, name)
    writeCapabilities({ userDataDir: this.userDataDir, capabilities: next })
    return this.applyCapabilityConfig(payload)
  }

  async setMcpServerEnabled(payload = {}) {
    const capabilities = this.getCapabilities()
    const server = capabilities.mcpServers.find((item) => item.name === payload.name)
    if (!server) {
      const bundledServer = this.findBundledMcpServer(payload.name)
      if (!bundledServer) throw new Error('MCP 服务不存在。')
      if (payload.enabled !== false && bundledServer.available === false) {
        throw new Error('内置 MCP 资源未生成，请先运行 MCP staging 或重新安装 Evai。')
      }
      if (payload.enabled !== false && bundledServer.plugin?.healthCheck) {
        await this.refreshBundledMcpPluginStatuses([bundledServer])
        if (bundledServer.plugin.running !== true) {
          throw new Error('请先安装并启动 SketchUp 插件。')
        }
      }
      const next = upsertBundledMcpOverride(capabilities, {
        name: bundledServer.name,
        enabled: payload.enabled !== false,
      })
      writeCapabilities({ userDataDir: this.userDataDir, capabilities: next })
      return this.applyCapabilityConfig(payload)
    }
    return this.saveMcpServer({
      ...payload,
      server: { ...server, enabled: payload.enabled !== false },
    })
  }

  async updateMcpDisabledTools(payload = {}) {
    const capabilities = this.getCapabilities()
    const server = capabilities.mcpServers.find((item) => item.name === payload.name)
    if (!server) {
      const bundledServer = this.findBundledMcpServer(payload.name)
      if (!bundledServer) throw new Error('MCP 服务不存在。')
      const next = upsertBundledMcpOverride(capabilities, {
        name: bundledServer.name,
        disabledTools: payload.disabledTools || [],
      })
      writeCapabilities({ userDataDir: this.userDataDir, capabilities: next })
      return this.applyCapabilityConfig(payload)
    }
    return this.saveMcpServer({
      ...payload,
      server: { ...server, disabledTools: payload.disabledTools || [] },
    })
  }

  async setSkillEnabled(payload = {}) {
    const blocked = this.capabilityMutationBlocked()
    if (blocked) return blocked
    if (isHiddenRuntimeSkill(payload) && payload.enabled !== false) {
      throw new Error('系统 ImageGen 已由 Evai 图像生成替代，不能启用。')
    }

    const cwd = this.capabilityCwd(payload)
    await this.ensureConfigured(cwd)
    const params = {
      enabled: payload.enabled !== false,
      path: payload.path || null,
      name: payload.path ? null : payload.name || null,
    }
    await this.client.request('skills/config/write', params)
    this.invalidateRuntimeCapabilitiesCache()
    let next = upsertSkillConfig(this.getCapabilities(), {
      path: payload.path,
      name: payload.name,
      enabled: payload.enabled !== false,
    })
    next = reconcileLegacyEvaiMediaOverride(next, this.bundledSkillsRoot)
    const mediaSkillName = evaiMediaSkillName(payload, this.bundledSkillsRoot)
    if (mediaSkillName) {
      const currentOverride = (next.bundledMcpOverrides || []).find(
        (override) => override.name === EVAI_IMAGEGEN_MCP_NAME
      )
      const disabledTools = new Set(currentOverride?.disabledTools || [])
      const toolName = EVAI_MEDIA_SKILL_TO_TOOL[mediaSkillName]
      if (payload.enabled === false) disabledTools.add(toolName)
      else disabledTools.delete(toolName)
      next = upsertBundledMcpOverride(next, {
        name: EVAI_IMAGEGEN_MCP_NAME,
        enabled: !Object.values(EVAI_MEDIA_SKILL_TO_TOOL).every((name) => disabledTools.has(name)),
        disabledTools: [...disabledTools],
      })
    }
    writeCapabilities({ userDataDir: this.userDataDir, capabilities: next })
    if (mediaSkillName) return this.applyCapabilityConfig(payload)
    return this.listCapabilities(payload)
  }

  async importSkill(payload = {}) {
    const blocked = this.capabilityMutationBlocked()
    if (blocked) return blocked

    const sourceDir = resolveSkillDirFromPath(payload.sourcePath)
    const sourceSkillPath = skillMarkdownPath(sourceDir)
    if (!fs.existsSync(sourceSkillPath)) {
      throw new Error('请选择包含 SKILL.md 的技能目录。')
    }

    const userSkillsRoot = getUserSkillsRoot(this.userDataDir)
    const skillName = readSkillNameFromMarkdown(sourceSkillPath) || path.basename(sourceDir)
    const targetDir = path.join(userSkillsRoot, safeSkillDirName(skillName))

    if (normalizePathForCompare(sourceDir) !== normalizePathForCompare(targetDir)) {
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true })
      fs.cpSync(sourceDir, targetDir, { recursive: true })
    }

    this.invalidateRuntimeCapabilitiesCache()
    if (this.client) await this.registerSkillRoots({ force: true }).catch(() => null)
    return this.listCatalog({ ...payload, refresh: true })
  }

  async readSkill(payload = {}) {
    const requestedPath = String(payload.path || '').trim()
    if (!requestedPath) throw new Error('缺少 Skill 路径。')

    const targetPath = path.resolve(requestedPath)
    const userSkillsRoot = getUserSkillsRoot(this.userDataDir)
    let allowed = isPathWithin(targetPath, userSkillsRoot)
    if (!allowed && this.bundledSkillsRoot) {
      allowed = isPathWithin(targetPath, this.bundledSkillsRoot)
    }

    if (!allowed) {
      const cwd = this.capabilityCwd(payload)
      await this.ensureConfigured(cwd)
      const runtime = await this.fetchRuntimeCapabilities(cwd)
      allowed = runtime.skills.some((skill) => (
        skill.path && normalizePathForCompare(skill.path) === normalizePathForCompare(targetPath)
      ))
    }

    if (!allowed) throw new Error('Skill 路径不在允许范围内。')

    const filePath = fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
      ? skillMarkdownPath(targetPath)
      : targetPath
    if (!fs.existsSync(filePath)) throw new Error('Skill 文件不存在。')

    return {
      ok: true,
      path: filePath,
      content: fs.readFileSync(filePath, 'utf8'),
      canUninstall: isPathWithin(filePath, userSkillsRoot),
    }
  }

  async openSkill(payload = {}) {
    const skill = await this.readSkill(payload)
    if (!this.shell?.openPath) return { ok: false, error: 'Electron shell is unavailable.' }
    const error = await this.shell.openPath(skill.path)
    return error ? { ok: false, error } : { ok: true, path: skill.path }
  }

  async uninstallSkill(payload = {}) {
    const blocked = this.capabilityMutationBlocked()
    if (blocked) return blocked

    const requestedPath = String(payload.path || '').trim()
    if (!requestedPath) throw new Error('缺少 Skill 路径。')
    const userSkillsRoot = getUserSkillsRoot(this.userDataDir)
    const skillDir = resolveSkillDirFromPath(requestedPath)

    if (!isPathWithin(skillDir, userSkillsRoot)) {
      throw new Error('只能卸载 Evai 个人目录中的 Skill。')
    }
    if (!fs.existsSync(skillMarkdownPath(skillDir))) {
      throw new Error('Skill 文件不存在。')
    }

    fs.rmSync(skillDir, { recursive: true, force: true })
    this.invalidateRuntimeCapabilitiesCache()
    if (this.client) await this.registerSkillRoots({ force: true }).catch(() => null)
    return this.listCapabilities(payload)
  }

  async openSkillsDirectory() {
    const dirPath = getUserSkillsRoot(this.userDataDir)
    if (!this.shell?.openPath) return { ok: false, error: 'Electron shell is unavailable.' }
    const error = await this.shell.openPath(dirPath)
    return error ? { ok: false, error } : { ok: true, path: dirPath }
  }

  async openMcpResource(payload = {}) {
    const requestedPath = String(payload.path || '').trim()
    if (!requestedPath) throw new Error('缺少 MCP 资源路径。')
    if (!this.bundledMcpRoots.length) throw new Error('内置 MCP 资源目录不可用。')

    const targetPath = path.resolve(requestedPath)
    if (!this.bundledMcpRoots.some((root) => isPathWithin(targetPath, root))) {
      throw new Error('只能打开 Evai 内置 MCP 资源。')
    }
    if (!fs.existsSync(targetPath)) throw new Error('MCP 资源不存在。')
    if (!this.shell?.openPath) return { ok: false, error: 'Electron shell is unavailable.' }
    const error = await this.shell.openPath(targetPath)
    return error ? { ok: false, error } : { ok: true, path: targetPath }
  }

  async downloadMcpResource(payload = {}) {
    const requestedPath = String(payload.path || '').trim()
    if (!requestedPath) throw new Error('缺少 MCP 资源路径。')
    if (!this.bundledMcpRoots.length) throw new Error('内置 MCP 资源目录不可用。')

    const sourcePath = path.resolve(requestedPath)
    if (!this.bundledMcpRoots.some((root) => isPathWithin(sourcePath, root))) {
      throw new Error('只能下载 Evai 内置 MCP 资源。')
    }
    if (!fs.existsSync(sourcePath)) throw new Error('MCP 资源不存在。')

    const filename = path.basename(sourcePath)
    const extension = path.extname(filename).replace(/^\./, '')
    const defaultDirectory = path.resolve(this.downloadsDir || path.join(os.homedir(), 'Downloads'))
    if (!this.dialog?.showSaveDialog) throw new Error('系统保存对话框不可用。')

    const result = await this.dialog.showSaveDialog({
      title: '选择插件保存位置',
      defaultPath: path.join(defaultDirectory, filename),
      buttonLabel: '保存',
      filters: extension
        ? [
          { name: `${extension.toUpperCase()} 文件`, extensions: [extension] },
          { name: '所有文件', extensions: ['*'] },
        ]
        : undefined,
    })
    if (result.canceled || !result.filePath) {
      return { ok: true, canceled: true, path: '' }
    }

    const destinationPath = path.resolve(result.filePath)
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true })
    fs.copyFileSync(sourcePath, destinationPath)
    return { ok: true, canceled: false, path: destinationPath }
  }

  async loginMcpServer(payload = {}) {
    const blocked = this.capabilityMutationBlocked()
    if (blocked) return blocked

    const cwd = this.capabilityCwd(payload)
    await this.ensureConfigured(cwd)
    await this.client.request('mcpServer/oauth/login', {
      name: payload.name,
      scopes: null,
      timeoutSecs: null,
    })
    this.invalidateRuntimeCapabilitiesCache()
    return this.listCapabilities(payload)
  }

  listCatalog(payload = {}) {
    return this.runtimeLifecycleQueue.then(() => this.listCatalogNow(payload))
  }

  async listCatalogNow(payload = {}) {
    const projectPath = String(payload.projectPath || '')
    const threadId = String(payload.threadId || '')
    const existing = threadId ? this.index.getThread(threadId) : null
    const cwd = existing?.projectPath || projectPath || this.index.listProjects().activeProjectPath || ''
    if (this.isTurnBusy()) {
      const runtime = this.cachedRuntimeCapabilities(cwd)
      const internalNames = internalMcpServerNames(this.getEffectiveCapabilities().mcpServers)
      const mcpServers = runtime
        ? [...runtime.mcpStatuses.values()].filter((server) => !internalNames.has(server.name))
        : []
      return { ok: true, skills: runtime?.skills || [], mcpServers }
    }
    // Reuse the configured runtime; querying skills does not select a model.
    if (!this.client) await this.ensureConfigured(cwd)
    const runtime = await this.fetchRuntimeCapabilities(cwd, { force: payload.refresh === true })
    const internalNames = internalMcpServerNames(this.getEffectiveCapabilities().mcpServers)
    const mcpServers = [...runtime.mcpStatuses.values()].filter((server) => !internalNames.has(server.name))

    return { ok: true, skills: runtime.skills, mcpServers }
  }

  searchFiles(payload = {}) {
    return this.runtimeLifecycleQueue.then(() => this.searchFilesNow(payload))
  }

  async searchFilesNow({ projectPath = '', threadId = '', query = '' } = {}) {
    const existing = threadId ? this.index.getThread(threadId) : null
    const cwd = existing?.projectPath || projectPath || this.index.listProjects().activeProjectPath || ''
    if (!cwd) return { ok: true, files: [] }
    if (!this.client) await this.ensureConfigured(cwd)
    const result = await this.client.request('fuzzyFileSearch', {
      query: String(query || ''),
      roots: [cwd],
      cancellationToken: null,
    })
    const files = (result?.files || []).map((file) => {
      const relativePath = String(file?.path || '')
      const root = String(file?.root || cwd)
      return {
        root,
        path: relativePath,
        absolutePath: path.isAbsolute(relativePath) ? relativePath : path.resolve(root, relativePath),
        fileName: String(file?.file_name || path.basename(relativePath)),
        matchType: String(file?.match_type || ''),
        score: Number(file?.score || 0),
        indices: Array.isArray(file?.indices) ? file.indices : null,
      }
    })
    return { ok: true, files }
  }

  schedulePendingInterrupt(threadId, turnId) {
    if (!turnId || this.activeTurnsByThread[threadId]?.status !== 'interrupting') return
    void Promise.resolve().then(() => {
      if (this.isActiveTurn(threadId, turnId) && this.activeTurnsByThread[threadId]?.status === 'interrupting') {
        return this.interruptTurn({ threadId, turnId })
      }
    }).catch(error => this.recordEvent({ method: 'warning', params: { threadId, turnId, warning: String(error?.message || error) } }))
  }

  interruptTurn(payload = {}) {
    const threadId = payload.threadId || this.pendingSubmissions.get(payload.submissionId)?.threadId || ''
    const key = threadId + ':' + (payload.turnId || this.activeTurnsByThread[threadId]?.turnId || payload.submissionId || '')
    const pending = this.interruptRequests.get(key)
    if (pending) return pending
    const request = this.interruptTurnNow(payload).finally(() => {
      if (this.interruptRequests.get(key) === request) this.interruptRequests.delete(key)
    })
    this.interruptRequests.set(key, request)
    return request
  }

  async interruptTurnNow({ threadId, turnId, submissionId } = {}) {
    const replacement = threadId && [...this.pendingSubmissions.values()].find(submission => submission.ownerThreadId === threadId)
    if (replacement) {
      replacement.cancelled = true
      if (replacement.threadId) {
        this.cancellationEpochByThread.set(threadId, (this.cancellationEpochByThread.get(threadId) || 0) + 1)
        this.pauseFollowUpQueue(threadId, 'interrupted')
        threadId = replacement.threadId
      }
    }
    if (submissionId) {
      const submission = this.pendingSubmissions.get(submissionId)
      if (!submission) return { ok: true }
      submission.cancelled = true
      threadId = submission.threadId || threadId
      if (!threadId) return { ok: true }
    }
    const targetThreadId = threadId || (Object.keys(this.activeTurnsByThread).length === 1 ? this.activeTurn?.threadId : '')
    if (!targetThreadId) return { ok: false, code: 'missing_thread' }
    const active = this.activeTurnsByThread[targetThreadId]
    if (turnId && active?.turnId && turnId !== active.turnId) throw new Error('要中断的任务已变更，请刷新状态后重试。')
    // A renderer may already know the new thread while its first submission
    // is still naming/preparing, before an active turn exists.
    for (const submission of this.pendingSubmissions.values()) {
      if (submission.threadId === targetThreadId) submission.cancelled = true
    }
    this.cancellationEpochByThread.set(targetThreadId, (this.cancellationEpochByThread.get(targetThreadId) || 0) + 1)
    const targetTurnId = turnId || active?.turnId
    const descendants = new Set([targetThreadId])
    const children = []
    const candidates = this.subAgentRuntimeSnapshot()
    let changed = true
    while (changed) {
      changed = false
      for (const agent of candidates) {
        if (descendants.has(agent.agentId) || !descendants.has(agent.parentThreadId)) continue
        if (agent.parentThreadId === targetThreadId && targetTurnId && agent.parentTurnId !== targetTurnId) continue
        descendants.add(agent.agentId)
        if (!SUB_AGENT_TERMINAL_STATUSES.has(agent.status)) children.push(agent)
        changed = true
      }
    }
    this.pauseFollowUpQueue(targetThreadId, 'interrupted')
    this.cancelImageModelSelections({ threadId: targetThreadId, turnId: targetTurnId, error: 'turn_interrupted' })
    this.cancelVideoModelSelections({ threadId: targetThreadId, turnId: targetTurnId, error: 'turn_interrupted' })
    for (const run of this.configuredWorkflowRuns.values()) {
      if (run.threadId === targetThreadId && (!targetTurnId || !run.turnId || run.turnId === targetTurnId)) run.controller.abort()
    }
    const client = this.client
    client?.cancelDynamicToolsForTurn?.(targetThreadId, targetTurnId)
    if (!client) {
      for (const child of children) this.updateSubAgentThreadStatus(child.agentId, 'interrupted')
      return { ok: true }
    }
    if (!active && !children.length) return { ok: true }
    if (active && !targetTurnId) {
      active.status = 'interrupting'
      active.lastAction = '正在停止'
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
      // Acceptance or turn/started will schedule the exact interruption.
      return { ok: false, code: 'interrupt_pending', error: '正在等待任务提交确认后停止。' }
    }
    if (active) this.activeTurnsByThread[targetThreadId] = { ...active, status: 'interrupting', lastAction: '正在停止' }
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    const completion = active && targetTurnId ? this.waitForTurnCompletion(targetThreadId, targetTurnId, 15000) : Promise.resolve(true)
    const parentInterrupt = active && targetTurnId
      ? Promise.resolve(client.request('turn/interrupt', { threadId: targetThreadId, turnId: targetTurnId }, 5000)).then(() => null, error => error)
      : Promise.resolve(null)
    let childFailure = false
    for (const child of children) {
      try {
        const snapshot = await client.request('thread/read', { threadId: child.agentId, includeTurns: true })
        const turns = snapshot?.thread?.turns || []
        const running = turns.findLast(turn => !['completed', 'failed', 'interrupted'].includes(turn.status))
        if (running?.id) {
          client.cancelDynamicToolsForTurn?.(child.agentId, running.id)
          await client.request('turn/interrupt', { threadId: child.agentId, turnId: running.id }, 5000)
          const confirmed = await client.request('thread/read', { threadId: child.agentId, includeTurns: true })
          const latest = confirmed?.thread?.turns?.find(turn => turn.id === running.id)
          if (latest && ['completed', 'failed', 'interrupted'].includes(latest.status)) this.updateSubAgentThreadStatus(child.agentId, latest.status)
          else childFailure = true
        } else this.updateSubAgentThreadStatus(child.agentId, 'interrupted')
      } catch { childFailure = true }
    }
    const interruptError = await parentInterrupt
    if (interruptError) {
      const error = interruptError
      this.resolveTurnCompletion(targetThreadId, targetTurnId, null)
      if (this.client !== client || !this.isActiveTurn(targetThreadId, targetTurnId)) return { ok: true }
      if (await this.stopUnresponsiveTurn(client, targetThreadId, descendants, active || null)) return { ok: true }
      this.reconcileThreadStatus(targetThreadId, { type: 'idle' })
      return { ok: false, code: 'interrupt_failed', error: String(error?.message || error) }
    }
    const completed = await completion
    if ((!completed && this.client === client && this.isActiveTurn(targetThreadId, targetTurnId)) || childFailure) {
      if (await this.stopUnresponsiveTurn(client, targetThreadId, descendants, active || null)) return { ok: true }
      this.reconcileThreadStatus(targetThreadId, { type: 'idle' })
      return { ok: false, code: 'interrupt_timeout', error: '尚未确认该会话已停止，请稍后重试。' }
    }
    this.finalizeDeferredParentTerminal(targetThreadId, targetTurnId)
    this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
    return { ok: true }
  }

  async stopUnresponsiveTurn(client, threadId, owners = new Set([threadId]), expectedTurn = this.activeTurnsByThread[threadId]) {
    if (this.client !== client) return !this.activeTurnsByThread[threadId]
    const current = this.activeTurnsByThread[threadId]
    if (current && (!expectedTurn || current.turnId !== expectedTurn.turnId || current.startedAt !== expectedTurn.startedAt)) return false
    // Check and fence synchronously: this may run inside a lifecycle operation
    // already waiting for Stop, so enqueueing here would deadlock that operation.
    if (this.recoveryState || Object.keys(this.activeTurnsByThread).some(id => !owners.has(id)) ||
      this.subAgentRuntimeSnapshot().some(agent => !SUB_AGENT_TERMINAL_STATUSES.has(agent.status) && !owners.has(agent.agentId)) ||
      [...this.submittingByThread.keys()].some(id => !owners.has(id)) ||
      [...this.pendingSubmissions.values()].some(submission => !submission.cancelled && !owners.has(submission.threadId))) return false
    this.expectedClientStops.add(client)
    let deadline
    try {
      await Promise.race([client.stop(), new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('后台停止未在 45 秒内完成')), 45_000)
      })])
      if (!client.transportClosed) return false
      if (this.client === client) this.handleClientExit(client, { expected: true })
      this.recordEvent({ method: 'codex-agent/status', params: this.getStatus() })
      return true
    } catch (error) {
      // Transport closure confirms shutdown even if optional proxy cleanup stalls.
      if (client.transportClosed) {
        if (this.client === client) this.handleClientExit(client, { expected: true })
        return true
      }
      this.recordEvent({ method: 'warning', params: { threadId, source: 'stall_recovery', message: `停止后台失败：${String(error?.message || error)}` } })
      return false
    } finally {
      clearTimeout(deadline)
      if (this.client === client && !client.transportClosed) this.expectedClientStops.delete(client)
    }
  }

  setThreadPinned({ threadId, pinned }) {
    if (typeof pinned !== 'boolean') throw new Error('置顶状态无效。')
    return { ok: true, thread: this.index.setThreadPinned(threadId, pinned) }
  }

  async renameThread({ threadId, title }) {
    const existing = this.index.getThread(threadId)
    if (!existing) throw new Error('线程不存在。')
    await this.ensureConfigured(existing.projectPath)
    await this.client.request('thread/name/set', { threadId, name: String(title || '').trim() })
    this.index.renameThread(threadId, title)
    return { ok: true }
  }

  deleteThread(payload) {
    const { threadId } = payload
    this.removingThreads.add(threadId)
    for (const submission of this.pendingSubmissions.values()) if (submission.threadId === threadId || submission.ownerThreadId === threadId) submission.cancelled = true
    return this.enqueueThreadOperation(threadId, () => this.deleteThreadNow(payload)).finally(() => this.removingThreads.delete(threadId))
  }

  async deleteThreadNow({ threadId }) {
    if (this.isTurnBusy(threadId)) {
      const stopped = await this.interruptTurn({ threadId })
      if (!stopped.ok) return stopped
    }
    this.clientThreadIds.delete(threadId)
    this.clientThreadProviders.delete(threadId)
    this.clientThreadModelConfigs.delete(threadId)
    for (const run of this.configuredWorkflowRuns.values()) if (run.threadId === threadId) run.controller.abort()
    this.cancelImageModelSelections({ threadId, error: 'thread_deleted' })
    this.cancelVideoModelSelections({ threadId, error: 'thread_deleted' })
    clearQueuedFollowUps(this.userDataDir, threadId)
    if (this.client) {
      await this.client.request('thread/delete', { threadId }).catch(() => null)
    }
    this.index.deleteThread(threadId)
    removeThreadAttachments({ userDataDir: this.userDataDir, threadId })
    return { ok: true }
  }

  archiveThread(payload) {
    const { threadId } = payload
    this.removingThreads.add(threadId)
    for (const submission of this.pendingSubmissions.values()) if (submission.threadId === threadId || submission.ownerThreadId === threadId) submission.cancelled = true
    return this.enqueueThreadOperation(threadId, () => this.archiveThreadNow(payload)).finally(() => this.removingThreads.delete(threadId))
  }

  async archiveThreadNow({ threadId }) {
    if (this.isTurnBusy(threadId)) {
      const stopped = await this.interruptTurn({ threadId })
      if (!stopped.ok) return stopped
    }
    this.clientThreadIds.delete(threadId)
    this.clientThreadProviders.delete(threadId)
    this.clientThreadModelConfigs.delete(threadId)
    for (const run of this.configuredWorkflowRuns.values()) if (run.threadId === threadId) run.controller.abort()
    this.cancelImageModelSelections({ threadId, error: 'thread_archived' })
    this.cancelVideoModelSelections({ threadId, error: 'thread_archived' })
    clearQueuedFollowUps(this.userDataDir, threadId)
    if (this.client) {
      await this.client.request('thread/archive', { threadId }).catch(() => null)
    }
    this.index.deleteThread(threadId)
    return { ok: true }
  }

  resolveOpenPath(targetPath, context = {}) {
    const requestedPath = stripOpenPathLineInfo(targetPath)
    if (!requestedPath) return ''
    if (path.isAbsolute(requestedPath)) return path.resolve(requestedPath)

    const thread = context.threadId ? this.index.getThread(context.threadId) : null
    const rootPath = thread?.projectPath || context.projectPath || this.index.listProjects().activeProjectPath
    if (!rootPath) return ''

    return path.resolve(rootPath, requestedPath)
  }

  resolveExistingPath(targetPath, context = {}) {
    const normalized = this.resolveOpenPath(targetPath, context)
    if (!normalized || !fs.existsSync(normalized)) {
      return { ok: false, error: 'Path not found.' }
    }

    try {
      return {
        ok: true,
        path: normalized,
        isDirectory: fs.statSync(normalized).isDirectory(),
      }
    } catch {
      return { ok: false, error: 'Path not found.' }
    }
  }

  async openPath(targetPath, context = {}) {
    const resolved = this.resolveExistingPath(targetPath, context)
    if (!resolved.ok) return resolved
    if (!this.shell?.openPath) {
      return { ok: false, error: 'Electron shell is unavailable.' }
    }
    const error = await this.shell.openPath(resolved.path)
    return error ? { ok: false, error } : { ok: true }
  }

  exportDiagnostics() {
    return exportDiagnostics({
      userDataDir: this.userDataDir,
      status: this.getStatus(),
      events: this.recentEvents,
      runtime: this.runtime,
    })
  }

  async testConfig(fields) {
    const provider = normalizeCodexProvider({
      url: fields?.apiUrl,
      api_key: fields?.apiKey,
      provider_type: 'openai-compatible',
      models: { [String(fields?.modelName || '').trim()]: { type: 'model' } },
    })
    if (!provider) throw new Error('请填写 API 地址、API Key 和模型名称。')

    const runtime = this.resolveRuntime()
    if (!runtime.available) throw new Error(runtime.reason)

    const codexHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evai-codex-agent-test-'))
    writeCodexConfig({ userDataDir: this.userDataDir, codexHomeDir, provider })
    const client = new CodexAppServerClient({ runtime, codexHomeDir, apiKey: provider.apiKey })
    try {
      await client.start()
      await client.request('model/list', { includeHidden: true, limit: 5 }, 10000)
      return { ok: true, message: 'Codex app-server 启动和配置读取正常。' }
    } finally {
      await client.stop()
      fs.rmSync(codexHomeDir, { recursive: true, force: true })
    }
  }
}

module.exports = {
  CodexAgentService,
  toCatalogSkill,
}
