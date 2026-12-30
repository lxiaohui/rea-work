const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile: nodeExecFile } = require('child_process')
const { promisify } = require('util')
const got = require('got')

class SystemDiagnosticsError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'SystemDiagnosticsError'
    this.code = code
    this.details = details
  }
}

function normalizePath(value, field = 'path') {
  const raw = String(value || '').trim()
  if (!raw) throw new SystemDiagnosticsError('VALIDATION', `${field} is required`)
  return path.resolve(raw)
}

function findExistingPath(target) {
  let current = path.resolve(target)
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
  return current
}

function readDiskSpace(target, statfs = fs.statfsSync) {
  const requestedPath = normalizePath(target)
  const existingPath = findExistingPath(requestedPath)
  if (!existingPath) throw new SystemDiagnosticsError('NOT_FOUND', 'No existing parent directory for disk check', { path: requestedPath })
  try {
    const stats = statfs(existingPath)
    const blockSize = Number(stats?.bsize || stats?.frsize || 1)
    const availableBlocks = Number(stats?.bavail ?? stats?.bfree ?? 0)
    const totalBlocks = Number(stats?.blocks || 0)
    return {
      path: requestedPath,
      existingPath,
      availableBytes: Math.max(0, Math.floor(availableBlocks * blockSize)),
      totalBytes: totalBlocks > 0 ? Math.max(0, Math.floor(totalBlocks * blockSize)) : undefined,
    }
  } catch (error) {
    throw new SystemDiagnosticsError('IO', `Unable to read disk space: ${String(error?.message || error)}`, { path: requestedPath })
  }
}

function checkDiskSpace(target, requiredBytes = 0, options = {}) {
  const required = Number(requiredBytes)
  if (!Number.isFinite(required) || required < 0) throw new SystemDiagnosticsError('VALIDATION', 'requiredBytes must be a non-negative number')
  try {
    const result = readDiskSpace(target, options.statfs || fs.statfsSync)
    return { ok: result.availableBytes >= required, requiredBytes: required, ...result }
  } catch (error) {
    const normalized = error instanceof SystemDiagnosticsError ? error : new SystemDiagnosticsError('IO', String(error?.message || error))
    return { ok: false, requiredBytes: required, path: path.resolve(String(target || '')), code: normalized.code, error: normalized.message, details: normalized.details }
  }
}

function getPlatformInfo(options = {}) {
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  const supportedPlatforms = Array.isArray(options.supportedPlatforms) && options.supportedPlatforms.length
    ? options.supportedPlatforms
    : null
  const platformKey = platform === 'win32' && arch === 'x64' ? 'windows-x64-cuda' : `${platform}-${arch}`
  const supported = !supportedPlatforms || supportedPlatforms.includes(platformKey) || supportedPlatforms.includes(platform)
  return { ok: supported, supported, platform, arch, platformKey, supportedPlatforms: supportedPlatforms || undefined, cpuCount: os.cpus().length, cpuModel: os.cpus()[0]?.model || '' }
}

function getMemoryInfo(options = {}) {
  const totalBytes = Number(options.totalBytes ?? os.totalmem())
  const freeBytes = Number(options.freeBytes ?? os.freemem())
  const requiredFreeBytes = Number(options.requiredFreeBytes || 0)
  const valid = Number.isFinite(totalBytes) && totalBytes >= 0 && Number.isFinite(freeBytes) && freeBytes >= 0 && Number.isFinite(requiredFreeBytes) && requiredFreeBytes >= 0
  if (!valid) throw new SystemDiagnosticsError('VALIDATION', 'Invalid memory values')
  return { ok: freeBytes >= requiredFreeBytes, totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes), requiredFreeBytes }
}

function parseNvidiaSmiOutput(output) {
  const gpus = []
  for (const line of String(output || '').split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
    const fields = line.split(',').map((item) => item.trim())
    if (fields.length < 4) continue
    const [name, totalMiB, freeMiB, driverVersion] = fields
    gpus.push({ name, totalBytes: Number(totalMiB) * 1024 * 1024, freeBytes: Number(freeMiB) * 1024 * 1024, driverVersion })
  }
  return gpus
}

async function detectNvidiaGpu(options = {}) {
  const execFile = options.execFile || promisify(nodeExecFile)
  try {
    const result = await execFile(options.command || 'nvidia-smi', ['--query-gpu=name,memory.total,memory.free,driver_version', '--format=csv,noheader,nounits'], { timeout: Number(options.timeoutMs || 5000), windowsHide: true })
    const output = typeof result === 'string' ? result : result?.stdout
    const gpus = parseNvidiaSmiOutput(output)
    if (!gpus.length) return { ok: false, available: false, code: 'GPU_UNAVAILABLE', error: '未检测到 NVIDIA GPU' }
    const requiredFreeBytes = Number(options.requiredFreeBytes || 0)
    return { ok: gpus.some((gpu) => gpu.freeBytes >= requiredFreeBytes), available: true, gpus, requiredFreeBytes }
  } catch (error) {
    return { ok: false, available: false, code: 'GPU_UNAVAILABLE', error: String(error?.message || error) }
  }
}

async function checkNetwork(options = {}) {
  const endpoints = Array.isArray(options.endpoints) && options.endpoints.length ? options.endpoints : ['https://www.modelscope.cn']
  const timeoutMs = Math.max(250, Number(options.timeoutMs || 8000))
  const fetchImpl = options.fetch || globalThis.fetch
  const checks = []
  for (const endpoint of endpoints) {
    const url = String(endpoint || '').trim()
    if (!/^https?:\/\//i.test(url)) {
      checks.push({ url, reachable: false, code: 'VALIDATION', error: 'Invalid network endpoint' })
      continue
    }
    const startedAt = Date.now()
    try {
      let statusCode
      if (fetchImpl) {
        const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
          const response = await fetchImpl(url, { method: 'HEAD', signal: controller.signal, redirect: 'manual' })
          statusCode = response?.status
        } finally { clearTimeout(timer) }
      } else {
        const response = await got.head(url, { timeout: { request: timeoutMs }, retry: { limit: 0 } })
        statusCode = response.statusCode
      }
      checks.push({ url, reachable: true, statusCode, latencyMs: Date.now() - startedAt })
    } catch (error) {
      checks.push({ url, reachable: false, latencyMs: Date.now() - startedAt, code: error?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', error: String(error?.message || error) })
    }
  }
  const reachable = checks.filter((item) => item.reachable)
  return { ok: reachable.length > 0, reachable: reachable.length > 0, checks }
}

function checkWritableDirectory(target, options = {}) {
  const directory = normalizePath(target)
  try {
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) return { ok: false, path: directory, code: 'NOT_FOUND', error: 'Directory does not exist' }
    fs.accessSync(directory, fs.constants.W_OK)
    if (options.probeWrite) {
      const probe = path.join(directory, `.evai-write-test-${process.pid}-${Date.now()}`)
      fs.writeFileSync(probe, 'ok', { flag: 'wx' }); fs.rmSync(probe, { force: true })
    }
    return { ok: true, path: directory }
  } catch (error) {
    return { ok: false, path: directory, code: 'PERMISSION', error: String(error?.message || error) }
  }
}

async function runSystemDiagnostics(options = {}) {
  const disks = (Array.isArray(options.disks) ? options.disks : []).map((item) => typeof item === 'string' ? { path: item, requiredBytes: 0 } : item).map((item) => checkDiskSpace(item.path, item.requiredBytes || 0, options))
  const writable = (Array.isArray(options.writablePaths) ? options.writablePaths : []).map((item) => checkWritableDirectory(item, options))
  const platform = getPlatformInfo(options)
  const memory = getMemoryInfo(options)
  const network = await checkNetwork(options.network || {})
  const gpu = options.checkGpu === false ? { ok: true, skipped: true } : await detectNvidiaGpu({ ...options.gpu, requiredFreeBytes: options.requiredGpuFreeBytes })
  const gpuRequired = Boolean(options.gpuRequired)
  const ok = platform.ok && memory.ok && disks.every((item) => item.ok) && writable.every((item) => item.ok) && network.ok && (!gpuRequired || gpu.ok)
  return { ok, generatedAt: Date.now(), platform, memory, disks, writable, network, gpu }
}

module.exports = { SystemDiagnosticsError, readDiskSpace, checkDiskSpace, getPlatformInfo, getMemoryInfo, parseNvidiaSmiOutput, detectNvidiaGpu, checkNetwork, checkWritableDirectory, runSystemDiagnostics }
