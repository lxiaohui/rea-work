const { normalizeWorkflowImageToolbar } = require('./workflowImageToolbar')

const WORKFLOW_UI_FILE = 'workflow-ui.json'
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const releaseKey = entry => `${entry.workflowId}@${entry.version}`

// Presentation-only extensions live outside the strict directory used by shipped clients.
function splitWorkflowCatalogUi(source) {
  const workflows = {}
  const catalog = { ...source, workflows: source.workflows.map(entry => {
    const { imageToolbar, ...legacy } = entry
    if (imageToolbar !== undefined) workflows[releaseKey(entry)] = { imageToolbar: normalizeWorkflowImageToolbar(imageToolbar) }
    return legacy
  }) }
  return { catalog, ui: { schemaVersion: 1, workflows } }
}

function mergeWorkflowCatalogUi(catalog, ui) {
  if (!object(ui) || ui.schemaVersion !== 1 || !object(ui.workflows)) throw new Error('工作流界面配置格式无效')
  return { ...catalog, workflows: catalog.workflows.map(entry => {
    const metadata = ui.workflows[releaseKey(entry)]
    if (!object(metadata) || metadata.imageToolbar === undefined) return entry
    return { ...entry, imageToolbar: normalizeWorkflowImageToolbar(metadata.imageToolbar) }
  }) }
}

function prepareWorkflowCatalogFiles(files) {
  const index = files.find(file => file.path === 'workflows.json')
  if (!index) return files
  const { catalog, ui } = splitWorkflowCatalogUi(JSON.parse(index.content))
  return [...files.filter(file => file.path !== WORKFLOW_UI_FILE).map(file => file === index
    ? { ...file, content: JSON.stringify(catalog, null, 2) } : file),
  { path: WORKFLOW_UI_FILE, content: JSON.stringify(ui, null, 2) }]
}

module.exports = { WORKFLOW_UI_FILE, splitWorkflowCatalogUi, mergeWorkflowCatalogUi, prepareWorkflowCatalogFiles }
