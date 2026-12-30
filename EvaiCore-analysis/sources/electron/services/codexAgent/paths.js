const fs = require('fs')
const path = require('path')

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
  return dirPath
}

function getRootDir(userDataDir) {
  return ensureDir(path.join(userDataDir, 'runtime', 'codex-agent'))
}

function getHomeDir(userDataDir) {
  return ensureDir(path.join(getRootDir(userDataDir), 'home'))
}

function getProjectsIndexPath(userDataDir) {
  return path.join(getRootDir(userDataDir), 'projects.json')
}

function getAttachmentsRoot(userDataDir) {
  return ensureDir(path.join(getRootDir(userDataDir), 'attachments'))
}

function getThreadAttachmentsDir(userDataDir, threadId) {
  return ensureDir(path.join(getAttachmentsRoot(userDataDir), String(threadId || '').trim()))
}

function getDiagnosticsRoot(userDataDir) {
  return ensureDir(path.join(getRootDir(userDataDir), 'diagnostics'))
}

function getCapabilitiesPath(userDataDir) {
  return path.join(getRootDir(userDataDir), 'capabilities.json')
}

function getImageModelPreferencesPath(userDataDir) {
  return path.join(getRootDir(userDataDir), 'image-model-preferences.json')
}

function getVideoModelPreferencesPath(userDataDir) {
  return path.join(getRootDir(userDataDir), 'video-model-preferences.json')
}

function getQueuedFollowUpsPath(userDataDir) {
  return path.join(getRootDir(userDataDir), 'queued-follow-ups.json')
}

function getSkillsRoot(userDataDir) {
  return ensureDir(path.join(getRootDir(userDataDir), 'skills'))
}

function getUserSkillsRoot(userDataDir) {
  return ensureDir(path.join(getSkillsRoot(userDataDir), 'user'))
}

function resolveBundledSkillsRoot(options = {}) {
  const hasResourcesPath = Object.prototype.hasOwnProperty.call(options, 'resourcesPath')
  const defaultResourcesPath = process.env.NODE_ENV === 'development' ? '' : process.resourcesPath || ''
  const resourcesPath = String(hasResourcesPath ? options.resourcesPath || '' : defaultResourcesPath).trim()
  if (resourcesPath) return path.join(resourcesPath, 'codex-skills')
  return path.resolve(__dirname, '..', '..', 'resources', 'codex-skills')
}

function getBundledSkillsRoot(options = {}) {
  const rootPath = resolveBundledSkillsRoot(options)
  try {
    return fs.existsSync(rootPath) && fs.statSync(rootPath).isDirectory() ? rootPath : ''
  } catch {
    return ''
  }
}

function resolveBundledMcpRoot(options = {}) {
  const hasResourcesPath = Object.prototype.hasOwnProperty.call(options, 'resourcesPath')
  const defaultResourcesPath = process.env.NODE_ENV === 'development' ? '' : process.resourcesPath || ''
  const resourcesPath = String(hasResourcesPath ? options.resourcesPath || '' : defaultResourcesPath).trim()
  if (resourcesPath) return path.join(resourcesPath, 'codex-mcp')

  const stagedRoot = options.stagedRoot
    ? path.resolve(options.stagedRoot)
    : path.resolve(__dirname, '..', '..', '..', 'tmp', 'codex-mcp')
  const developmentRoot = options.developmentRoot
    ? path.resolve(options.developmentRoot)
    : path.resolve(__dirname, '..', '..', 'resources', 'codex-mcp')
  try {
    if (fs.existsSync(developmentRoot) && fs.statSync(developmentRoot).isDirectory()) {
      return developmentRoot
    }
  } catch {
    // Fall back to optional staged resources below.
  }
  return stagedRoot
}

function getBundledMcpRoot(options = {}) {
  const rootPath = resolveBundledMcpRoot(options)
  try {
    return fs.existsSync(rootPath) && fs.statSync(rootPath).isDirectory() ? rootPath : ''
  } catch {
    return ''
  }
}

function uniqueExistingDirs(paths = []) {
  const seen = new Set()
  const result = []
  for (const dirPath of paths) {
    const value = String(dirPath || '').trim()
    if (!value) continue
    try {
      const resolved = path.resolve(value)
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) continue
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
      if (seen.has(key)) continue
      seen.add(key)
      result.push(resolved)
    } catch {
      // Ignore unavailable optional resource roots.
    }
  }
  return result
}

function getBundledMcpRoots(options = {}) {
  const hasResourcesPath = Object.prototype.hasOwnProperty.call(options, 'resourcesPath')
  const defaultResourcesPath = process.env.NODE_ENV === 'development' ? '' : process.resourcesPath || ''
  const resourcesPath = String(hasResourcesPath ? options.resourcesPath || '' : defaultResourcesPath).trim()
  if (resourcesPath) return uniqueExistingDirs([path.join(resourcesPath, 'codex-mcp')])

  const stagedRoot = options.stagedRoot
    ? path.resolve(options.stagedRoot)
    : path.resolve(__dirname, '..', '..', '..', 'tmp', 'codex-mcp')
  const developmentRoot = options.developmentRoot
    ? path.resolve(options.developmentRoot)
    : path.resolve(__dirname, '..', '..', 'resources', 'codex-mcp')
  // Checked-in presets are authoritative during development. Staged resources
  // remain a fallback for generated MCPs that do not exist in the source tree.
  return uniqueExistingDirs([developmentRoot, stagedRoot])
}

module.exports = {
  ensureDir,
  getBundledMcpRoot,
  getBundledMcpRoots,
  getBundledSkillsRoot,
  getRootDir,
  getHomeDir,
  getProjectsIndexPath,
  getAttachmentsRoot,
  getThreadAttachmentsDir,
  getDiagnosticsRoot,
  getCapabilitiesPath,
  getImageModelPreferencesPath,
  getVideoModelPreferencesPath,
  getQueuedFollowUpsPath,
  getSkillsRoot,
  getUserSkillsRoot,
  resolveBundledMcpRoot,
  resolveBundledSkillsRoot,
}
