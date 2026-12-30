const LOCAL_TIMELINE_NOTICE_METHODS = new Set([
  'error',
  'warning',
  'codex-agent/recovery',
])

const LOSSLESS_RESUME_ITEM_TYPES = new Set([
  'userMessage',
  'hookPrompt',
  'agentMessage',
  'plan',
  'reasoning',
  'enteredReviewMode',
  'exitedReviewMode',
  'contextCompaction',
])

function isLocalTimelineJournalEvent(event) {
  const method = String(event?.method || '').trim()
  const params = event?.params || {}
  if (LOCAL_TIMELINE_NOTICE_METHODS.has(method)) return true
  if (method === 'server-request/resolved') {
    return String(params.request?.method || '').includes('requestUserInput')
  }
  if (method === 'turn/completed') return params.synthetic === true
  if (method === 'item/started' && ['imageModelSelection', 'videoModelSelection'].includes(params.item?.type)) return true
  if (method !== 'item/completed') return false

  const itemType = String(params.item?.type || '').trim()
  return Boolean(itemType && !LOSSLESS_RESUME_ITEM_TYPES.has(itemType))
}

module.exports = {
  isLocalTimelineJournalEvent,
}
