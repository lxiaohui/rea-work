const path = require('path')
const { validateChunkManifest } = require('../services/chunkManifest')

const MODEL_SCOPE_BASE_URL = 'https://www.modelscope.cn'

function encodeRepoId(repoId) {
  return repoId.split('/').map(encodeURIComponent).join('/')
}

function encodeFilePath(filePath) {
  return String(filePath).split('/').map(encodeURIComponent).join('/')
}

function inferPlatform(fileName, override) {
  if (override) return String(override)
  const value = String(fileName).toLowerCase()
  if (value.includes('mac') || value.includes('darwin')) return 'macos-x64'
  if (value.includes('windows') || value.includes('win')) return value.includes('cpu') ? 'windows-x64-cpu' : 'windows-x64-cuda'
  if (value.includes('linux')) return value.includes('cpu') ? 'linux-x64-cpu' : 'linux-x64-cuda'
  return 'windows-x64-cuda'
}

function inferAccelerator(fileName, override) {
  if (override === 'cuda' || override === 'cpu') return override
  return /cpu/i.test(String(fileName)) ? 'cpu' : 'cuda'
}

function inferEntrypoint(fileName, override) {
  if (override) return String(override)
  const extension = /linux|mac|darwin/i.test(String(fileName)) ? 'sh' : 'bat'
  return `${/cpu/i.test(String(fileName)) ? 'run_cpu' : 'run_nvidia_gpu'}.${extension}`
}

function inferEnvironmentId(repoId, override) {
  if (override) return String(override).trim()
  const name = repoId.split('/').pop() || repoId
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function inferInstalledSizeBytes(archiveSizeBytes, value) {
  if (value !== undefined && Number.isSafeInteger(Number(value)) && Number(value) > 0) return Number(value)
  return Math.ceil(Number(archiveSizeBytes) * 1.3)
}

function modelScopeResolveUrl(repoId, revision, filePath) {
  return `${MODEL_SCOPE_BASE_URL}/models/${encodeRepoId(repoId)}/resolve/${encodeURIComponent(revision)}/${encodeFilePath(filePath)}`
}

function normalizeFile(file) {
  return {
    path: String(file.Path || file.path || file.Name || file.name || ''),
    name: String(file.Name || file.name || file.Path || file.path || ''),
    size: Number(file.Size ?? file.size ?? 0),
    sha256: String(file.Sha256 || file.sha256 || '').replace(/^sha256:/i, '').toLowerCase(),
    revision: String(file.Revision || file.revision || ''),
    ...(file.chunkManifest ? { chunkManifest: file.chunkManifest } : {}),
  }
}

function buildEnvironmentRelease({ repoId, repository = {}, file, revision, options = {}, index = 0 }) {
  if (!file.path || !Number.isSafeInteger(file.size) || file.size <= 0 || !/\.zip$/i.test(file.path)) throw new Error(`无法使用文件生成环境：${file.path || '(unknown)'}`)
  if (!/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error(`ZIP 文件缺少有效 SHA256：${file.path}`)
  const title = String(options.title || repository.Name || path.basename(file.name, path.extname(file.name))).trim()
  const sourceRevision = file.revision || revision
  const releaseVersion = String(options.releaseVersion || sourceRevision).trim()
  const archiveSizeBytes = file.size
  const description = String(options.description || repository.Description || `${title} 本地 ComfyUI 环境`).trim()
  const coverImage = options.coverImage || repository.CoverImages?.[0] || undefined
  const mirror = {
    id: 'modelscope',
    url: modelScopeResolveUrl(repoId, sourceRevision, file.path),
    priority: 0,
    sizeBytes: archiveSizeBytes,
    sha256: file.sha256,
  }
  const accelerator = inferAccelerator(file.name, options.accelerator)
  const platform = options.platform ? String(options.platform)
    : inferPlatform(file.name).replace(/-(cuda|cpu)$/, `-${accelerator}`)
  const entrypointHint = `${platform.replace(/-(cuda|cpu)$/i, '')}-${accelerator}`
  return {
    environmentId: inferEnvironmentId(repoId, options.environmentId),
    releaseVersion,
    comfyuiVersion: options.comfyuiVersion || undefined,
    title,
    description,
    coverImage,
    platform,
    accelerator,
    plugins: options.plugins || [],
    entrypoint: inferEntrypoint(entrypointHint, options.entrypoint),
    archiveSizeBytes,
    installedSizeBytes: inferInstalledSizeBytes(archiveSizeBytes, options.installedSizeBytes),
    sha256: file.sha256,
    recommended: options.recommended === undefined ? index === 0 : Boolean(options.recommended),
    ...(file.chunkManifest ? { chunkManifest: validateChunkManifest(file.chunkManifest, { sizeBytes: file.size, sha256: file.sha256 }) } : {}),
    channel: ['stable', 'preview', 'deprecated'].includes(options.channel) ? options.channel : 'stable',
    mirrors: [mirror],
  }
}

module.exports = { buildEnvironmentRelease, modelScopeResolveUrl, inferEnvironmentId, inferPlatform, inferAccelerator, inferEntrypoint, inferInstalledSizeBytes, normalizeFile, encodeRepoId, encodeFilePath }
