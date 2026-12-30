const path = require('node:path')
const { Worker } = require('node:worker_threads')

// The native app-server does not reliably forward cancelled MCP RPCs. Execute
// only the bundled media implementation in an owned worker so Stop can abort
// its HTTP wait, while retaining the same environment and durable task journal.
function runBundledMediaTool(server, tool, args, { homeDir, signal, timeoutMs = 210000 } = {}) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Media operation cancelled'), { name: 'AbortError' }))
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'bundledMediaWorker.js'), {
      env: { ...process.env, CODEX_HOME: homeDir, ...server.env, EVAI_MEDIA_WORKING_DIRECTORY: server.cwd || process.cwd() },
      workerData: { modulePath: server.args[0], tool, args },
    })
    let settled = false
    const settle = (error, result) => {
      if (settled) return
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort)
      if (error) reject(error); else resolve(result)
      // Let cooperative cancellation close HTTP and clean temporary resources,
      // then guarantee the worker cannot retain an abandoned operation.
      worker.postMessage({ abort: true })
      const cleanup = setTimeout(() => { void worker.terminate() }, 500)
      cleanup.unref()
      worker.once('exit', () => clearTimeout(cleanup))
    }
    const abort = () => settle(Object.assign(new Error('Media operation cancelled'), { name: 'AbortError' }))
    const timer = setTimeout(() => settle(new Error('Media tool invocation timed out; recover the original task_id.')), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    worker.on('message', message => settle(message.error ? Object.assign(new Error(message.error.message), message.error) : null, message.result))
    worker.on('error', error => settle(error))
    worker.on('exit', code => { if (!settled) settle(new Error(`Media worker exited before a result (${code}).`)) })
  })
}

module.exports = { runBundledMediaTool }
