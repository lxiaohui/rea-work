const TERMINAL_TURN_STATUSES = new Set(['completed', 'failed', 'interrupted', 'cancelled'])
const SERVER_REQUEST_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'applyPatchApproval',
  'execCommandApproval',
])

function stringValue(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

function requestIdentity(request) {
  return `request:${stringValue(request?.id)}`
}

function turnIdentity(params = {}) {
  const turn = params.turn || {}
  return `${stringValue(params.threadId || turn.threadId)}:${stringValue(params.turnId || turn.id)}`
}

function itemIdentity(params = {}) {
  const item = params.item || {}
  return `${turnIdentity(params)}:${stringValue(params.itemId || item.id)}`
}

function isTerminalTurnStatus(status) {
  return TERMINAL_TURN_STATUSES.has(stringValue(status).toLowerCase())
}

function subAgentIdentity(params = {}) {
  const item = params.item || {}
  return stringValue(
    item.agentId || item.agent_id || item.agentThreadId || item.agent_thread_id ||
    params.agentId || params.agent_id || params.agentThreadId || params.agent_thread_id ||
    item.receiverThreadId || params.receiverThreadId ||
    (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds[0] : '') ||
    (Array.isArray(params.receiverThreadIds) ? params.receiverThreadIds[0] : '')
  )
}

function subAgentStatus(method, params = {}) {
  const item = params.item || {}
  const type = stringValue(item.type || params.type).toLowerCase()
  const activityKind = stringValue(item.kind || params.kind).toLowerCase()
  if (type === 'subagentactivity') {
    if (activityKind === 'failed' || activityKind === 'error') return 'failed'
    if (activityKind === 'interrupted' || activityKind === 'cancelled' || activityKind === 'canceled') return 'interrupted'
    if (activityKind === 'completed' || activityKind === 'complete') return 'completed'
    if (activityKind === 'started' || activityKind === 'pending') return 'started'
    if (activityKind === 'interacted' || activityKind === 'updated' || activityKind === 'running') return 'running'
  }
  const status = stringValue(item.status || params.status).toLowerCase()
  if (status === 'failed' || status === 'error') return 'failed'
  if (status === 'interrupted' || status === 'cancelled' || status === 'canceled') return 'interrupted'
  if (status === 'completed' || status === 'complete' || method === 'item/completed') return 'completed'
  return status === 'running' || status === 'inprogress' || status === 'in_progress' ? 'running' : 'started'
}

function isSubAgentItem(params = {}, method = '') {
  const type = stringValue(params.item?.type || params.type).toLowerCase()
  return type === 'collabagenttoolcall' || type === 'subagentactivity' ||
    stringValue(method).includes('collabAgent') || stringValue(method).includes('subAgent')
}

function normalizeServerRequest(message = {}) {
  const method = stringValue(message.method)
  return Object.freeze({
    id: message.id,
    method,
    params: message.params || {},
    identity: requestIdentity(message),
    kind: SERVER_REQUEST_METHODS.has(method) ? 'approval' : method === 'item/tool/call' ? 'dynamicTool' : 'unknown',
  })
}

function normalizeNotification(message = {}) {
  const method = stringValue(message.method)
  const params = message.params || {}
  let kind = 'other'
  const agentId = isSubAgentItem(params, method) ? subAgentIdentity(params) : ''
  const agentStatus = agentId ? subAgentStatus(method, params) : ''
  if (agentId) kind = 'subAgent'
  else if (method === 'turn/started') kind = 'turnStarted'
  else if (method === 'turn/completed') kind = 'turnCompleted'
  else if (method === 'thread/status/changed') kind = 'threadStatus'
  else if (method === 'thread/tokenUsage/updated') kind = 'tokenUsage'
  else if (method === 'thread/queue/changed') kind = 'queueChanged'
  else if (method === 'thread/compacted' || method === 'context/compacted') kind = 'contextCompacted'
  else if (method === 'turn/diff/updated') kind = 'turnDiff'
  else if (method === 'turn/plan/updated') kind = 'turnPlan'
  else if (method === 'item/started') kind = 'itemStarted'
  else if (method === 'item/updated') kind = 'itemUpdated'
  else if (method === 'item/completed') kind = 'itemCompleted'
  else if (method === 'item/agentMessage/delta' || method === 'item/plan/delta' || method.endsWith('/outputDelta') || method.endsWith('/textDelta')) kind = 'itemDelta'
  else if (method === 'serverRequest/resolved') kind = 'serverRequestResolved'
  else if (method.startsWith('item/')) kind = 'item'
  return Object.freeze({
    ...message,
    method,
    params,
    kind,
    identity: agentId ? `subAgent:${agentId}` : method.startsWith('item/') ? itemIdentity(params) : method.startsWith('turn/') ? `turn:${turnIdentity(params)}` : method,
    ...(agentId ? { agentId, agentStatus } : {}),
    terminal: method === 'turn/completed' || (method === 'turn/started' && isTerminalTurnStatus(params.turn?.status)) ||
      ['completed', 'interrupted', 'failed'].includes(agentStatus),
  })
}

module.exports = {
  SERVER_REQUEST_METHODS,
  TERMINAL_TURN_STATUSES,
  isTerminalTurnStatus,
  itemIdentity,
  subAgentIdentity,
  normalizeNotification,
  normalizeServerRequest,
  requestIdentity,
  turnIdentity,
}
