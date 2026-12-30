const { ManagedRuntimeStore } = require('./managedRuntimeStore')
const fs = require('fs')
const path = require('path')
const { getWindowsTargetTriple, resolveRuntimeRoot } = require('./codexAgent/runtimeResolver')
const { validateRoot: validateToolchainRoot } = require('./codexAgent/toolchainResolver')
const { validateRoot: validateComputerUseRoot } = require('./computerUse/runtimeResolver')

function readManifest(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'))
  } catch {
    return null
  }
}

function buildPackagedRuntimeMigrations(options = {}) {
  const resourcesPath = String(options.resourcesPath || process.resourcesPath || '').trim()
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  if (!resourcesPath || platform !== 'win32' || arch !== 'x64') return []

  const validators = options.validators || {}
  const codexRoot = path.join(resourcesPath, 'codex')
  const toolchainRoot = path.join(resourcesPath, 'agent-toolchain')
  const cuaRoot = path.join(resourcesPath, 'cua-node')
  const codexManifest = readManifest(codexRoot)
  const toolchainManifest = readManifest(toolchainRoot)
  const cuaManifest = readManifest(cuaRoot)
  const targetTriple = getWindowsTargetTriple(platform, arch)
  const runtimes = []

  if (codexManifest?.version) {
    runtimes.push({
      id: 'codex',
      version: String(codexManifest.version),
      source: codexRoot,
      validate: validators.codex || ((root) => resolveRuntimeRoot(root, { platform, arch, targetTriple }).available),
    })
  }
  if (toolchainManifest?.python?.version && toolchainManifest?.git?.version) {
    runtimes.push({
      id: 'agent-toolchain',
      version: `${toolchainManifest.python.version}-git-${toolchainManifest.git.version}`,
      source: toolchainRoot,
      validate: validators.agentToolchain || ((root) => validateToolchainRoot(root, { platform, arch }).available),
    })
  }
  if (cuaManifest?.runtime_archive_version) {
    runtimes.push({
      id: 'cua-node',
      version: String(cuaManifest.runtime_archive_version),
      source: cuaRoot,
      validate: validators.cuaNode || ((root) => validateComputerUseRoot(root, { platform, arch }).available),
    })
  }
  return runtimes
}

function managedRuntimeRoots(options = {}) {
  const store = options.store || new ManagedRuntimeStore(options)
  return {
    codex: store.activeRoot('codex'),
    agentToolchain: store.activeRoot('agent-toolchain'),
    cuaNode: store.activeRoot('cua-node'),
  }
}

async function migrateManagedRuntimes(options = {}) {
  const store = options.store || new ManagedRuntimeStore(options)
  const runtimes = Array.isArray(options.runtimes) ? options.runtimes : []
  const results = []
  for (const runtime of runtimes) {
    try {
      results.push(await store.migrateBundledRuntime(runtime))
    } catch (error) {
      results.push({ id: runtime?.id || '', error: String(error?.message || error) })
    }
  }
  return { ok: results.every((result) => !result.error), results, roots: managedRuntimeRoots({ store }) }
}

async function migratePackagedRuntimes(options = {}) {
  return migrateManagedRuntimes({
    ...options,
    runtimes: buildPackagedRuntimeMigrations(options),
  })
}

module.exports = {
  managedRuntimeRoots,
  buildPackagedRuntimeMigrations,
  migratePackagedRuntimes,
  migrateManagedRuntimes,
}
