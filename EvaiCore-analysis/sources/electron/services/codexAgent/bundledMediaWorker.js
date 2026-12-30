const { parentPort, workerData } = require('node:worker_threads')
const controller = new AbortController()
parentPort.on('message', message => { if (message.abort) controller.abort() })
const { callTool } = require(workerData.modulePath)
callTool(workerData.tool, workerData.args, { signal: controller.signal }).then(
  result => parentPort.postMessage({ result }),
  error => parentPort.postMessage({ result: { isError: true, content: [{ type: 'text', text: error.message }],
    ...(error.task_id ? { structuredContent: { task_id: error.task_id, remote_task_id: error.remote_task_id, error_code: error.error_code, can_retry_generation: error.can_retry_generation } } : {}) } }),
).finally(() => parentPort.close())
