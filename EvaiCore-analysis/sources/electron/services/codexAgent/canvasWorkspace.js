const fs = require('fs')
const path = require('path')

function canvasWorkspacePath(userDataDir, projectId) {
  if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(projectId)) {
    throw new Error('Invalid canvas project id.')
  }
  return path.resolve(userDataDir, 'canvas-agent', projectId)
}

function prepareCanvasWorkspace(userDataDir, projectId) {
  const projectPath = canvasWorkspacePath(userDataDir, projectId)
  fs.mkdirSync(projectPath, { recursive: true })
  return { projectPath }
}

function canvasProjectForWorkspace(userDataDir, projectPath) {
  if (!projectPath) return null
  const resolved = path.resolve(projectPath)
  const root = path.resolve(userDataDir, 'canvas-agent')
  const parent = path.dirname(resolved)
  const matches = process.platform === 'win32' ? parent.toLowerCase() === root.toLowerCase() : parent === root
  const id = path.basename(resolved)
  return matches && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null
}

function bindCanvasRequest(args, projectId) {
  if (!projectId) return args
  if (args.project_id && args.project_id !== projectId) throw new Error('This session belongs to a different canvas project.')
  return { ...args, project_id: projectId }
}

module.exports = { canvasWorkspacePath, prepareCanvasWorkspace, canvasProjectForWorkspace, bindCanvasRequest }
