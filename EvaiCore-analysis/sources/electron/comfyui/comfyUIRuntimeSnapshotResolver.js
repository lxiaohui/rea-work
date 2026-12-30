function createComfyUIRuntimeSnapshotResolver(deps) {
  const {
    resolveComfyUIProcessStatus,
    buildComfyUIHealthUrls,
    checkComfyUIHealthOnce,
    buildComfyUIRuntimeSnapshot,
  } = deps

  async function getComfyUIRuntimeSnapshot() {
    const processStatus = await resolveComfyUIProcessStatus()
    let connectivity = 'unknown'
    let connectivityMessage = ''
    let healthEvidence = { status: 'unknown' }
    let objectInfoEvidence = { status: 'unknown' }
    let portEvidence = { reachable: false }

    if (processStatus.running || processStatus.starting) {
      const [healthUrl] = buildComfyUIHealthUrls(processStatus.apiUrl, { healthPath: '/system_stats' })
      // KSampler is a core node with a small, static schema. Enumerating the
      // entire catalog here invokes every custom node's INPUT_TYPES on every
      // poll and before queue/history/output requests. Workflow validation
      // still reads the actual nodes through ComfyUIWorkflowService.
      const [objectInfoUrl] = buildComfyUIHealthUrls(processStatus.apiUrl, { healthPath: '/object_info/KSampler' })
      const [health, objectInfo] = await Promise.all([
        checkComfyUIHealthOnce(healthUrl),
        checkComfyUIHealthOnce(objectInfoUrl),
      ])
      connectivity = health.ok ? 'reachable' : 'unreachable'
      connectivityMessage = health.error || ''
      portEvidence = { reachable: Boolean(health.reachable || objectInfo.reachable) }
      healthEvidence = {
        status: connectivity,
        endpoint: healthUrl,
        reachable: Boolean(health.reachable),
        httpStatus: health.status,
        message: connectivityMessage || undefined,
      }
      objectInfoEvidence = {
        ok: objectInfo.ok,
        status: objectInfo.ok ? 'reachable' : 'unreachable',
        endpoint: objectInfoUrl,
        reachable: Boolean(objectInfo.reachable),
        httpStatus: objectInfo.status,
        message: objectInfo.error || undefined,
      }
    }

    const snapshot = buildComfyUIRuntimeSnapshot({
      generatedAt: Date.now(),
      apiUrl: processStatus.apiUrl,
      processStatus,
      connectivity,
      connectivityMessage,
      healthEvidence,
      objectInfoEvidence,
      portEvidence,
    })
    const diagnostics = deps.getProcessDiagnostics?.()
    if (diagnostics) snapshot.diagnostics = diagnostics
    if (diagnostics?.unexpectedExit && !processStatus.running && !processStatus.starting && !processStatus.code) {
      snapshot.status = 'failed'
      snapshot.reasonCode = snapshot.code = 'PROCESS_EXITED'
      snapshot.message = diagnostics.error || `ComfyUI 进程意外退出（退出码：${diagnostics.exitCode ?? '未知'}${diagnostics.signal ? `，信号：${diagnostics.signal}` : ''}），请查看错误详情后重试。`
    }
    return snapshot
  }

  return { getComfyUIRuntimeSnapshot }
}

module.exports = { createComfyUIRuntimeSnapshotResolver }
