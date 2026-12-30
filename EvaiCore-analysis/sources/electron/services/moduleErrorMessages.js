const MODEL_SCOPE_REASON_MESSAGES = [
  [/repoType must be model or dataset/i, '仓库类型只能是 model 或 dataset'],
  [/invalid repoId/i, '仓库 ID 格式不正确'],
  [/invalid revision/i, '版本或分支格式不正确'],
  [/invalid file path/i, '文件路径格式不正确'],
  [/destination is required/i, '必须指定下载目标文件'],
  [/token is required/i, '公开资源下载不需要 Token；当前接口仅支持公开资源'],
  [/download destination/i, '下载目标不在允许的资源目录内'],
  [/checksum mismatch/i, '文件校验和不匹配'],
  [/size mismatch/i, '文件大小与清单不匹配'],
]

const COMFYUI_REASON_MESSAGES = [
  [/environment directory cannot be a filesystem root/i, '不能选择磁盘根目录（如 D:\\、E:\\）。请先新建文件夹，再选择该文件夹，例如 E:\\Evai\\ComfyUI'],
  [/model directory cannot be a filesystem root/i, '不能选择磁盘根目录（如 D:\\、E:\\）。请先新建文件夹，再选择该文件夹，例如 E:\\Evai\\Models'],
  [/invalid environmentId/i, '环境 ID 格式不正确'],
  [/invalid version/i, '环境版本格式不正确'],
  [/paths? must be absolute/i, '目录必须使用绝对路径，且不能包含路径穿越'],
  [/migration paths? must be absolute/i, '迁移目录必须使用绝对路径，且不能包含路径穿越'],
  [/source path does not exist/i, '源目录不存在'],
  [/source path is not a configured/i, '源目录不是当前已配置的 ComfyUI 目录'],
  [/destination already exists/i, '目标目录已存在，请选择一个空目录'],
  [/destination cannot be inside source/i, '目标目录不能放在源目录内部'],
  [/model root points to a protected/i, '工作流资源目录不能使用系统保护目录'],
  [/environment and model directories cannot be the same or nested/i, '工作流和基础文件的安装路径需要独立分开，不能包含，建议例如D:\\evai\\jichu 和 D:\\evai\\gongzuoliu'],
  [/environment .* already exists/i, '相同 ID 和版本的环境已经存在'],
  [/environment not found/i, '找不到指定的 ComfyUI 环境'],
  [/entrypoint is missing/i, '环境缺少可用的启动入口'],
  [/does not contain the declared entrypoint/i, '环境包中没有声明的启动入口'],
  [/directory migration verification failed/i, '目录复制后的校验未通过'],
  [/checksum mismatch/i, '环境包校验和不匹配'],
  [/cached workflow detail .*SHA-256 verification failed/i, '本地工作流详情缓存已过期，客户端正在重新获取远程详情'],
  [/workflow detail .*SHA-256 verification failed/i, '远程工作流详情文件与目录索引的 SHA-256 不一致，请同步更新索引中的 detail.sha256'],
  [/download failed/i, '环境包下载失败'],
  [/extraction failed/i, '环境包解压失败'],
  [/invalid category/i, '工作流资源分类目录格式不正确'],
  [/invalid filename/i, '工作流资源文件名格式不正确'],
  [/invalid model manifest/i, '工作流资源清单不完整，缺少下载地址、大小或校验和'],
  [/model not found/i, '找不到指定的工作流资源'],
  [/model download failed/i, '工作流资源下载失败'],
  [/model checksum mismatch/i, '工作流资源文件校验和不匹配'],
  [/downloadUrl or archivePath is required/i, '必须提供环境包下载地址或本地压缩包路径'],
  [/comfyui is not installed/i, 'ComfyUI 尚未安装'],
  [/no startup script found/i, '没有找到可用的 ComfyUI 启动脚本'],
]

function translateReason(message, table) {
  const raw = String(message || '').trim()
  if (!raw) return ''
  for (const [pattern, translation] of table) {
    if (pattern.test(raw)) return translation
  }
  return raw
}

function contextSuffix(context = {}) {
  const values = []
  if (context.repoId) values.push(`仓库“${context.repoId}”`)
  if (context.filePath) values.push(`文件“${context.filePath}”`)
  if (context.environmentId) values.push(`环境“${context.environmentId}${context.version ? `@${context.version}` : ''}”`)
  if (context.path) values.push(`目录“${context.path}”`)
  return values.length ? `（${values.join('，')}）` : ''
}

function comfyUIValidationReason(details) {
  const official = details?.official
  const messages = []
  const nodeErrors = official?.node_errors
  if (nodeErrors && typeof nodeErrors === 'object' && !Array.isArray(nodeErrors)) {
    for (const [nodeId, nodeError] of Object.entries(nodeErrors)) {
      const errors = Array.isArray(nodeError?.errors) ? nodeError.errors : []
      for (const item of errors) {
        if (typeof item === 'string' && item.trim()) messages.push(`节点 ${nodeId}：${item.trim()}`)
        else if (item && typeof item === 'object') {
          const message = String(item.message || item.type || '').trim()
          if (message) messages.push(`节点 ${nodeId}：${message}`)
        }
      }
    }
  }
  const topLevel = official?.error?.message || official?.message
  if (typeof topLevel === 'string' && topLevel.trim()) messages.unshift(topLevel.trim())
  return messages.slice(0, 5).join('；')
}

const COMFYUI_IO_REASONS = {
  EACCES: '权限不足，无法访问或写入该路径，请选择有写入权限的目录',
  EPERM: '系统拒绝该操作，可能是权限不足或文件受到保护',
  EBUSY: '文件或目录被占用，请关闭正在使用它的程序后重试',
  ENOSPC: '目标磁盘空间不足，请清理空间或更换磁盘',
  EROFS: '目标位于只读文件系统，请选择可写入的目录',
  ENOENT: '指定路径不存在或所在磁盘不可用，请确认磁盘和目录可访问',
  ENOTDIR: '路径中的某一项不是文件夹，请检查是否存在同名文件',
  EEXIST: '目标已存在，无法创建或替换，请检查是否存在同名文件或目录',
  ENAMETOOLONG: '路径过长，请选择层级更浅、名称更短的目录',
  EIO: '磁盘读写失败，请检查磁盘状态后重试',
}
const COMFYUI_IO_CODE_PATTERN = new RegExp(`(?:^|\\s)(${Object.keys(COMFYUI_IO_REASONS).join('|')})\\s*:`, 'i')

function comfyUIIOReason(error) {
  // Wrappers retain the native cause; older wrappers may only retain its message.
  let fallback = ''
  for (let current = error, depth = 0; current && depth < 8; current = current.cause, depth += 1) {
    const raw = String(current.message || '').trim()
    const nativeCode = String(current.code || '').toUpperCase()
    const code = Object.hasOwn(COMFYUI_IO_REASONS, nativeCode)
      ? nativeCode : raw.match(COMFYUI_IO_CODE_PATTERN)?.[1]?.toUpperCase()
    if (!code) continue
    const paths = [current.path, current.dest].filter((value) => typeof value === 'string' && value.trim())
    const location = paths.length ? `路径：${paths.map((value) => `“${value}”`).join(' → ')}` : raw
    const reason = `${COMFYUI_IO_REASONS[code]}（${code}）${location ? `。${location}` : ''}`
    if (paths.length || Object.hasOwn(COMFYUI_IO_REASONS, nativeCode)) return reason
    fallback ||= reason
  }
  return fallback
}

function formatModelScopeError(error, context = {}) {
  const code = String(error?.code || 'IO').trim().toUpperCase()
  const operation = String(context.operation || 'ModelScope 操作').trim()
  const target = contextSuffix(context)
  const reason = translateReason(error?.message, MODEL_SCOPE_REASON_MESSAGES)
  let message
  switch (code) {
    case 'VALIDATION':
      message = `${operation}的参数不正确${target}：${reason || '请检查仓库 ID、版本和文件路径。'}`
      break
    case 'NOT_FOUND':
      message = /^Job not found$/i.test(String(error?.message || ''))
        ? '找不到这次任务的进度，请重新发起操作。'
        : `ModelScope 找不到${target || '指定资源'}。请确认仓库公开可访问，且版本和文件路径正确。`
      break
    case 'AUTH':
      message = `ModelScope 拒绝了${operation}${target}。当前只支持公开资源下载，请确认资源没有访问限制。`
      break
    case 'NETWORK':
      message = `无法连接 ModelScope，${operation}${target}未完成。请检查网络连接后重试。`
      break
    case 'VERIFY':
      message = `ModelScope ${operation}${target}的文件校验失败，文件可能不完整。请删除临时文件后重新下载。`
      break
    case 'CONFLICT':
      message = `ModelScope ${operation}${target}发生冲突，目标文件可能已被其他任务占用。`
      break
    case 'BUSY':
      message = `当前无法${operation}${target}：ComfyUI 正在切换环境目录，请稍后重试。`
      break
    case 'CANCELLED':
      message = `ModelScope ${operation}${target}已取消。`
      break
    case 'API':
      message = `ModelScope 服务处理${operation}${target}时返回错误${reason ? `：${reason}` : '。请稍后重试。'}`
      break
    case 'IO':
    default:
      message = `本地文件系统无法完成 ModelScope ${operation}${target}。请检查磁盘空间、目录权限后重试。`
      break
  }
  return { code, message, technicalMessage: String(error?.message || '').trim() || undefined }
}

function formatComfyUIError(error, context = {}) {
  const rawCode = String(error?.code || 'IO').trim().toUpperCase()
  const code = Object.hasOwn(COMFYUI_IO_REASONS, rawCode) ? 'IO' : rawCode
  const operation = String(context.operation || 'ComfyUI 操作').trim()
  const target = contextSuffix(context)
  const reason = translateReason(error?.message, COMFYUI_REASON_MESSAGES)
  let message
  switch (code) {
    case 'VALIDATION':
      message = `${operation}的参数不正确${target}：${reason || '请检查环境 ID、版本和目录设置。'}`
      break
    case 'NOT_FOUND':
      message = `找不到${target || '指定的 ComfyUI 资源'}。请确认环境已经安装，目录仍然可访问。`
      break
    case 'BUSY':
      message = `当前无法${operation}${target}：ComfyUI 正在运行或仍有任务未结束，请停止后再试。`
      break
    case 'CONFLICT':
      message = `${operation}${target}发生冲突：目标已经存在或资源正被其他任务使用。`
      break
    case 'VERIFY':
      message = `${operation}${target}校验失败：文件不完整、校验和不匹配或启动入口缺失。请重新安装或重新迁移。`
      break
    case 'DISK_SPACE':
      message = `${operation}${target}失败：磁盘空间不足。请清理空间后重试。`
      break
    case 'ENVIRONMENT_BROKEN':
      message = `ComfyUI 环境${target}不可用：找不到有效的启动入口或运行文件。请重新校验环境。`
      break
    case 'NETWORK':
      message = /安装|下载.*环境|环境.*下载/.test(operation)
        ? `ComfyUI 环境下载${target}失败：网络请求超时或连接中断。请检查网络后点击重试，未完成的下载会继续。`
        : /工作流目录|工作流列表|工作流详情|工作流文件/.test(operation)
          ? `工作流目录${target}暂不可用：网络请求超时或连接中断。请检查网络后重试；这不代表本地 ComfyUI 服务未启动。`
          : `无法连接 ComfyUI${target}。请确认服务已启动，并检查地址和网络设置。`
      break
    case 'COMFYUI_VALIDATION': {
      const validationReason = comfyUIValidationReason(error?.details)
      message = `${operation}失败：ComfyUI 拒绝了工作流${validationReason ? `（${validationReason}）` : '，请检查节点参数和工作流资源文件是否已被当前环境加载。'}`
      break
    }
    case 'COMFYUI_EXECUTION':
      message = `${operation}失败：ComfyUI 返回了无效的运行状态。请查看 ComfyUI 运行日志。`
      break
    case 'CANCELLED':
      message = `ComfyUI ${operation}${target}已取消。`
      break
    case 'IO':
    default:
      message = `${/ComfyUI/i.test(operation) ? operation : `ComfyUI ${operation}`}${target}失败：${comfyUIIOReason(error) || reason || '本地文件读写或进程操作未完成。请检查目录权限、磁盘空间和运行日志。'}`
      break
  }
  return { code, message, technicalMessage: String(error?.message || '').trim() || undefined }
}

module.exports = { formatModelScopeError, formatComfyUIError }
