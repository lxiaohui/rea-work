const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { pipeline } = require('stream/promises')
const { Transform } = require('stream')
const { CanvasRepositoryError } = require('./canvasProjectRepository')

const MARKER = '.evai-canvas-storage.json'
const MANAGED = ['assets', 'projects', 'previews', 'migrations', 'index.json', 'settings.json', 'runs.json', MARKER]
const LOCATOR = 'canvas-storage-location.json'
async function stat(file) {
  try { return await fs.promises.lstat(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
function within(parent, child) {
  const relative = path.relative(parent, child)
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}
async function canonical(file) {
  const resolved = path.resolve(file)
  try { return await fs.promises.realpath(resolved) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const parent = path.dirname(resolved)
    if (parent === resolved) throw error
    return path.join(await canonical(parent), path.basename(resolved))
  }
}
async function readStorageLocation(userDataDir, { withStatus = false } = {}) {
  const file = path.join(userDataDir, LOCATOR)
  if (!await stat(file)) return null
  const value = JSON.parse(await fs.promises.readFile(file, 'utf8'))
  if (value.version !== 1 || typeof value.root !== 'string' || !path.isAbsolute(value.root)) throw new CanvasRepositoryError('IO', '素材目录记录已损坏，请恢复目录记录后重试')
  const root = await stat(value.root)
  if (!root || !await stat(path.join(value.root, MARKER))) throw new CanvasRepositoryError('IO', '原素材目录不可用，请恢复原目录或连接原磁盘后重试', { storageRoot: value.root, missingStorage: root ? 'marker' : 'directory' })
  return withStatus ? { root: value.root, skipStartupMigration: value.skipStartupMigration === true } : value.root
}
async function saveStorageLocation(userDataDir, root, { skipStartupMigration = false } = {}) {
  await fs.promises.mkdir(userDataDir, { recursive: true })
  const file = path.join(userDataDir, LOCATOR)
  if (root === null) { await fs.promises.rm(file, { force: true }); return }
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  try {
    await fs.promises.writeFile(temporary, JSON.stringify({ version: 1, root: path.resolve(root), ...(skipStartupMigration ? { skipStartupMigration: true } : {}) }))
    await fs.promises.rename(temporary, file)
  } finally { await fs.promises.rm(temporary, { force: true }) }
}
async function hash(file, signal, onActivity) {
  signal?.throwIfAborted()
  const value = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(file, { signal })) { value.update(chunk); onActivity?.() }
  return value.digest('hex')
}
async function copyFile(from, to, signal, onActivity) {
  signal?.throwIfAborted()
  const { mode } = await fs.promises.stat(from)
  const progress = new Transform({ transform(chunk, _encoding, callback) { onActivity?.(); callback(null, chunk) } })
  await pipeline(fs.createReadStream(from), progress, fs.createWriteStream(to, { flags: 'wx', mode }), { signal })
  signal?.throwIfAborted()
}
async function enumerate(root, relative, files, directories, signal, onActivity) {
  signal?.throwIfAborted()
  const entry = await stat(path.join(root, relative))
  signal?.throwIfAborted()
  if (!entry) return
  onActivity?.()
  if (entry.isSymbolicLink()) throw new CanvasRepositoryError('VALIDATION', '素材目录含符号链接，无法安全迁移')
  if (entry.isDirectory()) {
    directories.push(relative)
    for (const name of await fs.promises.readdir(path.join(root, relative))) await enumerate(root, path.join(relative, name), files, directories, signal, onActivity)
  } else if (entry.isFile()) files.push({ relative, size: entry.size, mtime: entry.mtime, atime: entry.atime })
  else throw new CanvasRepositoryError('VALIDATION', '素材目录含无法迁移的特殊文件')
}
async function owned(root) {
  if (await stat(path.join(root, MARKER))) {
    try { return JSON.parse(await fs.promises.readFile(path.join(root, MARKER), 'utf8')).version === 1 } catch { return false }
  }
  // The original layout predates markers. Only recognize that legacy directory.
  if (path.basename(root) !== 'canvas') return false
  try {
    const value = JSON.parse(await fs.promises.readFile(path.join(root, 'index.json'), 'utf8'))
    return value.version === 1 && Array.isArray(value.projects)
  } catch { return false }
}

async function cleanupMaterialsSource(sourcePath, destinationPath, { trusted = false, signal, onActivity } = {}) {
  signal?.throwIfAborted()
  const source = await canonical(sourcePath), destination = await canonical(destinationPath)
  if (trusted && source !== path.resolve(sourcePath)) throw new CanvasRepositoryError('VALIDATION', '旧目录位置已变化，暂不清理')
  if (source === destination || !await stat(source)) return []
  if (within(source, destination) || within(destination, source)) throw new CanvasRepositoryError('VALIDATION', '旧数据清理路径不能包含当前素材目录')
  if (!trusted && !await owned(source)) return []
  // Only these application-owned entries are removed. Never recursively remove a user-selected root.
  for (const name of MANAGED) {
    signal?.throwIfAborted()
    const target = path.resolve(source, name)
    if (!within(source, target) || target === source) throw new CanvasRepositoryError('VALIDATION', '旧数据清理路径无效')
    try { await fs.promises.rm(target, { recursive: true, force: true }); onActivity?.() }
    catch (error) { return [{ source, message: error.message }] }
  }
  try { await fs.promises.rmdir(source) } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) return [{ source, message: error.message }] }
  return []
}

async function cleanupPreviousMaterials(sources, destinationPath, { signal, onActivity } = {}) {
  signal?.throwIfAborted()
  // Historical backups may predate cleanup journals. Require a readable current snapshot first.
  const destination = await canonical(destinationPath)
  if (!await owned(destination)) return
  try {
    const index = JSON.parse(await fs.promises.readFile(path.join(destination, 'index.json'), 'utf8'))
    const assets = JSON.parse(await fs.promises.readFile(path.join(destination, 'assets', 'index.json'), 'utf8'))
    if (index.version !== 1 || !Array.isArray(index.projects) || assets.version !== 1 || !assets.assets) return
  } catch { return }
  for (const source of new Set(sources)) {
    signal?.throwIfAborted()
    if (typeof source !== 'string' || !path.isAbsolute(source)) continue
    try {
      const sourceRoot = await canonical(source)
      if (sourceRoot === destination || !await owned(sourceRoot)) continue
      if (!await stat(path.join(sourceRoot, 'index.json')) || await hash(path.join(sourceRoot, 'index.json'), signal, onActivity) !== await hash(path.join(destination, 'index.json'), signal, onActivity)) continue
      const files = [], directories = []
      for (const name of MANAGED) if (name !== MARKER) await enumerate(sourceRoot, name, files, directories, signal, onActivity)
      // A history entry is not proof of a committed canvas migration. Keep unique/changed files.
      let identical = true
      for (const file of files) {
        signal?.throwIfAborted()
        const target = path.join(destination, file.relative)
        const entry = await stat(target)
        if (!entry?.isFile() || entry.isSymbolicLink() || entry.size !== file.size || await hash(path.join(sourceRoot, file.relative), signal, onActivity) !== await hash(target, signal, onActivity)) {
          identical = false; break
        }
      }
      if (identical) await cleanupMaterialsSource(sourceRoot, destination, { signal, onActivity })
    } catch (error) { if (signal?.aborted) throw error /* Keep unavailable, changed or overlapping roots. */ }
  }
}

async function recoverInterruptedStorage(rootPath, authoritativeRoot, { signal, cleanupCommitted = true, onActivity } = {}) {
  const root = await canonical(rootPath)
  if (!await stat(root)) return
  for (const name of await fs.promises.readdir(root)) {
    signal?.throwIfAborted()
    if (!/^\.evai-migrate-[a-f0-9-]{36}$/.test(name)) continue
    const stage = path.join(root, name)
    if ((await stat(stage)).isSymbolicLink()) throw new CanvasRepositoryError('VALIDATION', '迁移恢复目录无效')
    const file = path.join(stage, 'journal.json')
    if (!await stat(file)) {
      // Copying had not reached the swap, so no destination entries were touched.
      await fs.promises.rm(stage, { recursive: true, force: true }); onActivity?.(); continue
    }
    const journal = JSON.parse(await fs.promises.readFile(file, 'utf8'))
    if (journal.version !== 1 || journal.destination !== root || !Array.isArray(journal.entries) || journal.entries.some(item => !MANAGED.includes(item.name))) throw new CanvasRepositoryError('IO', '目录迁移记录已损坏，请恢复备份后重试')
    // The locator can point here only after every entry was installed and verified.
    const authoritative = await canonical(authoritativeRoot) === root
    if (authoritative && journal.state === 'committed') {
      // Source deletion is optional once the destination is authoritative.
      if (!cleanupCommitted) continue
      if (typeof journal.source !== 'string' || !path.isAbsolute(journal.source)) throw new CanvasRepositoryError('IO', '旧目录清理记录无效')
      const errors = await cleanupMaterialsSource(journal.source, root, { trusted: true, signal, onActivity })
      if (errors.length) continue // Keep the journal and retry when the file is no longer in use.
    } else if (!authoritative || journal.state !== 'installed') {
      for (const entry of [...journal.entries].reverse()) {
        const backup = path.join(stage, 'backup', entry.name)
        const target = path.join(root, entry.name)
        if (await stat(backup)) {
          await fs.promises.rm(target, { recursive: true, force: true })
          await fs.promises.rename(backup, target)
        } else if (!entry.existed && entry.hasNext && !await stat(path.join(stage, 'snapshot', entry.name))) {
          await fs.promises.rm(target, { recursive: true, force: true })
        }
        onActivity?.()
      }
    }
    await fs.promises.rm(stage, { recursive: true, force: true })
    onActivity?.()
  }
}

async function prepareMaterialsStorage(sourcePath, destinationPath, onProgress = () => {}, { signal, cleanupCommitted = true, onActivity } = {}) {
  signal?.throwIfAborted()
  const source = await canonical(sourcePath), destination = await canonical(destinationPath)
  await recoverInterruptedStorage(source, source, { signal, cleanupCommitted, onActivity })
  signal?.throwIfAborted()
  if (source === destination) {
    // Windows rejects mkdir on an existing drive root, even with recursive: true.
    if (!(await stat(destination))?.isDirectory()) await fs.promises.mkdir(destination, { recursive: true })
    if (!await stat(path.join(destination, MARKER))) await fs.promises.writeFile(path.join(destination, MARKER), JSON.stringify({ version: 1 }))
    return { root: destination, commit: async () => {}, rollback: async () => {} }
  }
  if (within(source, destination) || within(destination, source)) throw new CanvasRepositoryError('VALIDATION', '新旧素材目录不能互相包含，请选择独立文件夹', { migrationBlocked: true })
  await recoverInterruptedStorage(destination, source, { signal, cleanupCommitted, onActivity })
  signal?.throwIfAborted()
  const existing = []
  for (const name of MANAGED) if (await stat(path.join(destination, name))) existing.push(name)
  if (existing.length && !await owned(destination)) throw new CanvasRepositoryError('CONFLICT', '所选目录有同名数据，请选择其他目录，避免覆盖已有文件', { migrationBlocked: true })
  const files = [], directories = []
  for (const name of MANAGED) if (name !== MARKER) await enumerate(source, name, files, directories, signal, onActivity)
  // A fresh installation may already have an owned portable directory.
  if (!await stat(source) && existing.length) return { root: destination, rollbackRoot: destination, commit: async () => {}, rollback: async () => {} }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  let copiedBytes = 0
  onProgress({ phase: 'copying', copiedBytes, totalBytes })
  if (!(await stat(destination))?.isDirectory()) await fs.promises.mkdir(destination, { recursive: true })
  const stage = path.join(destination, `.evai-migrate-${crypto.randomUUID()}`)
  const snapshot = path.join(stage, 'snapshot'), backup = path.join(stage, 'backup')
  const installed = [], backed = []
  let settled = false
  async function rollback() {
    if (settled) return
    for (const name of [...installed].reverse()) await fs.promises.rm(path.join(destination, name), { recursive: true, force: true })
    for (const name of [...backed].reverse()) await fs.promises.rename(path.join(backup, name), path.join(destination, name))
    await fs.promises.rm(stage, { recursive: true, force: true })
    settled = true
  }
  try {
    await fs.promises.mkdir(snapshot, { recursive: true })
    await fs.promises.mkdir(backup)
    for (const relative of directories) { signal?.throwIfAborted(); await fs.promises.mkdir(path.join(snapshot, relative), { recursive: true }); onActivity?.() }
    for (const file of files) {
      signal?.throwIfAborted()
      const from = path.join(source, file.relative), to = path.join(snapshot, file.relative)
      await copyFile(from, to, signal, onActivity)
      if (await hash(from, signal, onActivity) !== await hash(to, signal, onActivity)) throw new CanvasRepositoryError('IO', '素材文件校验失败，原目录保持不变')
      await fs.promises.utimes(to, file.atime, file.mtime)
      copiedBytes += file.size
      onProgress({ phase: 'copying', copiedBytes, totalBytes })
    }
    signal?.throwIfAborted()
    await fs.promises.writeFile(path.join(snapshot, MARKER), JSON.stringify({ version: 1 }))
    const entries = []
    for (const name of MANAGED) entries.push({ name, existed: !!await stat(path.join(destination, name)), hasNext: !!await stat(path.join(snapshot, name)) })
    const journal = { version: 1, source, destination, state: 'installing', entries }
    await fs.promises.writeFile(path.join(stage, 'journal.next'), JSON.stringify(journal))
    await fs.promises.rename(path.join(stage, 'journal.next'), path.join(stage, 'journal.json'))
    for (const name of MANAGED) {
      signal?.throwIfAborted()
      if (await stat(path.join(destination, name))) {
        await fs.promises.rename(path.join(destination, name), path.join(backup, name)); backed.push(name)
      }
      if (await stat(path.join(snapshot, name))) {
        await fs.promises.rename(path.join(snapshot, name), path.join(destination, name)); installed.push(name)
      }
      onActivity?.()
    }
    await fs.promises.writeFile(path.join(stage, 'journal.next'), JSON.stringify({ ...journal, state: 'installed' }))
    await fs.promises.rename(path.join(stage, 'journal.next'), path.join(stage, 'journal.json'))
    signal?.throwIfAborted()
    return { root: destination, rollback, commit: async ({ removeSource = true, signal: commitSignal = signal } = {}) => {
      settled = true
      try {
        commitSignal?.throwIfAborted()
        if (removeSource) {
          // Persist the irreversible commit before deleting anything, so shutdown can safely retry cleanup.
          await fs.promises.writeFile(path.join(stage, 'journal.next'), JSON.stringify({ ...journal, state: 'committed' }))
          await fs.promises.rename(path.join(stage, 'journal.next'), path.join(stage, 'journal.json'))
          const errors = await cleanupMaterialsSource(source, destination, { trusted: true, signal: commitSignal, onActivity })
          if (errors.length) return { cleanupErrors: errors }
        }
        await fs.promises.rm(stage, { recursive: true, force: true })
        return { cleanupErrors: [] }
      } catch (error) {
        // Configuration has committed. A locked file/journal must not make the UI revert to the old path.
        return { cleanupErrors: [{ source, message: error.message }] }
      }
    } }
  } catch (error) { await rollback(); throw error }
}

// Recovery is explicitly requested, rather than inferred from stale backups on every boot.
// The receipt is permanent so later edits and deletions never trigger another import.
async function applyMaterialsRecoveryRequest(userDataDir, destinationPath, onProgress = () => {}, { signal, onActivity } = {}) {
  signal?.throwIfAborted()
  const receiptFile = path.join(userDataDir, 'materials-storage-recovery.json')
  if (!await stat(receiptFile)) return
  const request = JSON.parse(await fs.promises.readFile(receiptFile, 'utf8'))
  if (request.version !== 1 || !['requested', 'committed', 'completed'].includes(request.state)) throw new CanvasRepositoryError('VALIDATION', '素材恢复记录无效')
  if (request.state === 'completed') return
  const saveReceipt = async (state) => {
    const temporary = `${receiptFile}.${crypto.randomUUID()}.tmp`
    try {
      await fs.promises.writeFile(temporary, JSON.stringify({ ...request, state }))
      await fs.promises.rename(temporary, receiptFile)
    } finally { await fs.promises.rm(temporary, { force: true }) }
  }
  if (request.state === 'committed') {
    try {
      const source = await canonical(path.join(userDataDir, 'canvas')), destination = await canonical(destinationPath)
      // A later directory switch must never block the active library or clean a reused old root.
      if (source === destination || await canonical(request.source) !== source || await canonical(request.expectedRoot) !== destination) return
      if (!(await cleanupMaterialsSource(source, destination, { signal, onActivity })).length) await saveReceipt('completed')
    } catch { /* Retry optional cleanup later; the recovered library remains usable. */ }
    return
  }
  const source = await canonical(path.join(userDataDir, 'canvas')), destination = await canonical(destinationPath)
  if (source === destination || await canonical(request.source) !== source || await canonical(request.expectedRoot) !== destination) throw new CanvasRepositoryError('VALIDATION', '素材恢复目录已变化，原数据保持不变')
  const readIndex = async (root, relative) => JSON.parse(await fs.promises.readFile(path.join(root, relative), 'utf8'))
  const oldIndex = await readIndex(source, 'index.json'), currentIndex = await readIndex(destination, 'index.json')
  const oldAssets = await readIndex(source, 'assets/index.json'), currentAssets = await readIndex(destination, 'assets/index.json')
  if (![oldIndex, currentIndex].every(value => value.version === 1 && Array.isArray(value.projects)) || ![oldAssets, currentAssets].every(value => value.version === 1 && value.assets && Array.isArray(value.catalog))) throw new CanvasRepositoryError('IO', '素材恢复索引无效，原数据保持不变')
  const staging = await fs.promises.mkdtemp(path.join(userDataDir, '.evai-recovery-'))
  let tx
  try {
    const snapshot = await prepareMaterialsStorage(destination, staging, onProgress, { signal, onActivity })
    await snapshot.commit({ removeSource: false })
    const files = [], directories = []
    for (const name of MANAGED) if (name !== MARKER && name !== 'previews') await enumerate(source, name, files, directories, signal, onActivity)
    for (const relative of directories) { signal?.throwIfAborted(); await fs.promises.mkdir(path.join(staging, relative), { recursive: true }); onActivity?.() }
    const currentProjects = new Set(currentIndex.projects.map(item => item.projectId))
    for (const file of files) {
      signal?.throwIfAborted()
      const parts = file.relative.split(path.sep)
      if (parts[0] === 'projects' && currentProjects.has(parts[1])) continue
      const target = path.join(staging, file.relative)
      const existing = await stat(target)
      onActivity?.()
      if (existing) continue // Current content is authoritative, including cancellation metadata.
      await copyFile(path.join(source, file.relative), target, signal, onActivity)
      if (await hash(path.join(source, file.relative), signal, onActivity) !== await hash(target, signal, onActivity)) throw new CanvasRepositoryError('IO', '恢复文件校验失败，原数据保持不变')
    }
    const mergedAssets = { ...oldAssets, ...currentAssets, assets: { ...oldAssets.assets, ...currentAssets.assets } }
    const currentCatalog = new Set(currentAssets.catalog.map(item => item.id))
    mergedAssets.catalog = [...currentAssets.catalog, ...oldAssets.catalog.filter(item => !currentCatalog.has(item.id))]
    for (const metadata of Object.values(mergedAssets.assets)) {
      signal?.throwIfAborted()
      const target = path.resolve(staging, metadata.relativePath)
      if (!within(staging, target) || !(await stat(target))?.isFile()) throw new CanvasRepositoryError('IO', '恢复素材原文件缺失，原数据保持不变')
      onActivity?.()
    }
    await fs.promises.writeFile(path.join(staging, 'assets/index.json'), JSON.stringify(mergedAssets))
    await fs.promises.writeFile(path.join(staging, 'index.json'), JSON.stringify({ ...currentIndex, projects: [...currentIndex.projects, ...oldIndex.projects.filter(item => !currentProjects.has(item.projectId))] }))
    tx = await prepareMaterialsStorage(staging, destination, onProgress, { signal, onActivity })
    // Finish the snapshot swap before the receipt: an installed journal could otherwise roll
    // back on restart while a committed receipt deletes the remaining original library.
    const commit = await tx.commit({ removeSource: false })
    if (commit?.cleanupErrors?.length) throw new CanvasRepositoryError('IO', '恢复提交未完成，原数据保留，请重试')
    // Persist before removing the original. On restart, committed recovery retries cleanup only.
    await saveReceipt('committed')
    try {
      if (!(await cleanupMaterialsSource(source, destination, { signal, onActivity })).length) await saveReceipt('completed')
    } catch { /* Recovery is committed; a cleanup error must not block loading the recovered library. */ }
  } catch (error) {
    if (tx) await tx.rollback()
    throw error
  } finally { await fs.promises.rm(staging, { recursive: true, force: true }) }
}

module.exports = { prepareMaterialsStorage, readStorageLocation, saveStorageLocation, recoverInterruptedStorage, cleanupMaterialsSource, cleanupPreviousMaterials, applyMaterialsRecoveryRequest }
