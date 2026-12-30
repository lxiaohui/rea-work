const COALESCIBLE_DELTA_METHODS = new Set([
  'item/agentMessage/delta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/plan/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
])

function asString(value) {
  return value == null ? '' : String(value)
}

function deltaEventKey(event) {
  const method = asString(event?.method)
  const params = event?.params || {}
  const item = params.item || {}
  const threadId = asString(params.threadId || params.thread_id || item.threadId || item.thread_id)
  const turnId = asString(params.turnId || params.turn_id || params.turn?.id || item.turnId || item.turn_id)
  const itemId = asString(params.itemId || params.item_id || item.id)
  const delta = params.delta
  if (!COALESCIBLE_DELTA_METHODS.has(method) || !threadId || !turnId || !itemId || typeof delta !== 'string') {
    return ''
  }
  const index = method === 'item/reasoning/summaryTextDelta'
    ? asString(params.summaryIndex ?? params.summary_index ?? 0)
    : method === 'item/reasoning/textDelta'
      ? asString(params.contentIndex ?? params.content_index ?? 0)
      : ''
  return [
    asString(params.workspaceId || 'evai-x'),
    asString(event.processGeneration || 0),
    method,
    threadId,
    turnId,
    itemId,
    index,
  ].join(':')
}

function mergeDeltaEvents(existing, incoming) {
  return {
    ...incoming,
    params: {
      ...(incoming.params || {}),
      delta: `${existing?.params?.delta || ''}${incoming?.params?.delta || ''}`,
    },
  }
}

class CodexEventCoalescer {
  constructor({
    forward,
    onRaw = () => undefined,
    onForwarded = () => undefined,
    flushDelayMs = 32,
    maxEvents = 128,
    maxChars = 8192,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }) {
    if (typeof forward !== 'function') throw new TypeError('forward must be a function')
    this.forward = forward
    this.onRaw = onRaw
    this.onForwarded = onForwarded
    this.flushDelayMs = Math.max(0, Number(flushDelayMs) || 0)
    this.maxEvents = Math.max(1, Number(maxEvents) || 1)
    this.maxChars = Math.max(1, Number(maxChars) || 1)
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.pending = null
    this.pendingKey = ''
    this.pendingEvents = 0
    this.pendingChars = 0
    this.timer = null
  }

  push(event) {
    this.onRaw(event)
    const key = deltaEventKey(event)
    if (!key) {
      this.flush()
      this.forwardOne(event)
      return
    }

    if (this.pending && this.pendingKey !== key) this.flush()
    if (!this.pending) {
      this.pending = event
      this.pendingKey = key
      this.pendingEvents = 1
      this.pendingChars = asString(event.params?.delta).length
      this.scheduleFlush()
    } else {
      this.pending = mergeDeltaEvents(this.pending, event)
      this.pendingEvents += 1
      this.pendingChars += asString(event.params?.delta).length
    }

    if (this.pendingEvents >= this.maxEvents || this.pendingChars >= this.maxChars) this.flush()
  }

  scheduleFlush() {
    if (this.timer || this.flushDelayMs <= 0) {
      if (this.flushDelayMs <= 0) this.flush()
      return
    }
    this.timer = this.setTimer(() => {
      this.timer = null
      this.flush()
    }, this.flushDelayMs)
    this.timer?.unref?.()
  }

  forwardOne(event, rawEventCount = 1) {
    this.forward(event)
    this.onForwarded(event, { rawEventCount })
  }

  flush() {
    if (this.timer) this.clearTimer(this.timer)
    this.timer = null
    const event = this.pending
    const rawEventCount = this.pendingEvents
    this.pending = null
    this.pendingKey = ''
    this.pendingEvents = 0
    this.pendingChars = 0
    if (!event) return false
    this.forwardOne(event, rawEventCount)
    return true
  }

  dispose() {
    this.flush()
  }
}

module.exports = {
  COALESCIBLE_DELTA_METHODS,
  CodexEventCoalescer,
  deltaEventKey,
  mergeDeltaEvents,
}
