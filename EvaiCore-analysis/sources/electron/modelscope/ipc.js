const { ModelScopeError } = require('./modelScopeClient')
const fs = require('fs')
const path = require('path')
const { inspectArchive } = require('../comfyui/archiveInspection')
const imagePublisher = require('../comfyui/catalogPublisher')
const { formatModelScopeError } = require('../services/moduleErrorMessages')

function createModelScopeIpc({ getClient, getWindows, pickArchiveFile, pickModelFile, onRepositoryChanged }) {
  const invoke = async (operation, context = {}) => {
    try {
      const client = getClient()
      const data = await operation(client)
      if (context.changedRepository && onRepositoryChanged) {
        // A completed cloud write remains successful even if local cache IO fails.
        const notify = async () => {
          try { await onRepositoryChanged(context.changedRepository) } catch {}
        }
        const jobId = data?.jobId || data?.taskId
        if (jobId) {
          // Upload IPC starts a job; accepting it does not mean its commit exists yet.
          if (client.waitForJob) void Promise.resolve().then(() => client.waitForJob(jobId)).then(notify).catch(() => {})
        } else {
          await notify()
        }
      }
      return { ok: true, data }
    }
    catch (error) {
      const normalized = error instanceof ModelScopeError ? error : new ModelScopeError('IO', String(error?.message || error))
      const formatted = formatModelScopeError(normalized, context)
      if (context.imageManager && ['VALIDATION', 'CONFLICT'].includes(normalized.code)) formatted.message = `${context.operation}：${normalized.message}`
      if (context.imageManager && normalized.code === 'AUTH') formatted.message = 'ModelScope 拒绝了此操作，请验证 Token 并确认它具有镜像仓库的写入权限。'
      return { ok: false, code: formatted.code, error: formatted.message, ...(normalized.details ? { details: normalized.details } : {}) }
    }
  }

  return {
    handlers: {
      'modelscope-pick-model-file': (event) => invoke(async (client) => {
        if (typeof pickModelFile !== 'function') throw new ModelScopeError('IO', '原生工作流资源文件选择器不可用，请重启桌面应用后重试')
        const selected = await pickModelFile(event)
        if (!selected) return null
        return client.authorizeUploadFile(selected)
      }, { operation: '选择上传工作流资源文件' }),
      'comfyui-images-pick-archive': (event) => invoke(async (client) => {
        if (typeof pickArchiveFile !== 'function') throw new ModelScopeError('IO', '原生 ZIP 文件选择器不可用')
        const selected = await pickArchiveFile(event)
        if (!selected) return null
        if (typeof selected !== 'string' || path.extname(selected).toLowerCase() !== '.zip') throw new ModelScopeError('VALIDATION', '请选择 ZIP 环境包')
        const localPath = path.resolve(selected)
        const realPath = fs.realpathSync(localPath)
        const before = fs.statSync(realPath)
        if (!before.isFile()) throw new ModelScopeError('VALIDATION', '请选择 ZIP 文件')
        const inspection = await inspectArchive(realPath)
        const after = fs.statSync(localPath)
        if (fs.realpathSync(localPath) !== realPath || before.size !== after.size || before.mtimeMs !== after.mtimeMs
          || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino || before.dev !== after.dev) {
          throw new ModelScopeError('VERIFY', 'ZIP 文件在检查过程中发生变化，请重新选择')
        }
        const authorized = client.authorizeUploadFile(localPath)
        return { ...authorized, inspection }
      }, { operation: '选择 ComfyUI 环境包', imageManager: true }),
      'comfyui-images-load': () => invoke(imagePublisher.loadImages, { operation: '读取 ComfyUI 镜像仓库', imageManager: true }),
      'comfyui-images-save': (_event, payload = {}) => invoke((client) => imagePublisher.saveImages(client, payload), { operation: '发布 ComfyUI 镜像目录', imageManager: true, changedRepository: { repoType: 'model', repoId: 'lmh2025/ComfyUI_0829', revision: 'master' } }),
      'comfyui-images-delete-archive': (_event, payload = {}) => invoke((client) => imagePublisher.deleteArchive(client, payload), { operation: '删除 ComfyUI 环境包', imageManager: true }),
      'comfyui-images-upload-archive': (_event, payload = {}) => invoke((client) => imagePublisher.uploadArchive(client, payload), { operation: '上传 ComfyUI 环境包', imageManager: true }),
      'modelscope-get-config': () => invoke((client) => client.checkAuthentication(), { operation: '验证 ModelScope 配置' }),
      'modelscope-login': (_event, payload = {}) => invoke((client) => client.login(payload), { operation: '登录 ModelScope' }),
      'modelscope-set-token': (_event, token) => invoke((client) => client.setToken(token), { operation: '保存 ModelScope Token' }),
      'modelscope-clear-token': () => invoke((client) => client.clearToken(), { operation: '清除 ModelScope Token' }),
      'modelscope-repo-info': (_event, payload = {}) => invoke((client) => client.repoInfo(payload.repoType, payload.repoId, payload.revision), { operation: '读取 ModelScope 仓库信息', repoId: payload.repoId }),
      'modelscope-repo-files': (_event, payload = {}) => invoke((client) => client.repoFiles(payload.repoType, payload.repoId, payload.revision, payload.path), { operation: '读取 ModelScope 文件列表', repoId: payload.repoId, filePath: payload.path }),
      'modelscope-resolve-model-url': (_event, payload = {}) => invoke((client) => client.resolveModelUrl(payload.url), { operation: '解析 ModelScope 工作流资源地址' }),
      'modelscope-repo-revisions': (_event, payload = {}) => invoke((client) => client.repoRevisions(payload.repoType, payload.repoId), { operation: '读取 ModelScope 版本列表', repoId: payload.repoId }),
      'modelscope-create-repo': (_event, payload = {}) => invoke((client) => client.createRepo(payload), { operation: '创建 ModelScope 仓库', repoId: payload.repoId }),
      'modelscope-delete-repo': (_event, payload = {}) => invoke((client) => client.deleteRepo(payload.repoType, payload.repoId), { operation: '删除 ModelScope 仓库', repoId: payload.repoId, changedRepository: payload }),
      'modelscope-create-tag': (_event, payload = {}) => invoke((client) => client.createTag(payload), { operation: '创建 ModelScope 标签', repoId: payload.repoId }),
      'modelscope-create-commit': (_event, payload = {}) => invoke((client) => client.createCommit(payload), { operation: '提交 ModelScope 文件', repoId: payload.repoId, changedRepository: payload }),
      'modelscope-validate-blobs': (_event, payload = {}) => invoke((client) => client.validateBlobs(payload), { operation: '校验 ModelScope 文件对象', repoId: payload.repoId }),
      'modelscope-get-download-url': (_event, payload = {}) => invoke((client) => client.getDownloadUrl(payload), { operation: '生成 ModelScope 下载地址', repoId: payload.repoId, filePath: payload.filePath }),
      'modelscope-read-file': (_event, payload = {}) => invoke((client) => client.readFile(payload), { operation: '读取 ModelScope 文件', repoId: payload.repoId, filePath: payload.filePath }),
      'modelscope-download-file': (_event, payload = {}) => invoke((client) => client.downloadFile(payload), { operation: '下载 ModelScope 文件', repoId: payload.repoId, filePath: payload.filePath }),
      'modelscope-download-archive': (_event, payload = {}) => invoke((client) => client.downloadArchive(payload), { operation: '下载 ModelScope 环境包', repoId: payload.repoId }),
      'modelscope-download-folder': (_event, payload = {}) => invoke((client) => client.downloadFolder(payload), { operation: '下载 ModelScope 目录', repoId: payload.repoId, filePath: payload.path }),
      'modelscope-upload-file': (_event, payload = {}) => invoke((client) => client.uploadFile(payload), { operation: '上传 ModelScope 文件', repoId: payload.repoId, filePath: payload.filePath, ...(payload.commitMessage ? { changedRepository: payload } : {}) }),
      'modelscope-upload-content': (_event, payload = {}) => invoke((client) => client.uploadContent(payload), { operation: '上传 ModelScope 内容', repoId: payload.repoId, filePath: payload.filePath, changedRepository: payload }),
      'modelscope-upload-folder': (_event, payload = {}) => invoke((client) => client.uploadFolder(payload), { operation: '上传 ModelScope 目录', repoId: payload.repoId }),
      'modelscope-delete-file': (_event, payload = {}) => invoke((client) => client.deleteFile(payload), { operation: '删除 ModelScope 文件', repoId: payload.repoId, filePath: payload.filePath, changedRepository: payload }),
      'modelscope-get-job': (_event, jobId) => invoke((client) => client.getJob(jobId), { operation: '读取 ModelScope 任务状态' }),
      'modelscope-cancel-job': (_event, jobId) => invoke((client) => client.cancelJob(jobId), { operation: '取消 ModelScope 任务' }),
    },
    attachProgressForwarding(client) {
      return client.onProgress((payload) => {
        const { controller, promise, resolve, reject, ...safePayload } = payload || {}
        for (const win of getWindows()) {
          if (!win || win.isDestroyed()) continue
          win.webContents.send('modelscope-progress', safePayload)
          win.webContents.send('task-progress', safePayload)
        }
      })
    },
  }
}

module.exports = { createModelScopeIpc }
