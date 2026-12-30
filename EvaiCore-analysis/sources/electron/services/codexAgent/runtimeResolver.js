const fs = require('fs')
const path = require('path')
const { resolveBundledAgentToolchain } = require('./toolchainResolver')

const EXPECTED_CODEX_RUNTIME_VERSION = '0.153.4'
const CODE_MODE_HOST_ORCHESTRATION = 'code_mode_host'

function normalize(value) {
  return String(value || '').trim()
}

function existsFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function existsDir(dirPath) {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function readJsonFile(filePath) {
  try {
    if (!existsFile(filePath)) return null
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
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

function getWindowsTargetTriple(platform = process.platform, arch = process.arch) {
  if (platform !== 'win32') return ''
  if (arch === 'x64') return 'x86_64-pc-windows-msvc'
  if (arch === 'arm64') return 'aarch64-pc-windows-msvc'
  return ''
}

function collectPathEntries(cliPath) {
  const normalized = normalize(cliPath)
  if (!normalized) return []

  const cliDir = path.dirname(normalized)
  const candidates = [
    path.join(path.dirname(cliDir), 'codex-path'),
    path.join(path.dirname(cliDir), 'path'),
    path.join(cliDir, 'path'),
  ]
  const seen = new Set()
  return candidates.filter((candidate) => {
    const value = normalize(candidate)
    if (!value || seen.has(value) || !existsDir(value)) return false
    seen.add(value)
    return true
  })
}

function hasBundledSearch(pathEntries) {
  return pathEntries.some((entry) => existsFile(path.join(entry, 'rg.exe')))
}

function unavailableRuntime(platform, arch, reason, extra = {}) {
  return {
    available: false,
    platform,
    arch,
    cliPath: '',
    codeModeHostPath: '',
    codeModeHostAvailable: false,
    version: extra.version || '',
    orchestrationMode: extra.orchestrationMode || '',
    pathEntries: [],
    reason,
  }
}

function resolveRuntimeRoot(root, { platform, arch, targetTriple, allowVersionMismatch = false }) {
  const manifestPath = path.join(root, 'manifest.json')
  const manifest = readJsonFile(manifestPath)
  if (!manifest) {
    return unavailableRuntime(platform, arch, `Codex runtime manifest is missing: ${manifestPath}`)
  }

  const version = normalize(manifest.version)
  const orchestrationMode = normalize(manifest.orchestrationMode)
  if (!allowVersionMismatch && version !== EXPECTED_CODEX_RUNTIME_VERSION) {
    return unavailableRuntime(
      platform,
      arch,
      `Codex runtime version mismatch: expected ${EXPECTED_CODEX_RUNTIME_VERSION}, found ${version || 'unknown'}.`,
      { version, orchestrationMode }
    )
  }
  if (normalize(manifest.targetTriple) !== targetTriple) {
    return unavailableRuntime(
      platform,
      arch,
      `Codex runtime target mismatch: expected ${targetTriple}, found ${normalize(manifest.targetTriple) || 'unknown'}.`,
      { version, orchestrationMode }
    )
  }
  if (orchestrationMode !== CODE_MODE_HOST_ORCHESTRATION) {
    return unavailableRuntime(
      platform,
      arch,
      `Codex runtime orchestration mode must be ${CODE_MODE_HOST_ORCHESTRATION}.`,
      { version, orchestrationMode }
    )
  }

  const cliPath = resolveInside(root, manifest.entrypoint)
  const codeModeHostPath = resolveInside(root, manifest.codeModeHostEntrypoint)
  if (!cliPath || !codeModeHostPath) {
    return unavailableRuntime(
      platform,
      arch,
      'Codex runtime entrypoint is outside the runtime root.',
      { version, orchestrationMode }
    )
  }
  if (!existsFile(cliPath)) {
    return unavailableRuntime(platform, arch, `Codex binary is missing: ${cliPath}`, { version, orchestrationMode })
  }
  if (!existsFile(codeModeHostPath)) {
    return unavailableRuntime(
      platform,
      arch,
      `Codex code-mode host is missing: ${codeModeHostPath}`,
      { version, orchestrationMode }
    )
  }

  const pathEntries = collectPathEntries(cliPath)
  if (!hasBundledSearch(pathEntries)) {
    return unavailableRuntime(platform, arch, 'Codex bundled rg.exe is missing.', { version, orchestrationMode })
  }

  return {
    available: true,
    platform,
    arch,
    cliPath,
    codeModeHostPath,
    codeModeHostAvailable: true,
    version,
    orchestrationMode,
    pathEntries,
    reason: '',
  }
}

function resolveCodexAgentRuntime(options = {}) {
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  const cwd = options.cwd || process.cwd()
  const resourcesPath = options.resourcesPath || process.resourcesPath || ''
  const isPackaged = options.isPackaged === true
  const targetTriple = getWindowsTargetTriple(platform, arch)
  if (!targetTriple) {
    return unavailableRuntime(platform, arch, `Unsupported Codex Agent platform: ${platform}/${arch}.`)
  }

  const configuredRoot = isPackaged
    ? ''
    : normalize(options.runtimeRoot || process.env.EVAI_CODEX_AGENT_RUNTIME_ROOT)
  const managedRuntimeRoot = isPackaged ? normalize(options.managedRuntimeRoot) : ''
  const managedToolchainRoot = isPackaged ? normalize(options.managedToolchainRoot) : ''
  const roots = (isPackaged
    ? [managedRuntimeRoot, resourcesPath ? path.join(resourcesPath, 'codex') : '']
    : [
        configuredRoot,
        path.join(cwd, 'tmp', 'codex-runtime'),
        path.join(cwd, 'electron', 'vendor', 'codex'),
        path.join(cwd, 'vendor', 'codex'),
      ]
  ).filter(Boolean)

  let lastUnavailable = null
  for (const root of roots) {
    const isManagedRoot = root === managedRuntimeRoot
    const runtime = resolveRuntimeRoot(root, {
      platform,
      arch,
      targetTriple,
      allowVersionMismatch: isManagedRoot,
    })
    if (runtime.available) {
      const toolchain = resolveBundledAgentToolchain({
        root: Object.prototype.hasOwnProperty.call(options, 'toolchainRoot')
          ? options.toolchainRoot
          : isManagedRoot && managedToolchainRoot
            ? managedToolchainRoot
          : path.join(path.dirname(root), 'agent-toolchain'),
        platform,
        arch,
        allowVersionMismatch: isManagedRoot,
      })
      if (!toolchain.available) {
        return {
          ...unavailableRuntime(
            platform,
            arch,
            `Bundled agent toolchain unavailable: ${toolchain.reason}`,
            { version: runtime.version, orchestrationMode: runtime.orchestrationMode }
          ),
          toolchain,
        }
      }
      const pathEntries = []
      const seen = new Set()
      for (const entry of [...toolchain.pathEntries, ...runtime.pathEntries]) {
        const key = platform === 'win32' ? entry.toLowerCase() : entry
        if (seen.has(key)) continue
        seen.add(key)
        pathEntries.push(entry)
      }
      return { ...runtime, pathEntries, toolchain }
    }
    if (existsFile(path.join(root, 'manifest.json'))) return runtime
    lastUnavailable = runtime
  }

  return lastUnavailable || unavailableRuntime(platform, arch, 'Codex runtime is not bundled or staged for this app.')
}

module.exports = {
  CODE_MODE_HOST_ORCHESTRATION,
  EXPECTED_CODEX_RUNTIME_VERSION,
  collectPathEntries,
  getWindowsTargetTriple,
  resolveCodexAgentRuntime,
  resolveRuntimeRoot,
}
