// ComfyUI 托管基础件：
// 这一层只负责“等待健康通过”“后台观察健康状态”“关闭进程树”这类 supervisor
// 的通用动作，不直接决定何时 start/stop/restart。
const { comfyUIPortConflictMessage } = require('./comfyUIControlPrimitives')

function createComfyUISupervisorPrimitives(deps) {
  const {
    buildComfyUIHealthUrls,
    checkComfyUIHealthOnce,
    extractPortFromApiUrl,
    findPidListeningOnPort,
    getProcessRef,
    emitComfyUILog,
    delay,
    healthTimeoutMs,
    healthRetryIntervalMs,
    processExitGraceMs,
    portReleaseTimeoutMs,
    portReleaseRetryIntervalMs,
    isAlivePid,
    spawn,
    platform,
  } = deps

  async function waitForComfyUIHealthCheck({
    apiUrl,
    treatProcessExitAsFatal = true,
  } = {}) {
    const checkUrls = buildComfyUIHealthUrls(apiUrl)
    const deadline = Date.now() + healthTimeoutMs
    const startingPid = getProcessRef()?.pid
    let lastError = '尚未获得健康检查结果'
    let processExitDetectedAt = null

    console.log(`🦄 Waiting for ComfyUI health check via: ${checkUrls.join(', ')}`)
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `Waiting for ComfyUI health check via: ${checkUrls.join(', ')}`,
    })

    while (Date.now() < deadline) {
      for (const checkUrl of checkUrls) {
        const result = await checkComfyUIHealthOnce(checkUrl)
        if (result.ok) {
          return { ok: true, checkedUrl: checkUrl }
        }
        lastError = `${checkUrl}: ${result.error}`
      }

      const currentProcess = getProcessRef()
      const processExited =
        !currentProcess || currentProcess.killed || currentProcess.exitCode !== null
      if (processExited && treatProcessExitAsFatal) {
        if (processExitDetectedAt === null) {
          processExitDetectedAt = Date.now()
        } else if (Date.now() - processExitDetectedAt >= processExitGraceMs) {
          // A process may take the port after the startup preflight. Only
          // classify a conflict when a different listener is actually found.
          try {
            const port = extractPortFromApiUrl(apiUrl)
            const ownerPid = await findPidListeningOnPort(port)
            if (Number.isInteger(ownerPid) && ownerPid > 0 && ownerPid !== startingPid) {
              return { ok: false, code: 'CONFLICT', error: comfyUIPortConflictMessage(port, ownerPid) }
            }
          } catch {
            // Keep the original failure if port inspection is unavailable.
          }
          return {
            ok: false,
            error: `ComfyUI 进程在健康检查通过前退出：${lastError}`,
          }
        }
      } else {
        processExitDetectedAt = null
      }

      await delay(healthRetryIntervalMs)
    }

    return {
      ok: false,
      error: `ComfyUI 健康检查在 ${Math.floor(healthTimeoutMs / 1000)} 秒内未通过：${lastError}`,
    }
  }

  async function observeComfyUIHealthCheckInBackground({
    apiUrl,
    processRef,
    treatProcessExitAsFatal = true,
  }) {
    try {
      const healthCheck = await waitForComfyUIHealthCheck({
        apiUrl,
        treatProcessExitAsFatal,
      })

      if (getProcessRef() !== processRef) {
        return
      }

      if (healthCheck.ok) {
        console.log(`🦄 ComfyUI health check passed via ${healthCheck.checkedUrl}`)
        emitComfyUILog({
          level: 'info',
          stream: 'status',
          message: `ComfyUI health check passed via ${healthCheck.checkedUrl}`,
        })
        return
      }

      console.log(`🦄 ComfyUI health check still pending: ${healthCheck.error}`)
      emitComfyUILog({
        level: 'info',
        stream: 'status',
        message: `ComfyUI health check still pending: ${healthCheck.error}`,
      })
    } catch (error) {
      if (getProcessRef() !== processRef) {
        return
      }

      const message = error instanceof Error ? error.message : String(error)
      console.error(`🦄 ComfyUI health check observer failed: ${message}`)
      emitComfyUILog({
        level: 'error',
        stream: 'status',
        message: `ComfyUI health check observer failed: ${message}`,
      })
    }
  }

  async function killComfyUIProcessTreeByPid(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
      return false
    }

    const isWindows = platform === 'win32'
    if (isWindows) {
      const gracefulKill = spawn('taskkill', ['/pid', String(pid), '/t'], {
        stdio: 'ignore',
        windowsHide: true,
      })

      await new Promise((resolve) => {
        gracefulKill.on('close', resolve)
        setTimeout(resolve, 3000)
      })

      if (isAlivePid(pid)) {
        const forceKill = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        })

        await new Promise((resolve) => {
          forceKill.on('close', resolve)
          setTimeout(resolve, 2000)
        })
      }

      return !isAlivePid(pid)
    }

    try {
      process.kill(pid, 'SIGTERM')
      await delay(2000)
      if (isAlivePid(pid)) {
        process.kill(pid, 'SIGKILL')
      }
    } catch {
      // ignore
    }

    return !isAlivePid(pid)
  }

  async function waitForComfyUIPortRelease({ apiUrl, port } = {}) {
    const targetPort = Number(port) || extractPortFromApiUrl(apiUrl)
    if (!Number.isInteger(targetPort) || targetPort <= 0) {
      return { ok: true, port: null, pid: null }
    }

    const deadline = Date.now() + portReleaseTimeoutMs
    let lastPid = null

    console.log(`🦄 Waiting for ComfyUI port release on ${targetPort}...`)
    emitComfyUILog({
      level: 'info',
      stream: 'status',
      message: `Waiting for ComfyUI port release on ${targetPort}...`,
    })

    while (Date.now() < deadline) {
      const pid = await findPidListeningOnPort(targetPort)
      if (!pid) {
        return { ok: true, port: targetPort, pid: null }
      }

      lastPid = pid
      await delay(portReleaseRetryIntervalMs)
    }

    return {
      ok: false,
      port: targetPort,
      pid: lastPid,
      error: `${targetPort} 端口仍被进程 ${lastPid || 'unknown'} 占用`,
    }
  }

  return {
    waitForComfyUIHealthCheck,
    observeComfyUIHealthCheckInBackground,
    killComfyUIProcessTreeByPid,
    waitForComfyUIPortRelease,
  }
}

module.exports = {
  createComfyUISupervisorPrimitives,
}
