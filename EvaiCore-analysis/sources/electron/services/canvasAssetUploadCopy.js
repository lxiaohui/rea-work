const { imageFileUploadCopy } = require('../comfyui/inputImageUploadCopy')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const activeFiles = new Set()
const leaseName = /^\.upload-copy-[a-f0-9-]{36}\.part$/

async function pinCanvasAssetUploadCopy(repository, storageKey, maxBytes) {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) throw Object.assign(new Error('参考图片没有剩余上传预算，请减少参考素材'), { code: 'VALIDATION' })
  const metadata = repository.loadAssetIndex().assets[storageKey]
  if (!metadata) throw Object.assign(new Error('参考图片不存在，请重新选择'), { code: 'NOT_FOUND' })
  if (!metadata.mimeType?.startsWith('image/')) throw Object.assign(new Error('参考素材不是图片'), { code: 'VALIDATION' })
  const source = repository.resolveAssetPath(storageKey, metadata)
  // Leases live beside global asset files, outside deletable project folders.
  // One repository actor owns this root; also exclude direct calls still active
  // in this process when another repository instance recovers orphaned leases.
  if (!repository._uploadCopyLeases) {
    repository._uploadCopyLeases = new Set()
    for (const name of fs.readdirSync(repository.globalAssetFiles)) {
      const stale = path.join(repository.globalAssetFiles, name)
      if (leaseName.test(name) && !activeFiles.has(stale)) fs.rmSync(stale, { force: true })
    }
  }
  const file = path.join(repository.globalAssetFiles, `.upload-copy-${crypto.randomUUID()}.part`)
  activeFiles.add(file); repository._uploadCopyLeases.add(file)
  let released = false
  const release = async () => {
    if (released) return
    released = true
    try { await fs.promises.rm(file, { force: true }) }
    finally { activeFiles.delete(file); repository._uploadCopyLeases.delete(file) }
  }
  try {
    // Pin before yielding, including for direct repository callers that may
    // replace an asset synchronously as soon as this method returns a Promise.
    try { fs.linkSync(source, file) }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error
      fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL)
    }
    return { file, mimeType: metadata.mimeType, maxBytes, release }
  } catch (error) { await release().catch(() => {}); throw error }
}

async function renderCanvasAssetUploadCopy(lease) {
  const upload = await imageFileUploadCopy(lease.file, lease.mimeType, '.png', lease.maxBytes)
  const info = await require('sharp')(upload.bytes, { limitInputPixels: false, animated: false }).metadata()
  const rotated = [5, 6, 7, 8].includes(Number(info.orientation))
  return {
    dataUrl: `data:${upload.mimeType};base64,${upload.bytes.toString('base64')}`,
    size: upload.bytes.length,
    mimeType: upload.mimeType,
    width: rotated ? info.height : info.width,
    height: rotated ? info.width : info.height,
  }
}

async function prepareCanvasAssetUploadCopy(repository, storageKey, maxBytes) {
  const lease = await pinCanvasAssetUploadCopy(repository, storageKey, maxBytes)
  try { return await renderCanvasAssetUploadCopy(lease) }
  finally { await lease.release() }
}

module.exports = { prepareCanvasAssetUploadCopy, pinCanvasAssetUploadCopy, renderCanvasAssetUploadCopy }
