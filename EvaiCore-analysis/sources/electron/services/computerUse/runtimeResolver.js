const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const EXPECTED_PLATFORM = 'windows'
const EXPECTED_ARCH = 'x64'
const DEFAULT_RUNTIME_DIRS = ['cua-node', 'cua_node', 'cua-runtime']

function normalize(value) {
  return String(value || '').trim()
}

function existsFile(filePath) {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function existsDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function readManifest(root) {
  const manifestPath = path.join(root, 'manifest.json')
  try {
    if (!existsFile(manifestPath)) return null
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
}

function resolveInside(root, relativePath) {
  const normalizedRoot = path.resolve(root)
  const resolved = path.resolve(normalizedRoot, normalize(relativePath))
  const relative = path.relative(normalizedRoot, resolved)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return ''
  return resolved
}

function freezeRuntime(runtime) {
  if (Array.isArray(runtime.pathEntries)) Object.freeze(runtime.pathEntries)
  if (runtime.manifest && typeof runtime.manifest === 'object') Object.freeze(runtime.manifest)
  return Object.freeze(runtime)
}

function unavailable(platform, arch, reason, root = '') {
  return freezeRuntime({
    available: false,
    platform,
    arch,
    root,
    manifestPath: root ? path.join(root, 'manifest.json') : '',
    nodePath: '',
    nodeReplPath: '',
    nodeModulesPath: '',
    skyPackagePath: '',
    nativeHelperPath: '',
    version: '',
    nodeVersion: '',
    pathEntries: [],
    manifest: null,
    reason,
  })
}

function validateRoot(root, { platform, arch }) {
  const normalizedRoot = path.resolve(root)
  const manifestPath = path.join(normalizedRoot, 'manifest.json')
  const manifest = readManifest(normalizedRoot)
  if (!manifest) return unavailable(platform, arch, `Computer Use runtime manifest is missing or invalid: ${manifestPath}`, normalizedRoot)
  if (manifest.platform !== EXPECTED_PLATFORM || manifest.arch !== EXPECTED_ARCH) {
    return unavailable(
      platform,
      arch,
      `Computer Use runtime target mismatch: expected ${EXPECTED_PLATFORM}/${EXPECTED_ARCH}, found ${manifest.platform || 'unknown'}/${manifest.arch || 'unknown'}.`,
      normalizedRoot
    )
  }
  if (platform !== 'win32' || arch !== 'x64') {
    return unavailable(platform, arch, `Computer Use runtime supports win32/x64 only; current target is ${platform}/${arch}.`, normalizedRoot)
  }

  const nodePath = resolveInside(normalizedRoot, manifest.node_path)
  const nodeReplPath = resolveInside(normalizedRoot, manifest.node_repl_path)
  const nodeModulesPath = resolveInside(normalizedRoot, manifest.node_modules)
  if (!nodePath || !nodeReplPath || !nodeModulesPath) {
    return unavailable(platform, arch, 'Computer Use runtime manifest contains a path outside the runtime root.', normalizedRoot)
  }
  if (!existsFile(nodePath)) return unavailable(platform, arch, `Computer Use Node executable is missing: ${nodePath}`, normalizedRoot)
  if (!existsFile(nodeReplPath)) return unavailable(platform, arch, `Computer Use node_repl executable is missing: ${nodeReplPath}`, normalizedRoot)
  if (!existsDir(nodeModulesPath)) return unavailable(platform, arch, `Computer Use node_modules directory is missing: ${nodeModulesPath}`, normalizedRoot)

  const skyPackagePath = resolveInside(normalizedRoot, path.relative(normalizedRoot, path.join(nodeModulesPath, '@oai', 'sky', 'package.json')))
  if (!skyPackagePath || !existsFile(skyPackagePath)) {
    return unavailable(platform, arch, `Computer Use @oai/sky package is missing: ${skyPackagePath || path.join(nodeModulesPath, '@oai', 'sky')}`, normalizedRoot)
  }

  const nativeHelperPath = resolveInside(normalizedRoot, manifest.native_helper_path || 'bin/node_modules/@oai/sky/bin/windows/codex-computer-use.exe')

  const pathEntries = [path.dirname(nodePath), nodeModulesPath]
  const version = normalize(manifest.runtime_archive_version || manifest.runtime_archive_name)
  return freezeRuntime({
    available: true,
    platform,
    arch,
    root: normalizedRoot,
    manifestPath,
    nodePath,
    nodeReplPath,
    nodeModulesPath,
    skyPackagePath,
    nativeHelperPath: nativeHelperPath && existsFile(nativeHelperPath) ? nativeHelperPath : '',
    version,
    nodeVersion: normalize(manifest.node_version),
    pathEntries: Object.freeze(pathEntries),
    manifest: Object.freeze({ ...manifest }),
    reason: '',
  })
}

function candidateRoots(options, { isPackaged, cwd, resourcesPath }) {
  const explicitRoot = normalize(options.runtimeRoot)
  if (isPackaged) {
    // Packaged builds inspect only the managed cache supplied by Evai and the
    // installed fallback. Never consult user PATH or environment overrides.
    const managedRuntimeRoot = normalize(options.managedRuntimeRoot)
    return [
      managedRuntimeRoot,
      ...DEFAULT_RUNTIME_DIRS.map((name) => resourcesPath ? path.join(resourcesPath, name) : ''),
    ].filter(Boolean)
  }

  const roots = []
  if (explicitRoot) roots.push(explicitRoot)
  for (const name of DEFAULT_RUNTIME_DIRS) {
    roots.push(path.join(cwd, 'tmp', name))
    roots.push(path.join(cwd, 'electron', 'vendor', name))
    roots.push(path.join(cwd, 'vendor', name))
  }
  return roots
}

function resolveComputerUseRuntime(options = {}) {
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  const cwd = options.cwd || process.cwd()
  const resourcesPath = normalize(Object.prototype.hasOwnProperty.call(options, 'resourcesPath') ? options.resourcesPath : process.resourcesPath)
  if (platform !== 'win32' || arch !== 'x64') {
    return unavailable(platform, arch, `Computer Use runtime supports win32/x64 only; current target is ${platform}/${arch}.`)
  }

  const roots = candidateRoots(options, { isPackaged: options.isPackaged === true, cwd, resourcesPath })
  let lastUnavailable = null
  for (const candidate of roots) {
    if (!candidate) continue
    const runtime = validateRoot(candidate, { platform, arch })
    if (runtime.available) return runtime
    if (existsFile(path.join(path.resolve(candidate), 'manifest.json'))) lastUnavailable = runtime
    else if (!lastUnavailable) lastUnavailable = runtime
  }
  return lastUnavailable || unavailable(platform, arch, 'Computer Use runtime is not bundled or staged for this app.')
}

function probeNodeRepl(runtime, options = {}) {
  const spawnImpl = options.spawnImpl || spawn
  const timeoutMs = Math.max(250, Number(options.timeoutMs) || 3000)
  if (!runtime?.available || !runtime.nodeReplPath) {
    return Promise.resolve({ available: false, started: false, cleanedUp: false, reason: 'Computer Use runtime is unavailable.' })
  }

  return new Promise((resolve) => {
    let child
    let started = false
    let settled = false
    let timer
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(Object.freeze(result))
    }
    try {
      child = spawnImpl(runtime.nodeReplPath, ['--help'], {
        cwd: runtime.root,
        env: {
          ...process.env,
          NODE_PATH: runtime.nodeModulesPath,
          PATH: [path.dirname(runtime.nodePath), runtime.nodeModulesPath, process.env.PATH || ''].filter(Boolean).join(path.delimiter),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      finish({ available: false, started: false, cleanedUp: false, reason: error?.message || String(error) })
      return
    }
    const onSpawn = () => { started = true }
    child.once?.('spawn', onSpawn)
    child.once?.('error', (error) => finish({ available: false, started, cleanedUp: false, reason: error?.message || String(error) }))
    child.once?.('close', (code, signal) => finish({ available: started, started, cleanedUp: true, exitCode: code, signal: signal || '', reason: started ? '' : 'node_repl exited before startup.' }))
    timer = setTimeout(() => {
      try { child.kill?.() } catch { /* best effort cleanup */ }
      finish({ available: false, started, cleanedUp: false, reason: 'node_repl startup probe timed out.' })
    }, timeoutMs)
  })
}

module.exports = {
  DEFAULT_RUNTIME_DIRS,
  EXPECTED_ARCH,
  EXPECTED_PLATFORM,
  probeNodeRepl,
  resolveComputerUseRuntime,
  resolveInside,
  validateRoot,
}
