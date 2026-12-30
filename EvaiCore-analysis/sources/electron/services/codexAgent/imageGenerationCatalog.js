const { readImageModelCatalog } = require('./imageModelCatalog')
const { compareWorkflowPreference } = require('./workflowDiscoveryContract')

// Published group identities stay stable across names, versions and VRAM variants.
// This selector policy is independent of the complete ComfyUI discovery directory.
const IMAGE_GENERATION_WORKFLOW_IDS = new Set([
  'comfyui-workflow:group:group-1b100da4-088d-4cae-a2f8-d2526fe7be0d', // Flux2-klein
  'comfyui-workflow:group:group-948ea84a-0bc4-40da-b626-7a5bb4657054', // Qwen-image2.1
])

function imageGenerationCatalog(workflowModels) {
  const localModels = workflowModels
    .filter(model => IMAGE_GENERATION_WORKFLOW_IDS.has(model.id))
    .sort(compareWorkflowPreference)
  return [
    ...localModels,
    ...readImageModelCatalog().filter(model => !model.local && model.id !== 'comfyui-flux2'),
  ]
}

module.exports = { imageGenerationCatalog }
