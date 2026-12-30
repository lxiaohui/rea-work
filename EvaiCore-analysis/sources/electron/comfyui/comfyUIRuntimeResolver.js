const { comfyUIPortConflictMessage } = require('./comfyUIControlPrimitives')

const MANAGED_API_URL = 'http://127.0.0.1:8188'
const MANAGED_PORT = 8188

function createComfyUIRuntimeResolver(deps) {
  const {
    isProcessAlive,
    getProcessRef,
    getProcessPid,
    isRecoveredComfyUIProcessRef,
    isAlivePid,
    clearProcessRef,
    readComfyUIProcessLease,
    recoverManagedComfyUIProcess,
    clearComfyUIProcessLease,
    recoverManagedComfyUIProcessFromSession,
    buildComfyUIProcessStatusResponse,
    getComfyUIStartCapability,
    findPidListeningOnPort,
    getWindowsProcessCommandLine,
    getConfiguredManagedScriptHints,
    isComfyUICommandLineMatchAnyHint,
    managedRecoveryGraceMs,
  } = deps

  async function getManagedComfyUIRuntimeInfo() {
    const processRef = getProcessRef()
    const processPid = getProcessPid()

    if (isProcessAlive(processRef) && Number.isInteger(processPid)) {
      if (!isRecoveredComfyUIProcessRef(processRef) || isAlivePid(processPid)) {
        return {
          running: true,
          owner: 'app',
          pid: processPid,
          source: isRecoveredComfyUIProcessRef(processRef) ? 'lease-recovery' : 'process-ref',
        }
      }
      clearProcessRef()
    } else if (isRecoveredComfyUIProcessRef(processRef)) {
      clearProcessRef()
    }

    const lease = readComfyUIProcessLease()
    if (lease) {
      const recovered = await recoverManagedComfyUIProcess(lease)
      if (recovered.found && recovered.owner === 'app') {
        return { running: true, owner: 'app', pid: recovered.pid, source: recovered.source }
      }

      const leaseAgeMs = Date.now() - Number(lease.updatedAt || lease.startedAt || 0)
      if (lease.usingCmdWrapper && leaseAgeMs >= 0 && leaseAgeMs < managedRecoveryGraceMs) {
        return { running: false, starting: true, owner: 'app', pid: null, source: 'wrapper-recovery-grace' }
      }
      clearComfyUIProcessLease()
      clearProcessRef()
    }

    const sessionRecovery = await recoverManagedComfyUIProcessFromSession()
    if (sessionRecovery.found && sessionRecovery.owner === 'app') {
      return { running: true, owner: 'app', pid: sessionRecovery.pid, source: sessionRecovery.source }
    }

    return { running: false, owner: 'unknown', pid: null, source: lease ? 'stale-lease-cleared' : 'no-lease' }
  }

  function status(value) {
    return buildComfyUIProcessStatusResponse({
      running: false,
      owner: 'app',
      controlMode: 'local-managed',
      canStart: false,
      canStop: false,
      canRestart: false,
      apiUrl: MANAGED_API_URL,
      ...value,
    })
  }

  async function resolveComfyUIProcessStatus() {
    let canStart = false
    let capabilityError = null
    try {
      canStart = Boolean(getComfyUIStartCapability())
    } catch (error) {
      capabilityError = error
    }

    const managedRuntime = await getManagedComfyUIRuntimeInfo()
    if (managedRuntime.running && managedRuntime.owner === 'app') {
      return status({
        running: true,
        pid: managedRuntime.pid,
        canStop: true,
        canRestart: canStart,
        source: managedRuntime.source,
      })
    }

    if (managedRuntime.starting && managedRuntime.owner === 'app') {
      return status({
        starting: true,
        canStart,
        source: managedRuntime.source,
      })
    }

    const portOwnerPid = await findPidListeningOnPort(MANAGED_PORT)
    if (portOwnerPid) {
      const commandLine = await getWindowsProcessCommandLine(portOwnerPid)
      const managedHints = getConfiguredManagedScriptHints()
      if (isComfyUICommandLineMatchAnyHint(commandLine, managedHints)) {
        return status({
          running: true,
          pid: portOwnerPid,
          canStop: true,
          canRestart: canStart,
          source: 'active-environment-port-recovery',
        })
      }
      return status({
        running: true,
        owner: 'external',
        pid: portOwnerPid,
        code: 'CONFLICT',
        message: comfyUIPortConflictMessage(MANAGED_PORT, portOwnerPid),
        source: 'port-conflict',
      })
    }

    if (capabilityError) {
      return status({
        code: capabilityError.code || 'ENVIRONMENT_BROKEN',
        message: capabilityError.message || '当前 ComfyUI 环境损坏',
        source: 'active-environment-validation',
      })
    }

    return status({
      canStart,
      code: canStart ? undefined : 'NOT_FOUND',
      message: canStart ? undefined : '当前没有可启动的激活环境',
      source: managedRuntime.source,
    })
  }

  return { getManagedComfyUIRuntimeInfo, resolveComfyUIProcessStatus }
}

module.exports = {
  MANAGED_API_URL,
  MANAGED_PORT,
  createComfyUIRuntimeResolver,
}
