const { randomUUID } = require('crypto')

const ACTION_METHODS = new Set(['click', 'double_click', 'scroll', 'type_text', 'press_key', 'drag', 'set_value', 'wait'])

function normalizeComputerAction(action = {}) {
  const type = String(action.type || action.action || '').trim()
  const method = type === 'double_click' ? 'click' : type
  if (!ACTION_METHODS.has(type)) throw new Error(`Unsupported Computer Use action: ${type || 'unknown'}`)
  const args = { ...(action.args || {}) }
  if (type === 'double_click') args.clickCount = 2
  return Object.freeze({ method, args })
}

function computerUseToolSpec() {
  return {
    type: 'function',
    name: 'computer_use',
    description: 'Inspect and control the approved desktop application. Capture state before coordinate or element actions.',
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'object' },
        actions: { type: 'array', items: { type: 'object' } },
      },
      required: ['window', 'actions'],
      additionalProperties: false,
    },
  }
}

// All conversations share the physical mouse/keyboard, including separate workspaces.
let desktopQueue = Promise.resolve()
function executeComputerUseTool(orchestrator, request = {}, options = {}) {
  const executions = []
  const result = desktopQueue.then(async () => {
    if (options.signal?.aborted) throw new Error('Computer Use action cancelled.')
    orchestrator.cancelled = false
    if (request.window && orchestrator.selectTarget) await orchestrator.selectTarget(request.window)
    return executeComputerUseToolNow(orchestrator, request, { ...options, trackExecution: promise => executions.push(promise) })
  })
  // Cancellation may reject the call before the native action has settled.
  desktopQueue = result.then(() => Promise.allSettled(executions), () => Promise.allSettled(executions))
  return result
}

async function executeComputerUseToolNow(orchestrator, request = {}, options = {}) {
  const actions = Array.isArray(request.actions) ? request.actions : []
  const maxSteps = Math.max(1, Number(options.maxSteps) || 20)
  if (actions.length > maxSteps) throw new Error(`Computer Use action budget exceeded (${maxSteps}).`)
  const toolCallId = String(request.callId || randomUUID())
  const results = []
  const executeWithCancellation = (method, args, metadata) => {
    const signal = options.signal
    if (!signal) return orchestrator.execute(method, args, metadata)
    if (signal.aborted) return Promise.reject(new Error('Computer Use action cancelled.'))
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => signal.removeEventListener?.('abort', onAbort)
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        try { orchestrator.cancel?.() } catch {}
        reject(new Error('Computer Use action cancelled.'))
      }
      signal.addEventListener?.('abort', onAbort, { once: true })
      const execution = Promise.resolve(orchestrator.execute(method, args, metadata))
      options.trackExecution?.(execution)
      execution.then((value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }, (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      })
    })
  }
  for (const action of actions) {
    if (options.signal?.aborted) throw new Error('Computer Use action cancelled.')
    const normalized = normalizeComputerAction(action)
    const result = await executeWithCancellation(normalized.method, {
      window: request.window,
      ...normalized.args,
    }, { threadId: options.threadId, turnId: options.turnId, toolCallId })
    const output = { action: normalized.method, result }
    if (options.captureState !== false && orchestrator.service?.getWindowState) {
      output.state = await orchestrator.service.getWindowState({ window: request.window, include_screenshot: true })
    }
    results.push(output)
  }
  const contentItems = results.flatMap((entry) => {
    const items = [{ type: 'inputText', text: JSON.stringify({ action: entry.action, result: entry.result }) }]
    const imageUrl = entry.state?.screenshot?.data_url || entry.state?.screenshot?.dataUrl
    if (typeof imageUrl === 'string' && imageUrl.startsWith('data:image/')) {
      items.push({ type: 'inputImage', imageUrl })
    }
    return items
  })
  return { contentItems, success: true, callId: toolCallId, outputs: results }
}

module.exports = { ACTION_METHODS, computerUseToolSpec, executeComputerUseTool, normalizeComputerAction }
