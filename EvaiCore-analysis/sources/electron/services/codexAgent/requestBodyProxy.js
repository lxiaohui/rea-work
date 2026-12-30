const path = require('path')
const { Worker } = require('worker_threads')
const { compactTransportRecord, transportError, safeOrigin } = require('./transportDiagnostics')

function supportsRequestBodyProxy(provider) {
  try {
    const url = new URL(provider?.baseUrl)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
  } catch {
    return false
  }
}

function startRequestBodyProxy({ baseUrl, apiKey, networkPolicy, standbyBaseUrl, officialRouteStateDir, maxRequestBytes, maxIncomingBytes, maxImageBytes, contextFilesDir, proxyEnv, onDiagnostic = () => undefined, onFailure = () => undefined, onImageHistoryReduced = () => undefined }) {
  const report = record => {
    try { onDiagnostic(compactTransportRecord(record)) } catch { /* Logging cannot affect model requests. */ }
  }
  const reportFailure = (event, error) => report({ ts: new Date().toISOString(), event, phase: 'startup', targetOrigin: safeOrigin(baseUrl), networkPolicy: networkPolicy === 'direct' ? 'direct' : 'environment', ...transportError(error, [apiKey]) })
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'requestBodyProxyWorker.js'), {
      workerData: { baseUrl, apiKey, networkPolicy, standbyBaseUrl, officialRouteStateDir, maxRequestBytes, maxIncomingBytes, maxImageBytes, contextFilesDir },
      ...(proxyEnv ? { env: { ...process.env, ...proxyEnv } } : {}),
    })
    let ready = false
    let closing = null
    let failed = false
    const failAfterStartup = (error) => {
      if (!ready || closing || failed) return
      failed = true
      onFailure(error)
    }
    const close = () => {
      if (!closing) closing = worker.terminate().then(() => undefined)
      return closing
    }
    const timer = setTimeout(() => { const error = new Error('Model request transport startup timed out.'); reportFailure('startup-failed', error); void close(); reject(error) }, 10000)
    worker.on('error', (error) => {
      clearTimeout(timer)
      if (!closing) reportFailure(ready ? 'worker-failed' : 'startup-failed', error)
      if (!ready) reject(error)
      else failAfterStartup(new Error('Model request transport worker failed.'))
      void close()
    })
    worker.on('exit', (code) => {
      clearTimeout(timer)
      if (!closing && !failed) reportFailure(ready ? 'worker-failed' : 'startup-failed', new Error(`Model request transport exited (${code}).`))
      if (!ready) reject(new Error(`Model request transport exited before startup (${code}).`))
      else failAfterStartup(new Error(`Model request transport exited unexpectedly (${code}).`))
    })
    worker.on('message', (message) => {
      if (ready && !closing && message.type === 'transport-diagnostic') report(message.record)
      if (ready && !closing && !failed && message.type === 'image-history-reduced') {
        onImageHistoryReduced(message.notice)
      }
    })
    worker.once('message', (message) => {
      clearTimeout(timer)
      if (message.error) { report(message.diagnostic || { event: 'startup-failed', phase: 'startup' }); void close(); reject(new Error(message.error)); return }
      ready = true
      worker.unref()
      resolve({ baseUrl: message.baseUrl, close })
    })
  })
}

module.exports = { supportsRequestBodyProxy, startRequestBodyProxy }
