function resolveStatus(processStatus, connectivity) {
  if (processStatus?.code === 'ENVIRONMENT_BROKEN') return 'broken'
  if (processStatus?.code === 'CONFLICT') return 'failed'
  if (processStatus?.owner === 'app' && processStatus?.running) {
    return connectivity === 'reachable' ? 'running' : 'starting'
  }
  if (processStatus?.owner === 'app' && processStatus?.starting) return 'starting'
  return processStatus?.code && processStatus.code !== 'NOT_FOUND' ? 'failed' : 'not-running'
}

function resolveReasonCode(processStatus, status, connectivity, compatibility) {
  if (processStatus?.code) return String(processStatus.code)
  if (status === 'starting') return 'STARTING'
  if (status === 'running' && compatibility === 'incompatible') return 'WORKFLOW_INCOMPATIBLE'
  if (status === 'running') return 'READY'
  if (connectivity === 'unreachable') return 'HEALTH_UNAVAILABLE'
  if (status === 'not-running') return 'NOT_RUNNING'
  return undefined
}

function buildComfyUIRuntimeSnapshot({
  generatedAt = Date.now(),
  apiUrl = 'http://127.0.0.1:8188',
  processStatus = { running: false },
  connectivity = 'unknown',
  connectivityMessage = '',
  healthEvidence = null,
  objectInfoEvidence = null,
  portEvidence = null,
  compatibilityEvidence = null,
} = {}) {
  const status = resolveStatus(processStatus, connectivity)
  const compatibility = compatibilityEvidence || (objectInfoEvidence?.ok
    ? { status: 'compatible', endpoint: objectInfoEvidence.endpoint, reachable: true, httpStatus: objectInfoEvidence.httpStatus }
    : objectInfoEvidence?.reachable
      ? { status: 'incompatible', endpoint: objectInfoEvidence.endpoint, reachable: true, httpStatus: objectInfoEvidence.httpStatus, message: objectInfoEvidence.message }
      : { status: 'unknown', endpoint: objectInfoEvidence?.endpoint, reachable: false, message: objectInfoEvidence?.message })
  const reasonCode = resolveReasonCode(processStatus, status, connectivity, compatibility.status)
  return {
    generatedAt,
    apiUrl,
    owner: processStatus.owner || 'unknown',
    mode: 'local-managed',
    running: status === 'running',
    starting: status === 'starting',
    status,
    reasonCode,
    workflowReady: compatibility.status === 'compatible',
    connectivity,
    connectivityMessage: String(connectivityMessage || '').trim() || undefined,
    capabilities: {
      canStart: Boolean(processStatus.canStart),
      canStop: Boolean(processStatus.canStop),
      canRestart: Boolean(processStatus.canRestart),
    },
    processStatus,
    evidence: {
      process: {
        running: Boolean(processStatus.running),
        starting: Boolean(processStatus.starting),
        pid: Number.isInteger(processStatus.pid) ? processStatus.pid : undefined,
        owner: processStatus.owner || 'unknown',
        source: processStatus.source || undefined,
      },
      port: {
        apiUrl,
        listening: portEvidence ? Boolean(portEvidence.reachable) : connectivity !== 'unknown',
        reachable: portEvidence ? Boolean(portEvidence.reachable) : connectivity === 'reachable',
      },
      health: healthEvidence || {
        status: connectivity,
        message: String(connectivityMessage || '').trim() || undefined,
      },
      objectInfo: objectInfoEvidence || { status: 'unknown' },
      environment: {
        status: processStatus.code === 'ENVIRONMENT_BROKEN' ? 'broken' : processStatus.canStart ? 'ready' : 'unavailable',
        code: processStatus.code || undefined,
        message: processStatus.message || undefined,
      },
      compatibility,
    },
    code: String(processStatus.code || '').trim() || undefined,
    message: String(processStatus.message || '').trim() || undefined,
    source: String(processStatus.source || '').trim() || undefined,
  }
}

module.exports = { buildComfyUIRuntimeSnapshot }
