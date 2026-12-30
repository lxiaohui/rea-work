const path = require('path')
const { randomUUID } = require('crypto')
const { validateCatalog } = require('./catalogRepository')
const { buildEnvironmentRelease, normalizeFile, inferEnvironmentId } = require('./catalogGeneration')
const { ModelScopeError, validateRepoPath } = require('../modelscope/modelScopeClient')
const { validateChunkManifest } = require('../services/chunkManifest')

const SOURCE = Object.freeze({
  repoType: 'model',
  repoId: 'lmh2025/ComfyUI_0829',
  revision: 'master',
})
const CATALOG_PATH = 'catalog.json'

function checkCatalog(catalog) {
  let normalized
  try {
    normalized = validateCatalog(catalog)
  } catch (error) {
    throw new ModelScopeError('VALIDATION', error.message)
  }
  // Apply installer defaults while keeping extension fields it does not consume.
  return {
    ...catalog,
    ...normalized,
    environments: normalized.environments.map((entry, index) => {
      const raw = catalog.environments[index]
      const orderedMirrors = raw.mirrors
        .map((mirror, mirrorIndex) => ({
          mirror,
          priority: Number.isFinite(Number(mirror.priority))
            ? Number(mirror.priority)
            : mirrorIndex,
        }))
        .sort((left, right) => left.priority - right.priority)
      return {
        ...raw,
        ...entry,
        mirrors: entry.mirrors.map((mirror, mirrorIndex) => ({
          ...orderedMirrors[mirrorIndex].mirror,
          ...mirror,
        })),
      }
    }),
  }
}

async function readCatalog(client) {
  let file
  try {
    file = await client.readFile({ ...SOURCE, filePath: CATALOG_PATH })
  } catch (error) {
    if (error.code !== 'NOT_FOUND') throw error
    return {
      catalog: {
        schemaVersion: 1,
        catalogVersion: 'new',
        generatedAt: new Date().toISOString(),
        environments: [],
      },
      sha256: null,
    }
  }
  let catalog
  try {
    catalog = JSON.parse(file.content)
  } catch {
    throw new ModelScopeError('VALIDATION', '远端 catalog.json 不是有效 JSON，请修复后重试')
  }
  return { catalog: checkCatalog(catalog), sha256: file.sha256 }
}

async function listArchives(client, { includeManifests = false } = {}) {
  const response = await client.repoFiles(SOURCE.repoType, SOURCE.repoId, SOURCE.revision, '')
  const data = response?.Data || response
  const files = data?.Files || data?.files
  if (!Array.isArray(files)) throw new ModelScopeError('VERIFY', '无法识别 ModelScope 文件列表')
  return Promise.all(files
    .filter(
      (file) =>
        String(file.Type || file.type).toLowerCase() !== 'tree' &&
        /\.zip$/i.test(file.Path || file.path || file.Name || file.name || '')
    )
    .map(async (file) => {
      const archive = {
        path: String(file.Path || file.path || file.Name || file.name),
        size: Number(file.Size ?? file.size ?? 0),
        sha256: String(file.Sha256 || file.sha256 || '')
          .replace(/^sha256:/i, '')
          .toLowerCase(),
        revision: String(file.Revision || file.revision || ''),
      }
      const sidecar = files.find((entry) => String(entry.Path || entry.path || entry.Name || entry.name || '') === `${archive.path}.chunks.json`)
      if (sidecar) {
        archive.sidecar = { path: `${archive.path}.chunks.json`, sha256: String(sidecar.Sha256 || sidecar.sha256 || '').replace(/^sha256:/i, '').toLowerCase() }
        if (includeManifests) {
          try {
            const revision = String(sidecar.Revision || sidecar.revision || '')
            if (!revision || Number(sidecar.Size ?? sidecar.size ?? 0) > 5 * 1024 * 1024) throw new Error('分块校验清单元数据无效')
            const response = await client.readFile({ ...SOURCE, revision, filePath: `${archive.path}.chunks.json`, maxBytes: 5 * 1024 * 1024 })
            archive.chunkManifest = validateChunkManifest(JSON.parse(response.content), { sizeBytes: archive.size, sha256: archive.sha256 })
          } catch (error) { archive.manifestError = `无法验证分块校验清单：${archive.path} (${error.message})` }
        }
      }
      return archive
    }))
}

async function loadImages(client) {
  const [catalog, archives, info] = await Promise.all([
    readCatalog(client), listArchives(client, { includeManifests: true }),
    client.repoInfo(SOURCE.repoType, SOURCE.repoId, SOURCE.revision),
  ])
  const data = info?.Data || info || {}
  const repository = { name: String(data.Name || data.name || ''), description: String(data.Description || data.description || '') }
  const usedKeys = new Set(catalog.catalog.environments.map((entry) => `${entry.environmentId}@${entry.releaseVersion}`))
  const withDrafts = archives.map((archive, index) => {
    const existing = catalog.catalog.environments.find((entry) => referencesArchive({ environments: [entry] }, archive.path))
    try {
      // A branch fallback cannot provide an immutable download URL. Leave incomplete
      // files visible, but let the editor ask for their missing release metadata.
      if (!archive.revision || archive.manifestError) return archive
      const draft = buildEnvironmentRelease({
        ...SOURCE, repository: { ...data, Name: repository.name, Description: repository.description },
        file: normalizeFile(archive), index, options: existing || {},
      })
      if (!archive.chunkManifest && existing?.chunkManifest && existing.sha256 === archive.sha256 && existing.archiveSizeBytes === archive.size) draft.chunkManifest = existing.chunkManifest
      if (!existing && usedKeys.has(`${draft.environmentId}@${draft.releaseVersion}`)) {
        const baseId = `${draft.environmentId}-${inferEnvironmentId(archive.path.replace(/\.zip$/i, '')) || 'archive'}`
        draft.environmentId = baseId
        let suffix = 2
        while (usedKeys.has(`${draft.environmentId}@${draft.releaseVersion}`)) draft.environmentId = `${baseId}-${suffix++}`
      }
      usedKeys.add(`${draft.environmentId}@${draft.releaseVersion}`)
      const merged = { ...existing, ...draft }
      if (!draft.chunkManifest) delete merged.chunkManifest
      return { ...archive, draft: merged }
    } catch {
      // Invalid/missing ZIP metadata must not hide the rest of the repository.
      return archive
    }
  })
  return { ...catalog, archives: withDrafts, source: SOURCE, repository }
}

async function saveImages(client, payload = {}) {
  if (payload.sha256 !== null && !/^[a-f0-9]{64}$/.test(payload.sha256 || ''))
    throw new ModelScopeError('VALIDATION', '缺少目录版本，请刷新后重试')
  const catalog = checkCatalog({
    ...payload.catalog,
    catalogVersion: `publisher-${randomUUID()}`,
    generatedAt: new Date().toISOString(),
  })
  const previous = await readCatalog(client)
  if (previous.sha256 !== payload.sha256)
    throw new ModelScopeError('CONFLICT', '远端目录已变化，请刷新后重试；已上传的 ZIP 会保留')
  const versions = new Map(previous.catalog.environments.map((entry) => [`${entry.environmentId}@${entry.releaseVersion}`, entry]))
  for (const entry of catalog.environments) {
    const existing = versions.get(`${entry.environmentId}@${entry.releaseVersion}`)
    if (existing && (existing.sha256 !== entry.sha256 || existing.archiveSizeBytes !== entry.archiveSizeBytes))
      throw new ModelScopeError('VALIDATION', '已发布版本的环境包不能替换，请使用新的版本标识发布新版本')
  }
  const bytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, 'utf8')
  if (bytes.length > 5 * 1024 * 1024)
    throw new ModelScopeError('VALIDATION', '环境目录不能超过 5 MB')
  await client.createCommit({
    ...SOURCE,
    message: 'Update ComfyUI image catalog',
    expectedFile: { filePath: CATALOG_PATH, sha256: payload.sha256 },
    operations: [
      {
        action: 'add',
        path: CATALOG_PATH,
        type: 'normal',
        content: bytes.toString('base64'),
        encoding: 'base64',
        size: bytes.length,
      },
    ],
  })
  return { catalog, sha256: require('crypto').createHash('sha256').update(bytes).digest('hex') }
}

function referencesArchive(catalog, filePath) {
  return catalog.environments.some((entry) =>
    entry.mirrors.some((mirror) => {
      try {
        const url = new URL(mirror.url)
        if (!['modelscope.cn', 'www.modelscope.cn'].includes(url.hostname)) return false
        const pathname = url.pathname
        const prefix = `/models/${SOURCE.repoId}/resolve/`
        return (
          pathname.startsWith(prefix) &&
          decodeURIComponent(pathname.slice(prefix.length).split('/').slice(1).join('/')) ===
            filePath
        )
      } catch {
        return false
      }
    })
  )
}

async function deleteArchive(client, payload = {}) {
  const filePath = validateRepoPath(payload.filePath)
  if (!/\.zip$/i.test(filePath)) throw new ModelScopeError('VALIDATION', '只能删除 ZIP 环境包')
  const [{ catalog, sha256 }, archives] = await Promise.all([
    readCatalog(client),
    listArchives(client),
  ])
  const file = archives.find((item) => item.path === filePath)
  if (!file) throw new ModelScopeError('NOT_FOUND', '环境包已不存在，请刷新列表')
  if (file.sha256 !== payload.sha256)
    throw new ModelScopeError('CONFLICT', '环境包已变化，请刷新后重试')
  if (referencesArchive(catalog, filePath))
    throw new ModelScopeError('CONFLICT', '该环境包仍被镜像版本引用，请先修改或删除对应版本')
  const expectedRepoFiles = [{ filePath, sha256: file.sha256 }]
  const operations = [{ action: 'delete', path: filePath }]
  if (file.sidecar) {
    if (/^[a-f0-9]{64}$/.test(file.sidecar.sha256)) expectedRepoFiles.push({ filePath: file.sidecar.path, sha256: file.sidecar.sha256 })
    operations.push({ action: 'delete', path: file.sidecar.path })
  }
  await client.createCommit({
    ...SOURCE,
    message: `Delete unused ComfyUI archive ${filePath}`,
    expectedFile: { filePath: CATALOG_PATH, sha256 },
    expectedRepoFiles,
    operations,
  })
  return { filePath }
}

async function uploadArchive(client, payload = {}) {
  const filePath = validateRepoPath(payload.filePath)
  if (!/\.zip$/i.test(filePath) || path.extname(String(payload.localPath)).toLowerCase() !== '.zip')
    throw new ModelScopeError('VALIDATION', '请选择 ZIP 环境包')
  const files = await listArchives(client)
  if (files.some((file) => file.path.toLowerCase() === filePath.toLowerCase()))
    throw new ModelScopeError('CONFLICT', '仓库已有同名环境包，请使用新的文件名上传')
  return client.uploadFile({
    ...SOURCE,
    localPath: payload.localPath,
    filePath,
    expectedRepoFiles: [{ filePath, sha256: null }],
    generateChunkManifest: true,
    commitMessage: `Upload ComfyUI archive ${filePath}`,
  })
}

module.exports = { SOURCE, loadImages, saveImages, deleteArchive, uploadArchive, referencesArchive }
