// ComfyUI 健康检查纯函数：
// 这里只负责拼健康检查地址和做单次探活，不直接持有任何进程状态。
function normalizeComfyUIApiBaseUrl(apiUrl) {
  const rawUrl = String(apiUrl || '').trim()
  if (!rawUrl) return ''

  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return ''
    }
    return rawUrl.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

// 统一生成健康检查 URL 列表，确保本地 fallback 行为集中在一个地方。
function buildComfyUIHealthUrls(apiUrl, options = {}) {
  const normalizedApiUrl = normalizeComfyUIApiBaseUrl(apiUrl)
  const healthPath = String(options.healthPath || '/system_stats').trim() || '/system_stats'
  const defaultLocalApiUrl = String(options.defaultLocalApiUrl || 'http://127.0.0.1:8188').trim()
  const fallbackLocalhostApiUrl = String(
    options.fallbackLocalhostApiUrl || 'http://localhost:8188'
  ).trim()
  const urls = []

  if (normalizedApiUrl) {
    urls.push(`${normalizedApiUrl}${healthPath}`)
  } else {
    urls.push(`${defaultLocalApiUrl}${healthPath}`)
    urls.push(`${fallbackLocalhostApiUrl}${healthPath}`)
  }

  return [...new Set(urls.filter(Boolean))]
}

// 单次健康检查请求，调用方决定是否重试以及何时把失败判成致命错误。
async function checkComfyUIHealthOnce(url, options = {}) {
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 4000)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
      },
    })

    if (!response.ok) {
      return {
        ok: false,
        reachable: true,
        status: response.status,
        error: `HTTP ${response.status}`,
      }
    }

    return { ok: true, reachable: true, status: response.status, error: '' }
  } catch (error) {
    return {
      ok: false,
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    clearTimeout(timeout)
  }
}

module.exports = {
  normalizeComfyUIApiBaseUrl,
  buildComfyUIHealthUrls,
  checkComfyUIHealthOnce,
}
