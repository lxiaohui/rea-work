const fs = require('fs')
const path = require('path')
const { getAttachmentsRoot, getThreadAttachmentsDir } = require('./paths')
const { storeContextFile } = require('./contextFiles')

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])

function isImagePath(filePath) {
  return IMAGE_EXTENSIONS.has(path.extname(String(filePath || '')).toLowerCase())
}

function copyImagesForThread({ userDataDir, threadId, imagePaths = [] }) {
  const copied = []
  const targetDir = getThreadAttachmentsDir(userDataDir, threadId)
  const normalizedTargetDir = path.resolve(targetDir)

  imagePaths.forEach((imagePath) => {
    const source = String(imagePath || '').trim()
    if (!source || !fs.existsSync(source) || !isImagePath(source)) return
    if (path.dirname(path.resolve(source)) === normalizedTargetDir) {
      copied.push(path.resolve(source))
      return
    }
    const file = storeContextFile({ directory: targetDir, content: fs.readFileSync(source), extension: path.extname(source), kind: 'user-image' })
    copied.push(file.path)
  })

  return copied
}

function removeThreadAttachments({ userDataDir, threadId }) {
  const id = String(threadId || '').trim()
  if (!id) return
  const dir = path.join(getAttachmentsRoot(userDataDir), id)
  fs.rmSync(dir, { recursive: true, force: true })
}

module.exports = {
  copyImagesForThread,
  isImagePath,
  removeThreadAttachments,
}
