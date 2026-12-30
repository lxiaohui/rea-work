const crypto = require('crypto')
const fs = require('fs/promises')
const path = require('path')
const { modelDirectoryVariants } = require('./workflowModelAnalyzer')

function inside(root, target) {
  const relative = path.relative(root, target)
  return relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

// Validate both lexical paths and existing ancestors (including Windows junctions).
// Never follow a link out of a managed root, even when the final file is absent.
async function validateFile(root, target) {
  root = path.resolve(root)
  target = path.resolve(target)
  if (!inside(root, target)) throw Object.assign(new Error('文件路径超出管理目录'), { code: 'VERIFY' })
  let realRoot
  try { realRoot = await fs.realpath(root) } catch (error) { if (error.code === 'ENOENT') return false; throw error }
  let ancestor = target
  while (ancestor !== root) {
    try {
      const real = await fs.realpath(ancestor)
      if (real !== realRoot && !inside(realRoot, real)) throw Object.assign(new Error('文件链接超出管理目录'), { code: 'VERIFY' })
      if (ancestor === target) {
        const stat = await fs.lstat(target)
        if (!stat.isFile() || stat.isSymbolicLink()) throw Object.assign(new Error('只能卸载声明的普通文件'), { code: 'VERIFY' })
        return true
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    ancestor = path.dirname(ancestor)
  }
  return false
}

function releaseFiles(repository, workflow, modelRoot) {
  const cacheRoot = repository.cacheRoot
  const files = [
    ...workflow.models.flatMap((model) => (modelDirectoryVariants(model.targetDirectory).length ? modelDirectoryVariants(model.targetDirectory) : [model.targetDirectory])
      .map((directory) => ({ root: modelRoot, target: path.resolve(modelRoot, directory, model.filename) }))),
    { root: cacheRoot, target: path.join(cacheRoot, 'details', workflow.workflowId, workflow.version, 'manifest.json') },
    ...['api', 'ui'].map((kind) => ({ root: cacheRoot, target: path.join(cacheRoot, 'documents', workflow.workflowId, workflow.version, `${kind}.json`) })),
  ]
  return [...new Map(files.map((file) => [file.target, file])).values()]
}

function markerPath(repository, workflow, modelRoot) {
  const hash = crypto.createHash('sha256').update(JSON.stringify([path.resolve(modelRoot), workflow.key])).digest('hex')
  return path.join(repository.cacheRoot, 'uninstalled', `${hash}.json`)
}

async function isUninstalled(repository, workflow, modelRoot) {
  if (!modelRoot) return false
  try { await fs.access(markerPath(repository, workflow, modelRoot)); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

async function setUninstalled(repository, workflow, modelRoot, removed) {
  const target = markerPath(repository, workflow, modelRoot)
  if (!removed) {
    try { await fs.unlink(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
    return
  }
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, JSON.stringify({ workflowKey: workflow.key, modelRoot, removedAt: new Date().toISOString() }))
}

module.exports = { validateFile, releaseFiles, isUninstalled, setUninstalled }
