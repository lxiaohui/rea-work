const crypto = require('crypto')
const fs = require('fs')
const { CanvasRepositoryError } = require('./canvasProjectRepository')
const { canvasAssetUrl } = require('./canvasAssetProtocol')

function parseMediaDataUrl(value) {
  if (typeof value !== 'string' || !/^data:(image|video|audio)\//i.test(value)) return null
  const comma = value.indexOf(',')
  if (comma < 0) return null
  const header = value.slice(5, comma).split(';')
  const mimeType = header.shift().toLowerCase()
  if (!/^(image|video|audio)\/[a-z0-9.+-]+$/.test(mimeType)) return null
  const payload = value.slice(comma + 1)
  let bytes
  if (header.at(-1)?.toLowerCase() === 'base64') {
    const base64 = payload.replace(/\s/g, '')
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1) return null
    bytes = Buffer.from(base64, 'base64')
    if (bytes.toString('base64').replace(/=+$/, '') !== base64.replace(/=+$/, '')) return null
  } else {
    if (/%(?![a-f\d]{2})/i.test(payload)) return null
    const chunks = []
    for (const match of payload.matchAll(/%([a-f\d]{2})|([^%]+)/gi)) {
      chunks.push(match[1] ? Buffer.from([parseInt(match[1], 16)]) : Buffer.from(match[2], 'utf8'))
    }
    bytes = Buffer.concat(chunks)
  }
  return { mimeType, bytes }
}

// Called only inside the repository actor. Build a new document using structural
// sharing; the legacy document stays intact until all blobs and the save commit.
function compactWorkflowMedia(repository, document) {
  if (!Array.isArray(document?.nodes)) return document
  const byDataUrl = new Map()
  const byStorageKey = new Map()
  function reference(value) {
    if (typeof value !== 'string') return null
    if (byDataUrl.has(value)) return byDataUrl.get(value)
    const media = parseMediaDataUrl(value)
    if (!media) return null
    const digest = crypto.createHash('sha256').update(media.mimeType).update('\0').update(media.bytes).digest('hex')
    const storageKey = `${media.mimeType.split('/')[0]}:workflow-${digest}`
    let result = byStorageKey.get(storageKey)
    if (!result) {
      const existing = repository.loadAssetIndex().assets[storageKey]
      if (existing) {
        const stored = repository.readAsset(storageKey)
        if (stored.mimeType !== media.mimeType || !Buffer.from(stored.bytes).equals(media.bytes)) {
          throw new CanvasRepositoryError('VERIFY', `Workflow media content mismatch: ${storageKey}`)
        }
      } else repository.writeAsset({ storageKey, bytes: media.bytes, mimeType: media.mimeType })
      result = { storageKey, url: canvasAssetUrl(storageKey), mimeType: media.mimeType, bytes: media.bytes.length }
      byStorageKey.set(storageKey, result)
    }
    byDataUrl.set(value, result)
    return result
  }
  function mapValues(value, map) {
    if (!value || typeof value !== 'object') return value
    let changed = false
    const result = Array.isArray(value) ? [] : {}
    for (const [key, previous] of Object.entries(value)) {
      const next = map(previous)
      result[key] = next
      if (next !== previous) changed = true
    }
    return changed ? result : value
  }
  function parameters(value) {
    // An established reference is an atomic value: keep its metadata unchanged.
    if (value && typeof value === 'object' && typeof value.storageKey === 'string') return value
    return reference(value) || mapValues(value, parameters)
  }
  function masks(value) {
    return mapValues(value, (mask) => {
      if (!mask || typeof mask !== 'object' || Array.isArray(mask)) return mask
      const media = reference(mask.maskDataUrl)
      const source = reference(mask.sourceKey)
      return media || source ? {
        ...mask,
        ...(media ? { storageKey: media.storageKey, maskDataUrl: media.url } : {}),
        ...(source ? { sourceKey: source.storageKey } : {}),
      } : mask
    })
  }
  function draft(value) {
    if (!value || typeof value !== 'object') return value
    const nextParameters = parameters(value.parameters)
    const nextMasks = masks(value.parameterMasks)
    return nextParameters !== value.parameters || nextMasks !== value.parameterMasks
      ? { ...value, ...(nextParameters !== value.parameters ? { parameters: nextParameters } : {}), ...(nextMasks !== value.parameterMasks ? { parameterMasks: nextMasks } : {}) }
      : value
  }
  const nodes = document.nodes.map((node) => {
    const workflow = node?.metadata?.comfyuiWorkflow
    if (!workflow) return node
    const current = draft(workflow)
    const drafts = mapValues(workflow.parameterDrafts, draft)
    if (current === workflow && drafts === workflow.parameterDrafts) return node
    return { ...node, metadata: { ...node.metadata, comfyuiWorkflow: { ...current, ...(drafts !== workflow.parameterDrafts ? { parameterDrafts: drafts } : {}) } } }
  })
  return nodes.some((node, index) => node !== document.nodes[index]) ? { ...document, nodes } : document
}

async function invokeWorkflowMediaOperation(repository, method, args) {
  if (method === 'readProject') {
    // Read the envelope directly so giant legacy data is never cloned for IPC.
    const envelope = repository.readProjectEnvelope(args[0])
    if (repository.documents.isHeader(envelope)) return repository.readProject(args[0])
    const document = compactWorkflowMedia(repository, envelope.document)
    return document === envelope.document
      ? { ...repository.summaryFromEnvelope(envelope, args[0]), document }
      : repository.saveProject(args[0], document, envelope.revision)
  }
  if (method === 'createProject' && args[0]?.document) {
    const requestedId = args[0].projectId || args[0].id || args[0].document.id
    if (requestedId) {
      const projectId = typeof requestedId === 'string' ? requestedId.trim() : requestedId
      const projectPath = repository.projectFile(projectId)
      if (repository.loadIndex().projects.some((project) => project.projectId === projectId) || fs.existsSync(projectPath)) {
        throw new CanvasRepositoryError('CONFLICT', `Project already exists: ${projectId}`)
      }
    }
    return repository.createProject({ ...args[0], document: compactWorkflowMedia(repository, args[0].document) })
  }
  if (method === 'saveProject') {
    // Reject stale writes before decoding or staging media.
    const envelope = repository.readProjectEnvelope(args[0])
    const expected = args[2] === undefined || args[2] === null ? envelope.revision : Number(args[2])
    if (!Number.isInteger(expected) || expected !== envelope.revision) {
      throw new CanvasRepositoryError('CONFLICT', 'Project revision conflict', { expected, actual: envelope.revision })
    }
    return repository.saveProject(args[0], compactWorkflowMedia(repository, args[1]), args[2])
  }
  return repository[method](...args)
}

module.exports = { compactWorkflowMedia, invokeWorkflowMediaOperation }
