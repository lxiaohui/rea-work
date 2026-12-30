const http = require('http')
const https = require('https')
const net = require('net')
const { shouldRouteHostThroughTunnel } = require('./comfyUIStartupNetworkPrimitives')

const ROUTER_SERVER_NAME = 'EVAI-ComfyUI-Domain-Router/1.0'

function normalizeListenHost(host = '') {
  return String(host || '').trim() || '127.0.0.1'
}

function invokeGetter(getter, fallbackValue) {
  if (typeof getter !== 'function') return fallbackValue
  try {
    const value = getter()
    return value == null ? fallbackValue : value
  } catch {
    return fallbackValue
  }
}

function normalizeRequestHeaders(headers = {}, extraHeaders = {}) {
  const nextHeaders = {}
  for (const [key, value] of Object.entries(headers || {})) {
    if (value == null) continue
    const normalizedKey = String(key || '').toLowerCase()
    if (!normalizedKey) continue
    if (normalizedKey === 'proxy-connection') continue
    if (normalizedKey === 'proxy-authorization') continue
    nextHeaders[key] = value
  }

  return {
    ...nextHeaders,
    ...extraHeaders,
  }
}

function parseProxyTargetUrl(rawUrl = '', headers = {}) {
  const trimmedUrl = String(rawUrl || '').trim()
  if (!trimmedUrl) return null

  try {
    const parsed = new URL(trimmedUrl)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
        path: `${parsed.pathname || '/'}${parsed.search || ''}`,
        absoluteUrl: parsed.toString(),
      }
    }
  } catch {
    // Fall back to host-header reconstruction below.
  }

  const hostHeader = String(headers.host || '').trim()
  if (!hostHeader) return null

  try {
    const parsedHost = new URL(`http://${hostHeader}`)
    const path = trimmedUrl.startsWith('/') ? trimmedUrl : `/${trimmedUrl.replace(/^\/+/, '')}`
    return {
      protocol: 'http:',
      hostname: parsedHost.hostname,
      port: Number(parsedHost.port || 80),
      path,
      absoluteUrl: `http://${parsedHost.host}${path}`,
    }
  } catch {
    return null
  }
}

function parseConnectAuthority(authority = '') {
  const trimmedAuthority = String(authority || '').trim()
  if (!trimmedAuthority) return null

  try {
    const parsed = new URL(`http://${trimmedAuthority}`)
    return {
      authority: trimmedAuthority,
      hostname: parsed.hostname,
      port: Number(parsed.port || 443),
    }
  } catch {
    return null
  }
}

function parseHttpProxyUrl(proxyUrl = '') {
  try {
    const parsed = new URL(String(proxyUrl || '').trim())
    if (parsed.protocol !== 'http:') return null

    const authHeader =
      parsed.username || parsed.password
        ? `Basic ${Buffer.from(
          `${decodeURIComponent(parsed.username || '')}:${decodeURIComponent(parsed.password || '')}`
        ).toString('base64')}`
        : ''

    return {
      hostname: parsed.hostname,
      port: Number(parsed.port || 80),
      authHeader,
    }
  } catch {
    return null
  }
}

function writePlainError(response, statusCode, message) {
  const status = Number(statusCode || 500)
  const body = String(message || http.STATUS_CODES[status] || 'Proxy Error')
  if (!response.headersSent) {
    response.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    })
  }
  response.end(body)
}

function writeSocketError(socket, statusCode, message) {
  if (!socket || socket.destroyed) return
  const status = Number(statusCode || 500)
  const reason = http.STATUS_CODES[status] || 'Proxy Error'
  const body = String(message || reason)
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n' +
      '\r\n' +
      body
  )
  socket.destroy()
}

function reportError(onLog, message, error) {
  if (typeof onLog !== 'function') return
  onLog({
    level: 'error',
    message: error ? `${message}: ${error.message}` : message,
  })
}

function pipeSocketsBidirectionally(left, right, initialChunk = null) {
  if (initialChunk?.length) {
    right.write(initialChunk)
  }

  left.pipe(right)
  right.pipe(left)

  const destroyBoth = () => {
    left.destroy()
    right.destroy()
  }

  left.on('error', destroyBoth)
  right.on('error', destroyBoth)
  left.on('close', () => right.destroy())
  right.on('close', () => left.destroy())
}

function createProxyAwareConnectHeaders(authority, authHeader = '') {
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    'Proxy-Connection: Keep-Alive',
  ]

  if (authHeader) {
    lines.push(`Proxy-Authorization: ${authHeader}`)
  }

  lines.push('', '')
  return lines.join('\r\n')
}

function resolveShouldUseTunnel(hostname, getTunnelHosts) {
  const tunnelHosts = invokeGetter(getTunnelHosts, [])
  return shouldRouteHostThroughTunnel(hostname, tunnelHosts)
}

function forwardHttpRequestDirect(request, response, target, onLog) {
  const transport = target.protocol === 'https:' ? https : http
  const upstreamRequest = transport.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: request.method,
      path: target.path,
      headers: normalizeRequestHeaders(request.headers),
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers)
      upstreamResponse.pipe(response)
    }
  )

  upstreamRequest.on('error', (error) => {
    reportError(onLog, `ComfyUI direct proxy request failed for ${target.absoluteUrl}`, error)
    writePlainError(response, 502, `Direct proxy request failed: ${error.message}`)
  })

  request.on('aborted', () => upstreamRequest.destroy())
  request.pipe(upstreamRequest)
}

function forwardHttpRequestViaTunnel(request, response, target, getUpstreamProxyUrl, onLog) {
  const upstreamProxy = parseHttpProxyUrl(invokeGetter(getUpstreamProxyUrl, ''))
  if (!upstreamProxy) {
    writePlainError(response, 502, 'Tunnel upstream proxy is unavailable')
    return
  }

  const headers = normalizeRequestHeaders(
    request.headers,
    upstreamProxy.authHeader ? { 'Proxy-Authorization': upstreamProxy.authHeader } : {}
  )

  const upstreamRequest = http.request(
    {
      hostname: upstreamProxy.hostname,
      port: upstreamProxy.port,
      method: request.method,
      path: target.absoluteUrl,
      headers,
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers)
      upstreamResponse.pipe(response)
    }
  )

  upstreamRequest.on('error', (error) => {
    reportError(onLog, `ComfyUI tunnel proxy request failed for ${target.absoluteUrl}`, error)
    writePlainError(response, 502, `Tunnel proxy request failed: ${error.message}`)
  })

  request.on('aborted', () => upstreamRequest.destroy())
  request.pipe(upstreamRequest)
}

function connectDirect(clientSocket, head, target, onLog) {
  const upstreamSocket = net.connect(target.port, target.hostname)

  upstreamSocket.on('connect', () => {
    clientSocket.write(`HTTP/1.1 200 Connection Established\r\nProxy-Agent: ${ROUTER_SERVER_NAME}\r\n\r\n`)
    pipeSocketsBidirectionally(clientSocket, upstreamSocket, head)
  })

  upstreamSocket.on('error', (error) => {
    reportError(onLog, `ComfyUI direct CONNECT failed for ${target.authority}`, error)
    writeSocketError(clientSocket, 502, `Direct CONNECT failed: ${error.message}`)
  })

  clientSocket.on('error', () => upstreamSocket.destroy())
}

function connectViaTunnel(clientSocket, head, target, getUpstreamProxyUrl, onLog) {
  const upstreamProxy = parseHttpProxyUrl(invokeGetter(getUpstreamProxyUrl, ''))
  if (!upstreamProxy) {
    writeSocketError(clientSocket, 502, 'Tunnel upstream proxy is unavailable')
    return
  }

  const upstreamSocket = net.connect(upstreamProxy.port, upstreamProxy.hostname)
  let handshakeBuffer = Buffer.alloc(0)
  let handshakeComplete = false

  upstreamSocket.on('connect', () => {
    upstreamSocket.write(createProxyAwareConnectHeaders(target.authority, upstreamProxy.authHeader))
  })

  // Parse only the upstream CONNECT response, then switch to raw piping.
  upstreamSocket.on('data', (chunk) => {
    if (handshakeComplete) return

    handshakeBuffer = Buffer.concat([handshakeBuffer, chunk])
    const headerEnd = handshakeBuffer.indexOf('\r\n\r\n')
    if (headerEnd < 0) return

    handshakeComplete = true
    upstreamSocket.removeAllListeners('data')

    const headerText = handshakeBuffer.slice(0, headerEnd).toString('utf8')
    const statusLine = headerText.split(/\r?\n/, 1)[0] || ''
    const remainder = handshakeBuffer.slice(headerEnd + 4)

    if (!/\s200\s/i.test(statusLine)) {
      reportError(onLog, `ComfyUI tunnel CONNECT rejected for ${target.authority}`, new Error(statusLine))
      writeSocketError(clientSocket, 502, `Tunnel CONNECT rejected: ${statusLine}`)
      upstreamSocket.destroy()
      return
    }

    clientSocket.write(`HTTP/1.1 200 Connection Established\r\nProxy-Agent: ${ROUTER_SERVER_NAME}\r\n\r\n`)
    pipeSocketsBidirectionally(clientSocket, upstreamSocket, head)
    if (remainder.length) {
      clientSocket.write(remainder)
    }
  })

  upstreamSocket.on('error', (error) => {
    reportError(onLog, `ComfyUI tunnel CONNECT failed for ${target.authority}`, error)
    writeSocketError(clientSocket, 502, `Tunnel CONNECT failed: ${error.message}`)
  })

  clientSocket.on('error', () => upstreamSocket.destroy())
}

async function startComfyUIDomainRoutingProxy({
  host = '127.0.0.1',
  port = 0,
  getTunnelHosts = () => [],
  getUpstreamProxyUrl = () => '',
  onLog = null,
} = {}) {
  const listenHost = normalizeListenHost(host)
  const activeSockets = new Set()
  const server = http.createServer((request, response) => {
    const target = parseProxyTargetUrl(request.url, request.headers)
    if (!target) {
      writePlainError(response, 400, 'Invalid proxy request target')
      return
    }

    if (resolveShouldUseTunnel(target.hostname, getTunnelHosts)) {
      forwardHttpRequestViaTunnel(request, response, target, getUpstreamProxyUrl, onLog)
      return
    }

    forwardHttpRequestDirect(request, response, target, onLog)
  })

  server.on('connection', (socket) => {
    activeSockets.add(socket)
    socket.on('close', () => activeSockets.delete(socket))
  })

  server.on('connect', (request, clientSocket, head) => {
    const target = parseConnectAuthority(request.url)
    if (!target) {
      writeSocketError(clientSocket, 400, 'Invalid CONNECT target')
      return
    }

    if (resolveShouldUseTunnel(target.hostname, getTunnelHosts)) {
      connectViaTunnel(clientSocket, head, target, getUpstreamProxyUrl, onLog)
      return
    }

    connectDirect(clientSocket, head, target, onLog)
  })

  server.on('clientError', (error, socket) => {
    reportError(onLog, 'ComfyUI domain routing proxy client error', error)
    writeSocketError(socket, 400, 'Invalid proxy request')
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, listenHost, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  const listenPort =
    address && typeof address === 'object' && typeof address.port === 'number'
      ? address.port
      : 0

  return {
    server,
    proxyUrl: `http://${listenHost}:${listenPort}`,
    close: async () => {
      for (const socket of activeSockets) {
        socket.destroy()
      }

      await new Promise((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

async function stopComfyUIDomainRoutingProxy(runtime = null) {
  if (!runtime?.close) {
    return {
      success: true,
      stopped: false,
      message: 'ComfyUI domain routing proxy is not running',
    }
  }

  await runtime.close()
  return {
    success: true,
    stopped: true,
    message: 'ComfyUI domain routing proxy stopped',
  }
}

module.exports = {
  startComfyUIDomainRoutingProxy,
  stopComfyUIDomainRoutingProxy,
}
