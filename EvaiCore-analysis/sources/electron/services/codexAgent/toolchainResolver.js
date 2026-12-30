const fs = require('fs')
const path = require('path')

const EXPECTED_MANIFEST_SCHEMA_VERSION = 1
const EXPECTED_PYTHON_VERSION = '3.12.13'
const EXPECTED_GIT_VERSION = '2.55.0.3'
const EXPECTED_PYTHON_EXECUTABLE = 'python/python.exe'
const EXPECTED_GIT_EXECUTABLE = 'git/cmd/git.exe'
const EXPECTED_PYTHON_PATH_ENTRIES = ['python', 'python/Scripts']
const EXPECTED_GIT_PATH_ENTRIES = ['git/cmd']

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

function unavailable(reason, root = '') {
  return {
    available: false,
    root,
    python: null,
    git: null,
    pathEntries: [],
    reason,
  }
}

function readManifest(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'))
  } catch {
    return null
  }
}

function resolveInside(root, relativePath) {
  const normalizedRoot = path.resolve(root)
  const resolved = path.resolve(normalizedRoot, String(relativePath || ''))
  if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) return ''
  return resolved
}

function uniquePaths(entries, platform) {
  const seen = new Set()
  return entries.filter((entry) => {
    const key = platform === 'win32' ? entry.toLowerCase() : entry
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function matchesEntries(actual, expected) {
  return Array.isArray(actual)
    && actual.length === expected.length
    && actual.every((entry, index) => entry === expected[index])
}

function validateRoot(root, { platform, arch, allowVersionMismatch = false }) {
  const manifest = readManifest(root)
  if (!manifest) return unavailable(`Bundled agent toolchain manifest is missing: ${root}`, root)
  if (manifest.schemaVersion !== EXPECTED_MANIFEST_SCHEMA_VERSION) {
    return unavailable(
      `Bundled agent toolchain schema mismatch: expected ${EXPECTED_MANIFEST_SCHEMA_VERSION}, found ${manifest.schemaVersion || 'unknown'}.`,
      root
    )
  }
  if (manifest.platform !== platform || manifest.arch !== arch) {
    return unavailable(
      `Bundled agent toolchain target mismatch: expected ${platform}/${arch}, found ${manifest.platform || 'unknown'}/${manifest.arch || 'unknown'}.`,
      root
    )
  }
  if (!allowVersionMismatch && (manifest.python?.version !== EXPECTED_PYTHON_VERSION || manifest.git?.version !== EXPECTED_GIT_VERSION)) {
    return unavailable(
      `Bundled agent toolchain version mismatch: expected Python ${EXPECTED_PYTHON_VERSION} and MinGit ${EXPECTED_GIT_VERSION}, found Python ${manifest.python?.version || 'unknown'} and MinGit ${manifest.git?.version || 'unknown'}.`,
      root
    )
  }
  if (
    manifest.python?.executable !== EXPECTED_PYTHON_EXECUTABLE
    || manifest.git?.executable !== EXPECTED_GIT_EXECUTABLE
  ) {
    return unavailable('Bundled agent toolchain executable layout does not match the pinned manifest.', root)
  }
  if (
    !matchesEntries(manifest.python?.pathEntries, EXPECTED_PYTHON_PATH_ENTRIES)
    || !matchesEntries(manifest.git?.pathEntries, EXPECTED_GIT_PATH_ENTRIES)
  ) {
    return unavailable('Bundled agent toolchain PATH entries do not match the pinned manifest.', root)
  }

  const pythonExecutable = resolveInside(root, manifest.python?.executable)
  const gitExecutable = resolveInside(root, manifest.git?.executable)
  if (!pythonExecutable || !existsFile(pythonExecutable)) {
    return unavailable(`Bundled Python executable is missing: ${pythonExecutable || 'python.exe'}`, root)
  }
  if (!gitExecutable || !existsFile(gitExecutable)) {
    return unavailable(`Bundled Git executable is missing: ${gitExecutable || 'git.exe'}`, root)
  }

  const relativePathEntries = [
    ...(Array.isArray(manifest.python?.pathEntries) ? manifest.python.pathEntries : []),
    ...(Array.isArray(manifest.git?.pathEntries) ? manifest.git.pathEntries : []),
  ]
  const pathEntries = []
  for (const entry of relativePathEntries) {
    const resolved = resolveInside(root, entry)
    if (!resolved || !existsDir(resolved)) {
      return unavailable(`Bundled agent toolchain PATH directory is missing: ${entry}`, root)
    }
    pathEntries.push(resolved)
  }

  return {
    available: true,
    root,
    python: {
      version: String(manifest.python?.version || ''),
      executable: pythonExecutable,
    },
    git: {
      version: String(manifest.git?.version || ''),
      executable: gitExecutable,
    },
    pathEntries: uniquePaths(pathEntries, platform),
    reason: '',
  }
}

function resolveBundledAgentToolchain(options = {}) {
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  if (platform !== 'win32' || arch !== 'x64') {
    return unavailable(`Bundled agent toolchain supports win32/x64 only; current target is ${platform}/${arch}.`)
  }

  const hasExplicitRoot = Object.prototype.hasOwnProperty.call(options, 'root')
  const resourcesPath = String(
    Object.prototype.hasOwnProperty.call(options, 'resourcesPath')
      ? options.resourcesPath || ''
      : process.resourcesPath || ''
  ).trim()
  const cwd = options.cwd || process.cwd()
  const roots = hasExplicitRoot
    ? [options.root]
    : [resourcesPath ? path.join(resourcesPath, 'agent-toolchain') : path.join(cwd, 'tmp', 'agent-toolchain')]

  for (const candidate of roots.filter(Boolean)) {
    const root = path.resolve(candidate)
    if (existsFile(path.join(root, 'manifest.json'))) {
      return validateRoot(root, { platform, arch, allowVersionMismatch: options.allowVersionMismatch === true })
    }
    return unavailable(`Bundled agent toolchain manifest is missing: ${root}`, root)
  }
  return unavailable('Bundled agent toolchain is not staged for this app.')
}

module.exports = {
  EXPECTED_GIT_VERSION,
  EXPECTED_MANIFEST_SCHEMA_VERSION,
  EXPECTED_PYTHON_VERSION,
  resolveBundledAgentToolchain,
  validateRoot,
}
