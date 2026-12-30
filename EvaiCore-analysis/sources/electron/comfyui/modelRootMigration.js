const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { Transform } = require('stream')
const { pipeline } = require('stream/promises')

const failure = (code, message) => Object.assign(new Error(message), { code })
const statIfPresent = async target => {
  try { return await fs.promises.lstat(target) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
const contains = (root, target) => {
  const relative = path.relative(root, target)
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

async function digestFile(file, onBytes = () => {}) {
  const hash = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk)
    onBytes(chunk.length)
  }
  return hash.digest('hex')
}

// Copy and verify before committing configuration. Cleanup is a separate,
// post-commit operation; it only removes inventoried files with verified copies.
async function copyModelRoot(source, destination, checkSpace, onProgress = () => {}) {
  let phase, processedBytes = 0, totalBytes = 0, processedFiles = 0, totalFiles = 0, currentFile = ''
  let modelBytes = 0, modelFiles = 0, completedWorkBytes = 0, totalWorkBytes = 0
  let lastEmission = 0, firstChunk = true
  const report = (force = false) => {
    const now = Date.now()
    if (!force && !firstChunk && now - lastEmission < 150) return
    firstChunk = false
    lastEmission = now
    // Track bytes processed across the whole operation. Reserve the
    // final percent for saving and removing originals/empty directories.
    const percent = totalWorkBytes ? Math.min(99, 99 * completedWorkBytes / totalWorkBytes) : 0
    onProgress({ phase, processedBytes, totalBytes, processedFiles, totalFiles, currentFile, percent, modelBytes, modelFiles })
  }
  const begin = (nextPhase, bytes = 0) => {
    phase = nextPhase
    processedBytes = 0
    totalBytes = bytes
    processedFiles = 0
    currentFile = ''
    report(true)
    firstChunk = true
  }
  const countBytes = bytes => { processedBytes += bytes; completedWorkBytes += bytes; report(processedBytes === totalBytes) }
  begin('scanning')
  if (contains(source, destination) || contains(destination, source)) {
    throw failure('VALIDATION', '新的工作流安装目录不能与原目录相同或互相包含，请选择并列的文件夹')
  }
  const sourceStat = await statIfPresent(source)
  if (!sourceStat) return { rollback: async () => {}, cleanup: async () => {} }
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw failure('VALIDATION', '原工作流安装目录不可用，请检查目录后重试')
  await fs.promises.mkdir(destination, { recursive: true })
  const [realSource, realDestination] = await Promise.all([fs.promises.realpath(source), fs.promises.realpath(destination)])
  if (contains(realSource, realDestination) || contains(realDestination, realSource)) {
    throw failure('VALIDATION', '新的工作流安装目录不能与原目录相同或互相包含，请选择并列的文件夹')
  }
  const directories = []
  const sourceDirectories = []
  const files = []
  const conflict = () => failure('CONFLICT', '新目录中有同名但不同的文件，请选择空文件夹后重试，原文件会保留')
  const inspect = async (from, to) => {
    const sourceEntry = await fs.promises.lstat(from)
    const targetEntry = await statIfPresent(to)
    if (sourceEntry.isSymbolicLink() || targetEntry?.isSymbolicLink()) throw conflict()
    if (sourceEntry.isDirectory()) {
      if (targetEntry && !targetEntry.isDirectory()) throw conflict()
      sourceDirectories.push(from)
      if (!targetEntry) directories.push(to)
      for (const name of await fs.promises.readdir(from)) await inspect(path.join(from, name), path.join(to, name))
    } else {
      if (!sourceEntry.isFile() || (targetEntry && (!targetEntry.isFile() || targetEntry.size !== sourceEntry.size))) throw conflict()
      files.push({ from, to, size: sourceEntry.size, existing: Boolean(targetEntry) })
    }
  }
  await inspect(source, destination)
  totalFiles = files.length
  modelFiles = files.length
  modelBytes = files.reduce((sum, file) => sum + file.size, 0)
  // Checking source + reusing/copying destination + destination verification
  // + checking both copies before deletion always touches five model volumes.
  totalWorkBytes = 5 * modelBytes
  const missingFiles = files.filter(file => !file.existing)
  const requiredBytes = missingFiles.reduce((sum, file) => sum + file.size, 0)
  if (requiredBytes) await checkSpace(requiredBytes)
  begin('checking', files.reduce((sum, file) => sum + file.size * (file.existing ? 2 : 1), 0))
  for (const file of files) {
    currentFile = path.relative(source, file.from)
    file.digest = await digestFile(file.from, countBytes)
    if (file.existing && await digestFile(file.to, countBytes) !== file.digest) throw conflict()
    processedFiles++
    report(true)
  }
  const createdFiles = []
  const createdDirectories = []
  const rollback = async () => {
    for (const file of [...createdFiles].reverse()) await fs.promises.unlink(file).catch(() => {})
    // rmdir only removes empty directories created by this operation.
    for (const directory of [...createdDirectories].reverse()) await fs.promises.rmdir(directory).catch(() => {})
  }
  const cleanup = async () => {
    begin('cleaning', files.reduce((sum, file) => sum + 2 * file.size, 0))
    const rootStat = await fs.promises.lstat(source)
    if (rootStat.isSymbolicLink() || rootStat.ino !== sourceStat.ino || rootStat.dev !== sourceStat.dev || await fs.promises.realpath(source) !== realSource) {
      throw failure('CONFLICT', '旧目录在迁移期间发生变化')
    }
    const verifiedStats = []
    const sameFile = (left, right) => !right.isSymbolicLink() && right.isFile() && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => left[key] === right[key])
    // Recheck all copies before deleting any originals, including reused files.
    for (const file of files) {
      currentFile = path.relative(source, file.from)
      const [original, copy] = await Promise.all([fs.promises.lstat(file.from), fs.promises.lstat(file.to)])
      if (!original.isFile() || original.isSymbolicLink() || !copy.isFile() || copy.isSymbolicLink()
        || !contains(realSource, await fs.promises.realpath(file.from))
        || !contains(realDestination, await fs.promises.realpath(file.to))
        || await digestFile(file.from, countBytes) !== file.digest || await digestFile(file.to, countBytes) !== file.digest
        || !sameFile(original, await fs.promises.lstat(file.from)) || !sameFile(copy, await fs.promises.lstat(file.to))) {
        throw failure('CONFLICT', '模型文件在迁移期间发生变化')
      }
      verifiedStats.push({ file, original, copy })
    }
    for (const { file, original, copy } of verifiedStats) {
      if (!sameFile(original, await fs.promises.lstat(file.from)) || !sameFile(copy, await fs.promises.lstat(file.to))
        || !contains(realSource, await fs.promises.realpath(file.from)) || !contains(realDestination, await fs.promises.realpath(file.to))) {
        throw failure('CONFLICT', '模型文件在清理期间发生变化')
      }
      currentFile = path.relative(source, file.from)
      await fs.promises.unlink(file.from)
      processedFiles++
      report(true)
    }
    // Nonrecursive removal leaves newly added files and their directories intact.
    for (const directory of [...sourceDirectories].reverse()) {
      const stat = await fs.promises.lstat(directory)
      if (stat.isSymbolicLink() || !contains(realSource, await fs.promises.realpath(directory))) throw conflict()
      await fs.promises.rmdir(directory)
    }
  }
  try {
    for (const directory of directories) {
      await fs.promises.mkdir(directory)
      createdDirectories.push(directory)
    }
    totalFiles = missingFiles.length
    begin('copying', requiredBytes)
    for (const file of missingFiles) {
      currentFile = path.relative(source, file.from)
      const output = await fs.promises.open(file.to, 'wx')
      createdFiles.push(file.to)
      const counter = new Transform({ transform(chunk, _encoding, callback) { countBytes(chunk.length); callback(null, chunk) } })
      await pipeline(fs.createReadStream(file.from), counter, output.createWriteStream())
      processedFiles++
      report(true)
    }
    totalFiles = files.length
    begin('verifying', files.reduce((sum, file) => sum + file.size, 0))
    for (const file of files) {
      currentFile = path.relative(source, file.from)
      if (await digestFile(file.to, countBytes) !== file.digest) throw failure('VERIFY', '工作流文件迁移校验未通过，请重试，原目录和文件已保留')
      processedFiles++
      report(true)
    }
    return { rollback, cleanup }
  } catch (error) {
    await rollback()
    throw error
  }
}

module.exports = { copyModelRoot }
