const MODEL_FILE_EXTENSIONS = new Set([
  '.safetensors',
  '.ckpt',
  '.pt',
  '.pth',
  '.pt2',
  '.bin',
  '.pkl',
  '.sft',
  '.onnx',
  '.gguf',
])

// ComfyUI maps these legacy directory names to the same logical model
// folders. Keep both spellings available when checking an installed model.
const MODEL_DIRECTORY_ALIASES = Object.freeze({
  text_encoders: Object.freeze(['text_encoders', 'clip']),
  clip: Object.freeze(['text_encoders', 'clip']),
  diffusion_models: Object.freeze(['diffusion_models', 'unet']),
  unet: Object.freeze(['diffusion_models', 'unet']),
  controlnet: Object.freeze(['controlnet', 't2i_adapter']),
  t2i_adapter: Object.freeze(['controlnet', 't2i_adapter']),
})

function modelDirectoryVariants(directory) {
  const normalized = String(directory || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) return []
  const [head, ...rest] = normalized.split('/')
  const aliases = MODEL_DIRECTORY_ALIASES[head] || [head]
  return aliases.map((alias) => [alias, ...rest].filter(Boolean).join('/'))
}

// ComfyUI frontend 1.49.6 modelNodeMappings, plus loaders present in the
// environment that expose the same folder contract but are not mapped there.
const MODEL_INPUT_MAPPINGS = [
  // Core ComfyUI loaders (nodes.py).
  ['checkpoints', 'CheckpointLoader', 'ckpt_name'],
  ['checkpoints', 'CheckpointLoaderSimple', 'ckpt_name'],
  ['checkpoints', 'unCLIPCheckpointLoader', 'ckpt_name'],
  ['checkpoints', 'ImageOnlyCheckpointLoader', 'ckpt_name'],
  ['diffusers', 'DiffusersLoader', 'model_path'],
  ['loras', 'LoraLoader', 'lora_name'],
  ['loras', 'LoraLoaderModelOnly', 'lora_name'],
  ['loras', 'CreateHookLora', 'lora_name'],
  ['loras', 'CreateHookLoraModelOnly', 'lora_name'],
  ['loras', 'LoraLoaderBypass', 'lora_name'],
  ['loras', 'LoraLoaderBypassModelOnly', 'lora_name'],
  ['loras', 'TrainLoraNode', 'existing_lora'],
  ['checkpoints', 'CreateHookModelAsLora', 'ckpt_name'],
  ['checkpoints', 'CreateHookModelAsLoraModelOnly', 'ckpt_name'],
  ['vae', 'VAELoader', 'vae_name'],
  ['controlnet', 'ControlNetLoader', 'control_net_name'],
  ['controlnet', 'DiffControlNetLoader', 'control_net_name'],
  ['diffusion_models', 'UNETLoader', 'unet_name'],
  ['diffusion_models', 'UnetLoaderGGUF', 'unet_name'],
  ['upscale_models', 'UpscaleModelLoader', 'model_name'],
  ['style_models', 'StyleModelLoader', 'style_model_name'],
  ['gligen', 'GLIGENLoader', 'gligen_name'],
  ['clip_vision', 'CLIPVisionLoader', 'clip_name'],
  ['text_encoders', 'CLIPLoader', 'clip_name'],
  ['text_encoders', 'CLIPLoaderGGUF', 'clip_name'],
  ['text_encoders', 'DualCLIPLoader', 'clip_name1'],
  ['text_encoders', 'DualCLIPLoader', 'clip_name2'],
  ['text_encoders', 'TripleCLIPLoader', 'clip_name1'],
  ['text_encoders', 'TripleCLIPLoader', 'clip_name2'],
  ['text_encoders', 'TripleCLIPLoader', 'clip_name3'],
  ['text_encoders', 'QuadrupleCLIPLoader', 'clip_name1'],
  ['text_encoders', 'QuadrupleCLIPLoader', 'clip_name2'],
  ['text_encoders', 'QuadrupleCLIPLoader', 'clip_name3'],
  ['text_encoders', 'QuadrupleCLIPLoader', 'clip_name4'],
  ['audio_encoders', 'AudioEncoderLoader', 'audio_encoder_name'],
  ['model_patches', 'ModelPatchLoader', 'name'],
  ['latent_upscale_models', 'LatentUpscaleModelLoader', 'model_name'],
  ['latent_upscale_models', 'MiniMaxH3LearnedLatentUpscaleT8Advanced', 'model_name'],
  ['hypernetworks', 'HypernetworkLoader', 'hypernetwork_name'],
  ['photomaker', 'PhotoMakerLoader', 'photomaker_model_name'],
  ['checkpoints', 'LTXVAudioVAELoader', 'ckpt_name'],
  ['text_encoders', 'LTXAVTextEncoderLoader', 'text_encoder'],
  ['checkpoints', 'LTXAVTextEncoderLoader', 'ckpt_name'],
  ['animatediff_models', 'ADE_LoadAnimateDiffModel', 'model_name'],
  ['animatediff_motion_lora', 'ADE_AnimateDiffLoRALoader', 'name'],
  ['sam2', 'DownloadAndLoadSAM2Model', 'model'],
  ['sams', 'SAMLoader', 'model_name'],
  ['depthanything3', 'DownloadAndLoadDepthAnythingV3Model', 'model'],
  ['geometry_estimation', 'LoadDA3Model', 'model_name'],
  ['ipadapter', 'IPAdapterModelLoader', 'ipadapter_file'],
  ['nlf', 'LoadNLFModel', 'nlf_model'],
  ['SEEDVR2', 'SeedVR2LoadDiTModel', 'model'],
  ['SEEDVR2', 'SeedVR2LoadVAEModel', 'model'],
  ['LLM/checkpoints', 'LoadChatGLM3', 'chatglm3_checkpoint'],
  ['mimicmotion', 'DownloadAndLoadMimicMotionModel', 'model'],
  ['rife', 'RIFE VFI', 'ckpt_name'],
  ['UltraShape', 'UltraShapeLoadModel', 'checkpoint'],
  ['detection', 'OnnxDetectionModelLoader', 'yolo_model'],
  ['detection', 'LoadMediaPipeFaceLandmarker', 'model_name'],
  ['checkpoints', 'DynamiCrafterModelLoader', 'ckpt_name'],
  ['controlnet', 'DynamiCrafterCNLoader', 'ckpt_name'],
  ['inpaint', 'INPAINT_LoadInpaintModel', 'model_name'],
  ['inpaint', 'INPAINT_LoadFooocusInpaint', 'head'],
  ['inpaint', 'INPAINT_LoadFooocusInpaint', 'patch'],
  ['yolo', 'LayerMask: ObjectDetectorYOLO8', 'yolo_model'],
  ['background_removal', 'LoadBackgroundRemovalModel', 'bg_removal_name'],
  ['frame_interpolation', 'FrameInterpolationModelLoader', 'model_name'],
  ['film', 'FILM VFI', 'ckpt_name'],
  ['diffusion_models', 'MelBandRoFormerModelLoader', 'model_name'],
  ['geometry_estimation', 'LoadMoGeModel', 'model_name'],
  ['optical_flow', 'OpticalFlowLoader', 'model_name'],
  ['loras', 'WanVideoLoraSelect', 'lora'],
  ['loras', 'LTXICLoRALoaderModelOnly', 'lora_name'],
]

const DIRECTORY_BY_INPUT = new Map(
  MODEL_INPUT_MAPPINGS.map(([directory, classType, inputName]) => [
    `${classType}::${inputName}`,
    directory,
  ])
)

const STRICT_MODEL_INPUT = /^(?:model(?:_id|_name|_file|_path)?|repo_id|pretrained_model_name_or_path|weights?(?:_name|_file|_path)?|checkpoint|ckpt_name|lora(?:_name|_file)?|vae_name|unet_name|clip_name|control_?net_name|style_model_name|gligen_name|ipadapter_file|audio_encoder_name|yolo_model|nlf_model|chatglm3_checkpoint|head|patch)$/i

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isModelFileName(name) {
  const lower = String(name || '').toLowerCase()
  return [...MODEL_FILE_EXTENSIONS].some((extension) => lower.endsWith(extension))
}

function slug(value) {
  return String(value || '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'model'
}

function isLinkValue(value) {
  return Array.isArray(value) && value.length === 2 &&
    (typeof value[0] === 'string' || typeof value[0] === 'number') &&
    Number.isInteger(Number(value[1]))
}

function inputDefinition(nodeDefinition, inputName) {
  const input = isRecord(nodeDefinition?.input) ? nodeDefinition.input : {}
  const required = isRecord(input.required) ? input.required : {}
  const optional = isRecord(input.optional) ? input.optional : {}
  return required[inputName] ?? optional[inputName]
}

function comboOptions(definition) {
  if (Array.isArray(definition)) {
    if (Array.isArray(definition[0])) return definition[0]
    if (definition[0] === 'COMBO' && isRecord(definition[1])) {
      return comboOptions(definition[1])
    }
    return null
  }
  if (!isRecord(definition)) return null
  for (const key of ['options', 'values', 'choices', 'enum']) {
    if (Array.isArray(definition[key])) return definition[key]
    if (isRecord(definition[key])) {
      const nested = comboOptions(definition[key])
      if (nested !== null) return nested
    }
  }
  return null
}

function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function safeOptions(values) {
  if (!Array.isArray(values)) return []
  return values.filter((value) =>
    typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
  )
}

function isModelPlaceholder(value) {
  const normalized = String(value || '').trim().toLowerCase()
  return normalized === 'none' || normalized === '[none]' || normalized.startsWith('.none') || normalized.startsWith('.use_ckpt_')
}

function normalizeModelChoice(value) {
  const normalized = String(value || '').trim().replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function modelChoiceEquals(left, right) {
  return normalizeModelChoice(left) === normalizeModelChoice(right)
}

function fallbackParameterType(inputName, value) {
  if (/(^|_)seed($|_)/i.test(inputName)) return 'seed'
  if (/prompt|text|positive|negative/i.test(inputName) && typeof value === 'string') return 'prompt'
  if (/image|img|mask/i.test(inputName)) return 'image'
  if (STRICT_MODEL_INPUT.test(inputName)) return 'model'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return 'string'
}

function workflowInputDefinition({ classType, inputName, value, nodeDefinition }) {
  const definition = inputDefinition(nodeDefinition, inputName)
  const config = Array.isArray(definition) && isRecord(definition[1]) ? definition[1] : {}
  const options = safeOptions(comboOptions(definition))
  const combo = comboOptions(definition) !== null
  const widgetType = combo
    ? 'COMBO'
    : Array.isArray(definition) && typeof definition[0] === 'string'
      ? definition[0]
      : 'UNKNOWN'
  const modelDirectory = DIRECTORY_BY_INPUT.get(`${classType}::${inputName}`) || null
  const upload = config.image_upload === true || config.animated_image_upload === true
    ? 'image'
    : config.video_upload === true
      ? 'video'
      : config.audio_upload === true
        ? 'audio'
        : config.mesh_upload === true
          ? 'mesh'
          : null

  let parameterType
  if (modelDirectory || STRICT_MODEL_INPUT.test(inputName)) parameterType = 'model'
  else if (upload === 'image') parameterType = 'image'
  else if (widgetType === 'INT') {
    parameterType = /(^|_)seed($|_)/i.test(inputName)
      ? 'seed'
      : 'integer'
  } else if (widgetType === 'FLOAT') parameterType = 'number'
  else if (widgetType === 'BOOLEAN') parameterType = 'boolean'
  else if (widgetType === 'STRING') {
    parameterType = config.multiline === true || config.dynamicPrompts === true
      ? 'prompt'
      : 'string'
  } else if (widgetType === 'COMBO') parameterType = 'enum'
  else parameterType = fallbackParameterType(inputName, value)

  const validation = {}
  if (parameterType === 'integer' || parameterType === 'number' || parameterType === 'seed') {
    const minimum = finiteNumber(config.min)
    const maximum = finiteNumber(config.max)
    const step = finiteNumber(config.step)
    if (minimum !== undefined) validation.minimum = minimum
    if (maximum !== undefined) validation.maximum = maximum
    if (step !== undefined && step > 0) validation.step = step
  } else if (parameterType === 'enum') {
    validation.values = options
  }

  return {
    parameterType,
    widgetType,
    validation,
    options,
    required: Boolean(isRecord(nodeDefinition?.input?.required) &&
      Object.prototype.hasOwnProperty.call(nodeDefinition.input.required, inputName)),
    multiline: config.multiline === true,
    dynamicPrompts: config.dynamicPrompts === true,
    labelOn: typeof config.label_on === 'string' ? config.label_on : '',
    labelOff: typeof config.label_off === 'string' ? config.label_off : '',
    upload,
    modelDirectory,
  }
}

function collectEmbeddedModels(workflow) {
  const result = []
  const visited = new Set()

  function visit(value) {
    if (!isRecord(value) || visited.has(value)) return
    visited.add(value)

    if (Array.isArray(value.models)) {
      for (const model of value.models) {
        if (!isRecord(model) || typeof model.name !== 'string') continue
        result.push(model)
      }
    }

    if (Array.isArray(value.nodes)) {
      for (const node of value.nodes) {
        if (!isRecord(node)) continue
        visit(node.properties)
      }
    }

    const definitions = value.definitions
    if (isRecord(definitions) && Array.isArray(definitions.subgraphs)) {
      for (const subgraph of definitions.subgraphs) visit(subgraph)
    }
  }

  visit(workflow)
  return result
}

function embeddedMetadataFor(models, filename, directory) {
  const exact = models.find((model) =>
    modelChoiceEquals(model.name, filename) && directory && model.directory === directory
  )
  const fallback = models.find((model) => modelChoiceEquals(model.name, filename))
  const model = exact || fallback
  if (!model) return null
  return {
    url: typeof model.url === 'string' ? model.url : '',
    directory: typeof model.directory === 'string' ? model.directory : '',
    hash: typeof model.hash === 'string' ? model.hash : '',
    hashType: typeof model.hash_type === 'string' ? model.hash_type : '',
  }
}

function analyzeWorkflowModels({ apiWorkflow, uiWorkflow, objectInfo }) {
  if (!isRecord(apiWorkflow)) throw new TypeError('apiWorkflow must be an object')
  if (!isRecord(objectInfo)) throw new TypeError('objectInfo must be an object')
  if (uiWorkflow !== undefined && uiWorkflow !== null && !isRecord(uiWorkflow)) {
    throw new TypeError('uiWorkflow must be an object when provided')
  }

  const embeddedModels = collectEmbeddedModels(uiWorkflow)
  const missingNodeTypes = new Set()
  const candidateMap = new Map()
  const blockers = []
  const inputDefinitions = {}
  const usedOutputs = new Set()
  for (const node of Object.values(apiWorkflow)) {
    for (const value of Object.values(isRecord(node?.inputs) ? node.inputs : {})) {
      if (isLinkValue(value)) usedOutputs.add(JSON.stringify([String(value[0]), Number(value[1])]))
    }
  }

  for (const [nodeId, rawNode] of Object.entries(apiWorkflow)) {
    if (!isRecord(rawNode)) continue
    const classType = String(rawNode.class_type || '').trim()
    const inputs = isRecord(rawNode.inputs) ? rawNode.inputs : {}
    const nodeDefinition = isRecord(objectInfo[classType]) ? objectInfo[classType] : null

    if (!nodeDefinition && classType) {
      if (!missingNodeTypes.has(classType)) {
        blockers.push({ code: 'MISSING_NODE', classType })
      }
      missingNodeTypes.add(classType)
    }

    inputDefinitions[String(nodeId)] = {}
    for (const [inputName, value] of Object.entries(inputs)) {
      if (isLinkValue(value)) continue
      inputDefinitions[String(nodeId)][inputName] = workflowInputDefinition({
        classType,
        inputName,
        value,
        nodeDefinition,
      })
      // LoadImage supplies MASK from the uploaded image's inverse alpha channel;
      // it is an output, not a separate configurable input.
      if (classType === 'LoadImage' && inputName === 'image' &&
          usedOutputs.has(JSON.stringify([String(nodeId), 1]))) {
        inputDefinitions[String(nodeId)][inputName].requiresMask = true
      }
    }

    for (const [inputName, value] of Object.entries(inputs)) {
      if (typeof value !== 'string' || !value.trim() || isLinkValue(value)) continue
      const filename = value.trim()
      const definition = inputDefinition(nodeDefinition, inputName)
      const options = comboOptions(definition)
      const mappedDirectory = DIRECTORY_BY_INPUT.get(`${classType}::${inputName}`) || null
      if (mappedDirectory && isModelPlaceholder(filename)) continue
      const embedded = embeddedMetadataFor(embeddedModels, filename, mappedDirectory)
      const officialFileCandidate = isModelFileName(filename)
      const strictInputCandidate = STRICT_MODEL_INPUT.test(inputName)

      if (!officialFileCandidate && !mappedDirectory && !embedded && !strictInputCandidate) continue

      const targetDirectory = embedded?.directory || mappedDirectory
      const detection = officialFileCandidate && options
        ? 'official-combo'
        : embedded
          ? 'embedded-metadata'
          : mappedDirectory
            ? 'strict-mapped-input'
            : 'strict-model-input'
      // COMBO options may include models downloaded on first use. Only the
      // service's asynchronous file check can establish installation.
      const installed = null
      const key = `${targetDirectory || '?'}::${filename}`
      const reference = { nodeId: String(nodeId), classType, inputName }
      const existing = candidateMap.get(key)

      if (existing) {
        if (!existing.references.some((item) =>
          item.nodeId === reference.nodeId && item.inputName === reference.inputName
        )) {
          existing.references.push(reference)
        }
        continue
      }

      const baseModelId = slug(filename)
      const usedModelIds = new Set([...candidateMap.values()].map((candidate) => candidate.modelId))
      let modelId = baseModelId
      if (usedModelIds.has(modelId)) {
        const directoryId = slug(targetDirectory || 'model')
        modelId = `${directoryId}-${baseModelId}`
        let suffix = 2
        while (usedModelIds.has(modelId)) modelId = `${directoryId}-${baseModelId}-${suffix++}`
      }
      candidateMap.set(key, {
        modelId,
        filename,
        targetDirectory: targetDirectory || null,
        installed,
        detection,
        references: [reference],
        ...(embedded ? { embedded } : {}),
      })
    }
  }

  const models = [...candidateMap.values()]
  for (const model of models) {
    if (!model.targetDirectory) {
      blockers.push({
        code: 'MODEL_DIRECTORY_UNRESOLVED',
        filename: model.filename,
        references: model.references,
      })
    }
  }

  return {
    models,
    missingNodeTypes: [...missingNodeTypes].sort(),
    blockers,
    inputDefinitions,
  }
}

module.exports = {
  MODEL_FILE_EXTENSIONS,
  MODEL_DIRECTORY_ALIASES,
  MODEL_INPUT_MAPPINGS,
  analyzeWorkflowModels,
  isModelFileName,
  modelDirectoryVariants,
  modelChoiceEquals,
  normalizeModelChoice,
}
