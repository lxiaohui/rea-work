// ComfyUI 托管恢复基础件：
// 这一层只处理 lease/session 恢复、恢复引用标记、重试探测等逻辑，
// 不直接发起 start/stop/restart，也不负责 UI 状态计算。
function createComfyUIManagedRecoveryPrimitives(deps) {
  const {
    readComfyUIProcessLease,
    readComfyUIManagedSession,
    writeComfyUIProcessLease,
    setComfyUIManagedSession,
    setProcessRef,
    extractPortFromApiUrl,
    findPidListeningOnPort,
    getWindowsProcessCommandLine,
    isComfyUICommandLineMatch,
    getManagedComfyUIScriptHint,
    delay,
    recoveryAttempts,
    recoveryIntervalMs,
  } = deps

  function hasManagedComfyUILease() {
    return !!readComfyUIProcessLease()
  }

  function createRecoveredComfyUIProcessRef(pid) {
    return {
      pid,
      killed: false,
      exitCode: null,
      __recovered: true,
    }
  }

  function isRecoveredComfyUIProcessRef(proc) {
    return !!proc && proc.__recovered === true
  }

  function isAlivePid(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false

    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  async function recoverManagedComfyUIProcess(lease = null) {
    const nextLease = lease || readComfyUIProcessLease()
    if (!nextLease) {
      return { found: false, owner: 'unknown', pid: null, source: 'no-lease' }
    }

    const port = Number(nextLease.port) || extractPortFromApiUrl(nextLease.apiUrl)
    const pid = await findPidListeningOnPort(port)
    if (!pid) {
      return { found: false, owner: 'unknown', pid: null, source: 'port-scan' }
    }

    const commandLine = await getWindowsProcessCommandLine(pid)
    const matched = isComfyUICommandLineMatch(commandLine, getManagedComfyUIScriptHint(nextLease))

    if (!matched) {
      return {
        found: true,
        owner: 'external',
        pid,
        commandLine,
        source: 'port-scan',
      }
    }

    setProcessRef(createRecoveredComfyUIProcessRef(pid))
    writeComfyUIProcessLease({
      ...nextLease,
      pid,
      port,
    })
    setComfyUIManagedSession({
      ...nextLease,
      pid,
      port,
    })

    return {
      found: true,
      owner: 'app',
      pid,
      commandLine,
      source: 'lease-recovery',
    }
  }

  async function recoverManagedComfyUIProcessWithRetry() {
    for (let attempt = 0; attempt < recoveryAttempts; attempt += 1) {
      const recovered = await recoverManagedComfyUIProcess()
      if (recovered.found || attempt === recoveryAttempts - 1) {
        return recovered
      }
      await delay(recoveryIntervalMs)
    }

    return { found: false, owner: 'unknown', pid: null, source: 'retry-exhausted' }
  }

  async function recoverManagedComfyUIProcessFromSession(session = null) {
    const nextSession = session || readComfyUIManagedSession()
    if (!nextSession) {
      return { found: false, owner: 'unknown', pid: null, source: 'no-session' }
    }

    const port = Number(nextSession.port) || extractPortFromApiUrl(nextSession.apiUrl)
    const pid = await findPidListeningOnPort(port)
    if (!pid) {
      return { found: false, owner: 'unknown', pid: null, source: 'session-port-scan' }
    }

    const commandLine = await getWindowsProcessCommandLine(pid)
    const matched = isComfyUICommandLineMatch(commandLine, getManagedComfyUIScriptHint(nextSession))

    if (!matched) {
      return {
        found: true,
        owner: 'external',
        pid,
        commandLine,
        source: 'session-port-scan',
      }
    }

    setProcessRef(createRecoveredComfyUIProcessRef(pid))
    writeComfyUIProcessLease({
      ...nextSession,
      pid,
      port,
    })
    setComfyUIManagedSession({
      ...nextSession,
      pid,
      port,
    })

    return {
      found: true,
      owner: 'app',
      pid,
      commandLine,
      source: 'session-recovery',
    }
  }

  async function recoverManagedComfyUIProcessFromSessionWithRetry() {
    for (let attempt = 0; attempt < recoveryAttempts; attempt += 1) {
      const recovered = await recoverManagedComfyUIProcessFromSession()
      if (recovered.found || attempt === recoveryAttempts - 1) {
        return recovered
      }
      await delay(recoveryIntervalMs)
    }

    return { found: false, owner: 'unknown', pid: null, source: 'session-retry-exhausted' }
  }

  return {
    hasManagedComfyUILease,
    createRecoveredComfyUIProcessRef,
    isRecoveredComfyUIProcessRef,
    isAlivePid,
    recoverManagedComfyUIProcess,
    recoverManagedComfyUIProcessWithRetry,
    recoverManagedComfyUIProcessFromSession,
    recoverManagedComfyUIProcessFromSessionWithRetry,
  }
}

module.exports = {
  createComfyUIManagedRecoveryPrimitives,
}
