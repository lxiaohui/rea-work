// ComfyUI 控制层通用纯函数：
// 这里只放 URL/端口/能力结果拼装这类无副作用逻辑，方便主进程逐步瘦身。
function isLocalComfyUIUrl(value) {
  try {
    const hostname = new URL(String(value || '').trim()).hostname.toLowerCase()
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
  } catch {
    return false
  }
}

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

// 统一从 API 地址里提取端口，避免不同调用点默认值不一致。
function extractPortFromApiUrl(rawUrl, fallbackPort = 8188) {
  try {
    const parsed = new URL(String(rawUrl || '').trim())
    if (parsed.port) {
      const port = Number(parsed.port)
      return Number.isInteger(port) && port > 0 ? port : fallbackPort
    }
    return parsed.protocol === 'https:' ? 443 : 80
  } catch {
    return fallbackPort
  }
}

// 统一把空地址补成本地默认地址，保持旧行为不变。
function normalizeComfyUIApiUrl(rawUrl, defaultApiUrl = 'http://127.0.0.1:8188') {
  const normalized = String(rawUrl || '').trim()
  if (!normalized) return defaultApiUrl
  return normalized
}

function comfyUIPortConflictMessage(port = 8188, pid = null) {
  const owner = Number.isInteger(pid) && pid > 0 ? `（进程编号：${pid}）` : ''
  return `ComfyUI 运行端口${port}已被其他程序占用${owner}。请关闭占用该端口的程序后重试。`
}

// 主进程对外只返回这一种结构，避免各层自己拼字段。
function buildComfyUIProcessStatusResponse({
  running = false,
  starting = false,
  pid = null,
  owner = 'unknown',
  controlMode = 'unconfigured',
  canStart = false,
  canStop = false,
  canRestart = false,
  canSendRebootRequest = false,
  apiUrl = '',
  code = '',
  message = '',
  source = '',
} = {}) {
  return {
    running: Boolean(running),
    starting: Boolean(starting),
    pid: Number.isInteger(pid) ? pid : undefined,
    owner,
    controlMode,
    canStart: Boolean(canStart),
    canStop: Boolean(canStop),
    canRestart: Boolean(canRestart),
    canSendRebootRequest: Boolean(canSendRebootRequest),
    apiUrl: String(apiUrl || '').trim(),
    code: String(code || '').trim() || undefined,
    message: String(message || '').trim() || undefined,
    source: String(source || '').trim() || undefined,
  }
}

module.exports = {
  isLocalComfyUIUrl,
  isValidHttpUrl,
  extractPortFromApiUrl,
  normalizeComfyUIApiUrl,
  comfyUIPortConflictMessage,
  buildComfyUIProcessStatusResponse,
}
