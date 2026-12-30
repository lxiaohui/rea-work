const fs = require('fs')
const path = require('path')
const { encodeRuntimeVersion, normalizeRuntimeVersion } = require('./managedRuntimeVersion')

const MANAGED_RUNTIME_IDS = new Set(['codex', 'agent-toolchain', 'cua-node'])

function normalizeRuntimeId(id) {
  const value = String(id || '').trim()
  if (!MANAGED_RUNTIME_IDS.has(value)) throw new Error(`Unsupported managed runtime: ${value || 'unknown'}`)
  return value
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tempPath, filePath)
}

class ManagedRuntimeStore {
  constructor(options = {}) {
    const localAppData = String(options.localAppData || process.env.LOCALAPPDATA || '').trim()
    if (!localAppData) throw new Error('LOCALAPPDATA is required for managed runtimes')
    this.root = path.join(localAppData, 'Evai', 'runtimes')
    this.indexPath = path.join(this.root, 'active.json')
  }

  _readIndex() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'))
      return parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object'
        ? parsed
        : { schemaVersion: 1, entries: {} }
    } catch {
      return { schemaVersion: 1, entries: {} }
    }
  }

  _writeIndex(index) {
    writeJsonAtomic(this.indexPath, index)
  }

  runtimeRoot(id, version) {
    return path.join(this.root, normalizeRuntimeId(id), encodeRuntimeVersion(version))
  }

  activeRoot(id) {
    const entry = this._readIndex().entries[normalizeRuntimeId(id)]
    if (!entry || typeof entry.root !== 'string' || !entry.root) return ''
    return entry.root
  }

  recordActive(id, version, root) {
    const runtimeId = normalizeRuntimeId(id)
    const runtimeVersion = normalizeRuntimeVersion(version)
    const index = this._readIndex()
    index.entries[runtimeId] = {
      version: runtimeVersion,
      root: path.resolve(root),
      updatedAt: new Date().toISOString(),
    }
    this._writeIndex(index)
  }

  activeVersion(id) {
    const entry = this._readIndex().entries[normalizeRuntimeId(id)]
    return entry && typeof entry.version === 'string' ? entry.version : ''
  }

  promoteExtractedRuntime({ id, version, stagingRoot, validate }) {
    const runtimeId = normalizeRuntimeId(id)
    const runtimeVersion = normalizeRuntimeVersion(version)
    const sourceRoot = path.resolve(String(stagingRoot || ''))
    const targetRoot = this.runtimeRoot(runtimeId, runtimeVersion)
    if (!sourceRoot || !fs.existsSync(sourceRoot)) throw new Error(`Extracted runtime is missing: ${sourceRoot}`)
    if (typeof validate !== 'function' || !validate(sourceRoot)) {
      throw new Error(`Managed runtime validation failed: ${runtimeId}@${runtimeVersion}`)
    }

    fs.rmSync(targetRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    fs.mkdirSync(path.dirname(targetRoot), { recursive: true })
    fs.renameSync(sourceRoot, targetRoot)
    this.recordActive(runtimeId, runtimeVersion, targetRoot)
    return { root: targetRoot, version: runtimeVersion }
  }

  async migrateBundledRuntime({ id, version, source, validate }) {
    const runtimeId = normalizeRuntimeId(id)
    const runtimeVersion = normalizeRuntimeVersion(version)
    const sourceRoot = path.resolve(String(source || ''))
    const targetRoot = this.runtimeRoot(runtimeId, runtimeVersion)
    const stagingRoot = `${targetRoot}.staging`
    if (!sourceRoot || !fs.existsSync(sourceRoot)) throw new Error(`Runtime source is missing: ${sourceRoot}`)
    if (typeof validate !== 'function') throw new Error(`Runtime validator is required: ${runtimeId}`)

    if (fs.existsSync(targetRoot) && validate(targetRoot)) {
      this.recordActive(runtimeId, runtimeVersion, targetRoot)
      return { migrated: false, root: targetRoot }
    }

    fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    fs.mkdirSync(path.dirname(stagingRoot), { recursive: true })
    await fs.promises.cp(sourceRoot, stagingRoot, { recursive: true, force: true })
    if (!validate(stagingRoot)) {
      fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      throw new Error(`Managed runtime validation failed: ${runtimeId}@${runtimeVersion}`)
    }

    fs.rmSync(targetRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    fs.renameSync(stagingRoot, targetRoot)
    this.recordActive(runtimeId, runtimeVersion, targetRoot)
    return { migrated: true, root: targetRoot }
  }
}

module.exports = {
  MANAGED_RUNTIME_IDS,
  ManagedRuntimeStore,
}
