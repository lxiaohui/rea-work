const fs = require('fs')
const path = require('path')
const { ensureDir, getQueuedFollowUpsPath } = require('./paths')

const STORE_VERSION = 1
const QUEUE_MODES = new Set(['queue', 'steer'])
const MAX_ITEMS_PER_THREAD = 100

function asString(value) {
  return String(value || '').trim()
}

function normalizePayload(value = {}, threadId = '') {
  return {
    threadId: asString(value.threadId) || threadId,
    model: asString(value.model),
    modelProvider: asString(value.modelProvider),
    reasoningEffort: asString(value.reasoningEffort),
    prompt: String(value.prompt || ''),
    textElements: Array.isArray(value.textElements) ? value.textElements : [],
    imagePaths: Array.isArray(value.imagePaths) ? value.imagePaths.map(asString).filter(Boolean) : [],
    mentions: Array.isArray(value.mentions) ? value.mentions : [],
    skills: Array.isArray(value.skills) ? value.skills : [],
  }
}

function normalizeItem(value = {}) {
  const id = asString(value.id)
  const threadId = asString(value.threadId || value.payload?.threadId)
  if (!id || !threadId) return null
  return {
    id,
    threadId,
    payload: normalizePayload(value.payload, threadId),
    createdAt: Number(value.createdAt) || Date.now(),
    pausedReason: asString(value.pausedReason),
  }
}

function normalizeThread(value = {}) {
  const items = []
  const seen = new Set()
  for (const raw of Array.isArray(value.items) ? value.items : []) {
    const item = normalizeItem(raw)
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    items.push(item)
  }
  return {
    pausedReason: asString(value.pausedReason),
    items: items.slice(0, MAX_ITEMS_PER_THREAD),
  }
}

function normalizeState(value = {}) {
  const threads = {}
  for (const [threadId, thread] of Object.entries(value.threads || {})) {
    const id = asString(threadId)
    if (!id) continue
    const normalized = normalizeThread(thread)
    normalized.items = normalized.items.filter((item) => item.threadId === id)
    if (normalized.items.length > 0) threads[id] = normalized
  }
  return {
    version: STORE_VERSION,
    mode: QUEUE_MODES.has(value.mode) ? value.mode : 'queue',
    threads,
  }
}

function readQueuedFollowUps(userDataDir) {
  const filePath = getQueuedFollowUpsPath(userDataDir)
  if (!fs.existsSync(filePath)) return normalizeState()
  try {
    return normalizeState(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } catch {
    return normalizeState()
  }
}

function writeQueuedFollowUps(userDataDir, value) {
  const filePath = getQueuedFollowUpsPath(userDataDir)
  ensureDir(path.dirname(filePath))
  const state = normalizeState(value)
  const tempPath = `${filePath}.tmp`
  fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  fs.renameSync(tempPath, filePath)
  return state
}

function updateState(userDataDir, updater) {
  const current = readQueuedFollowUps(userDataDir)
  return writeQueuedFollowUps(userDataDir, updater(current) || current)
}

function queueSnapshot(state, threadId) {
  const id = asString(threadId)
  const thread = state.threads[id] || normalizeThread()
  return { mode: state.mode, threadId: id, ...thread }
}

function getQueuedFollowUps(userDataDir, threadId) {
  return queueSnapshot(readQueuedFollowUps(userDataDir), threadId)
}

function setFollowUpQueueMode(userDataDir, mode) {
  return updateState(userDataDir, (state) => ({
    ...state,
    mode: QUEUE_MODES.has(mode) ? mode : 'queue',
  }))
}

function enqueueQueuedFollowUp(userDataDir, value) {
  const item = normalizeItem(value)
  if (!item) throw new Error('排队消息格式不正确。')
  const state = updateState(userDataDir, (current) => {
    const thread = normalizeThread(current.threads[item.threadId])
    if (thread.items.some((entry) => entry.id === item.id)) return current
    if (thread.items.length >= MAX_ITEMS_PER_THREAD) {
      throw new Error(`排队消息已达上限（${MAX_ITEMS_PER_THREAD} 条）。`)
    }
    return {
      ...current,
      threads: {
        ...current.threads,
        [item.threadId]: { ...thread, items: [...thread.items, item] },
      },
    }
  })
  return { state, item: state.threads[item.threadId]?.items.find((entry) => entry.id === item.id) || null }
}

function pauseUnpausedQueuedFollowUps(userDataDir, reason = 'app_restarted') {
  return updateState(userDataDir, (current) => ({
    ...current,
    threads: Object.fromEntries(
      Object.entries(current.threads).map(([threadId, thread]) => [
        threadId,
        thread.pausedReason ? thread : { ...thread, pausedReason: asString(reason) || 'app_restarted' },
      ])
    ),
  }))
}

function updateQueuedFollowUp(userDataDir, threadId, queueId, patch = {}) {
  const id = asString(threadId)
  const itemId = asString(queueId)
  let item = null
  const state = updateState(userDataDir, (current) => {
    const thread = normalizeThread(current.threads[id])
    const items = thread.items.map((entry) => {
      if (entry.id !== itemId) return entry
      item = normalizeItem({
        ...entry,
        payload: { ...entry.payload, ...patch, threadId: id },
        pausedReason: patch.pausedReason ?? entry.pausedReason,
      })
      return item
    })
    return { ...current, threads: { ...current.threads, [id]: { ...thread, items } } }
  })
  return { state, item }
}

function removeQueuedFollowUp(userDataDir, threadId, queueId) {
  const id = asString(threadId)
  const itemId = asString(queueId)
  let removed = null
  const state = updateState(userDataDir, (current) => {
    const thread = normalizeThread(current.threads[id])
    removed = thread.items.find((entry) => entry.id === itemId) || null
    const nextThread = { ...thread, items: thread.items.filter((entry) => entry.id !== itemId) }
    const threads = { ...current.threads }
    if (nextThread.items.length > 0) threads[id] = nextThread
    else delete threads[id]
    return { ...current, threads }
  })
  return { state, item: removed }
}

function reorderQueuedFollowUps(userDataDir, threadId, queueIds = []) {
  const id = asString(threadId)
  const order = new Map(queueIds.map((queueId, index) => [asString(queueId), index]))
  return updateState(userDataDir, (current) => {
    const thread = normalizeThread(current.threads[id])
    const original = new Map(thread.items.map((item, index) => [item.id, index]))
    const items = [...thread.items].sort((left, right) => {
      const leftIndex = order.has(left.id) ? order.get(left.id) : queueIds.length + original.get(left.id)
      const rightIndex = order.has(right.id) ? order.get(right.id) : queueIds.length + original.get(right.id)
      return leftIndex - rightIndex
    })
    return { ...current, threads: { ...current.threads, [id]: { ...thread, items } } }
  })
}

function setThreadPausedReason(userDataDir, threadId, pausedReason) {
  const id = asString(threadId)
  return updateState(userDataDir, (current) => {
    const thread = normalizeThread(current.threads[id])
    if (thread.items.length === 0) return current
    return {
      ...current,
      threads: {
        ...current.threads,
        [id]: { ...thread, pausedReason: asString(pausedReason) },
      },
    }
  })
}

function pauseQueuedFollowUps(userDataDir, threadId, reason) {
  return setThreadPausedReason(userDataDir, threadId, reason || 'paused')
}

function resumeQueuedFollowUps(userDataDir, threadId) {
  return setThreadPausedReason(userDataDir, threadId, '')
}

function clearQueuedFollowUps(userDataDir, threadId) {
  const id = asString(threadId)
  return updateState(userDataDir, (current) => {
    const threads = { ...current.threads }
    delete threads[id]
    return { ...current, threads }
  })
}

module.exports = {
  clearQueuedFollowUps,
  enqueueQueuedFollowUp,
  getQueuedFollowUps,
  pauseQueuedFollowUps,
  pauseUnpausedQueuedFollowUps,
  readQueuedFollowUps,
  removeQueuedFollowUp,
  reorderQueuedFollowUps,
  resumeQueuedFollowUps,
  setFollowUpQueueMode,
  updateQueuedFollowUp,
  writeQueuedFollowUps,
}
