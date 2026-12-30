module.exports = {
  commandQueue: require('./comfyUICommandQueue'),
  control: require('./comfyUIControlPrimitives'),
  environment: require('./comfyUIEnvironmentManager'),
  catalog: require('./catalogRepository'),
  health: require('./comfyUIHealthPrimitives'),
  manager: require('./comfyUIManager'),
  modelRepository: require('./comfyUIModelRepository'),
  supervisor: require('./comfyUISupervisor'),
  workflowCatalog: require('./workflowCatalogRepository'),
  workflowService: require('./comfyUIWorkflowService'),
}
