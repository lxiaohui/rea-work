// ComfyUI supervisor 主模块：
// 当前激活环境的唯一进程控制器。
const {
  comfyUIPortConflictMessage,
  extractPortFromApiUrl: portFromApiUrl,
} = require('./comfyUIControlPrimitives')
const { StringDecoder } = require('node:string_decoder')

function createComfyUISupervisor(deps) {
  const {
    platform,
    resolvePath,
    dirname,
    fsExistsSync,
    fsStatSync,
    parseBatFile,
    mergeBatEnvironment,
    emitComfyUILog,
    writeComfyUIProcessLease,
    setComfyUIManagedSession,
    getManagedComfyUIScriptHint,
    buildComfyUIProcessStatusResponse,
    normalizeComfyUIApiUrl,
    extractPortFromApiUrl,
    getManagedComfyUIRuntimeInfo,
    hasManagedComfyUILease,
    recoverManagedComfyUIProcessWithRetry,
    readComfyUIManagedSession,
    recoverManagedComfyUIProcessFromSessionWithRetry,
    resolveComfyUIProcessStatus,
    getProcessRef,
    clearProcessRefIfSame,
    setProcessRef,
    clearComfyUIProcessLease,
    clearComfyUIManagedSession,
    killComfyUIProcessTreeByPid,
    waitForComfyUIPortRelease,
    stopComfyUITunnelProxy,
  } = deps

  // Keep diagnostics on the supervised session, not on the process reference:
  // that reference is cleared as soon as Python exits.
  let processDiagnostics = null
  let sessionSequence = 0
  const expectedStops = new WeakSet()

  function clearProcessDiagnostics() {
    processDiagnostics = null
  }

  function getProcessDiagnostics() {
    if (!processDiagnostics) return null
    const { output, pending, ...metadata } = processDiagnostics
    const text = (output + (pending || '')).slice(-65_536)
    return { ...metadata, logs: text ? text.split(/\r?\n/).filter(Boolean).slice(-240) : [] }
  }

  function normalizeStartOptions(options = {}) {
    return {
      entrypoint: String(options.entrypoint || '').trim(),
    }
  }

  async function resolveStartPreflight(options = {}) {
    const normalizedOptions = normalizeStartOptions(options)
    const preflightStatus = await resolveComfyUIProcessStatus()

    if (preflightStatus.owner === 'app' && preflightStatus.running) {
      // Reuse the managed process. `ok: false` skips spawning; the operation
      // succeeds and the runtime snapshot still determines health/readiness.
      return {
        ok: false,
        result: {
          success: true,
          message: 'ComfyUI 已在运行，无需重复启动',
          code: 'already-running',
          processStatus: preflightStatus,
        },
      }
    }

    if (preflightStatus.owner === 'external' && preflightStatus.running) {
      return {
        ok: false,
        result: {
          success: false,
          message: comfyUIPortConflictMessage(portFromApiUrl(preflightStatus.apiUrl), preflightStatus.pid),
          code: preflightStatus.code || 'port-occupied-by-external-process',
          processStatus: preflightStatus,
        },
      }
    }

    return {
      ok: true,
      preflightStatus,
      ...normalizedOptions,
    }
  }

  async function resolveStartupScript(entrypoint = '') {
    if (platform !== 'win32') {
      return { ok: false, result: { success: false, code: 'ENVIRONMENT_BROKEN', message: '当前 ComfyUI 环境仅支持 Windows 启动' } }
    }
    if (!entrypoint || !entrypoint.toLowerCase().endsWith('.bat')) {
      return { ok: false, result: { success: false, code: 'ENVIRONMENT_BROKEN', message: '当前 ComfyUI 环境缺少有效的 bat 启动入口' } }
    }
    const script = resolvePath(entrypoint)
    if (!fsExistsSync(script) || !fsStatSync(script).isFile()) {
      return { ok: false, result: { success: false, code: 'ENVIRONMENT_BROKEN', message: `当前 ComfyUI 环境启动入口不存在：${script}` } }
    }
    return {
      ok: true,
      script,
      mode: 'MANAGED',
      comfyUIMainDirForNetwork: dirname(script),
    }
  }

  function buildSpawnPlan({ script, comfyProcessEnv, modelRoot }) {
    let command
    let args
    let spawnOptions
    let parsedCommand = null

    if (!script) {
      throw new Error('No startup script found')
    }

    console.log(`🦄 Using startup script: ${script}`)

    const isWindows = platform === 'win32'
    if (isWindows && script.toLowerCase().endsWith('.bat')) {
      // 优先解析 bat 内真正的 Python 命令，避免 cmd 包一层后弱化托管能力。
      parsedCommand = parseBatFile(script)

      if (parsedCommand) {
        console.log(
          `🦄 Parsed command from bat file: ${parsedCommand.pythonPath} ${parsedCommand.args.join(' ')}`
        )

        command = parsedCommand.pythonPath
        args = [...parsedCommand.args]
        if (modelRoot) {
          // The configured root must also reach nodes that read models_dir
          // directly. YAML search paths alone cannot change that directory.
          args = args.filter((argument, index, original) => {
            if (argument === '--models-directory' || argument.startsWith('--models-directory=')) return false
            return original[index - 1] !== '--models-directory' || argument.startsWith('--')
          })
          args.push('--models-directory', modelRoot)
        }
        spawnOptions = {
          cwd: parsedCommand.workingDir,
          detached: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          env: mergeBatEnvironment(comfyProcessEnv, parsedCommand.environment || {}),
        }
      } else {
        if (modelRoot) {
          // Arbitrary BAT files may not forward arguments to Python. Never
          // launch with a silently ignored root and report missing models.
          const error = new Error('无法解析 ComfyUI 启动脚本中的 Python 命令，无法应用共享模型目录。请检查环境的启动脚本。')
          error.code = 'ENVIRONMENT_BROKEN'
          throw error
        }
        console.log(`🦄 Failed to parse bat file, falling back to cmd /C execution`)
        command = 'cmd.exe'
        args = ['/C', script]
        spawnOptions = {
          cwd: dirname(script),
          detached: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          windowsVerbatimArguments: false,
          env: comfyProcessEnv,
        }
      }
    } else {
      command = script
      args = []
      spawnOptions = {
        cwd: dirname(script),
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        env: comfyProcessEnv,
      }
    }

    const usingCmdWrapper =
      platform === 'win32' &&
      String(command || '').toLowerCase() === 'cmd.exe' &&
      String(args?.[0] || '').toLowerCase() === '/c'

    return {
      command,
      args,
      spawnOptions,
      parsedCommand,
      usingCmdWrapper,
    }
  }

  function registerManagedProcessRuntime({
    spawnedProcess,
    effectiveApiUrl,
    script,
    parsedCommand,
    usingCmdWrapper,
  }) {
    writeComfyUIProcessLease({
      pid: spawnedProcess.pid,
      apiUrl: effectiveApiUrl,
      port: extractPortFromApiUrl(effectiveApiUrl),
      scriptPath: script,
      scriptHint: getManagedComfyUIScriptHint(parsedCommand || {}),
      usingCmdWrapper,
    })
    setComfyUIManagedSession({
      pid: spawnedProcess.pid,
      apiUrl: effectiveApiUrl,
      port: extractPortFromApiUrl(effectiveApiUrl),
      scriptPath: script,
      scriptHint: getManagedComfyUIScriptHint(parsedCommand || {}),
      usingCmdWrapper,
    })
  }

  function attachManagedProcessObservers({
    spawnedProcess,
    usingCmdWrapper,
    effectiveApiUrl,
    script,
  }) {
    const diagnostics = {
      sessionId: `${Date.now()}-${++sessionSequence}`,
      scriptPath: script || '',
      unexpectedExit: false,
      output: '',
    }
    processDiagnostics = diagnostics
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
    const streamTails = { stdout: '', stderr: '' }
    function captureOutput(stream, output) {
      if (processDiagnostics !== diagnostics) return
      // Preserve a split error signature across data chunks. Retain the tail
      // before splitting so a giant unterminated line cannot grow memory.
      const combined = (streamTails[stream] + output).slice(-65_536)
      const lines = combined.split(/\r?\n/)
      streamTails[stream] = lines.pop() || ''
      if (lines.length) diagnostics.output = (diagnostics.output + lines.join('\n') + '\n').slice(-65_536)
      diagnostics.pending = Object.values(streamTails).filter(Boolean).join('\n').slice(-65_536)
    }
    function flushOutput() {
      diagnostics.output = (diagnostics.output + (diagnostics.pending || '')).slice(-65_536)
      diagnostics.pending = ''
      streamTails.stdout = ''
      streamTails.stderr = ''
    }
    spawnedProcess.stdout.on('data', (data) => {
      const output = decoders.stdout.write(data)
      captureOutput('stdout', output)
      console.log(`[ComfyUI] ${output.trim()}`)
      output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .forEach((line) => {
          emitComfyUILog({
            level: 'info',
            stream: 'stdout',
            message: line,
          })
        })
    })

    spawnedProcess.stderr.on('data', (data) => {
      const output = decoders.stderr.write(data)
      captureOutput('stderr', output)
      console.log(`[ComfyUI Error] ${output.trim()}`)
      output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .forEach((line) => {
          emitComfyUILog({
            level: 'error',
            stream: 'stderr',
            message: line,
          })
        })
    })

    spawnedProcess.on('exit', (code, signal) => {
      if (processDiagnostics !== diagnostics) return
      flushOutput()
      diagnostics.exitCode = code
      diagnostics.signal = signal
      // A wrapper exit can mean either a detached Python handoff or a real
      // failure. The snapshot resolver checks recovered/live processes before
      // treating this evidence as a crash.
      diagnostics.unexpectedExit = !expectedStops.has(spawnedProcess)
      diagnostics.output = `${diagnostics.output}\nComfyUI process exited with code ${code}, signal ${signal}`.slice(-65_536)
      console.log(`🦄 ComfyUI process exited with code ${code}, signal ${signal}`)
      emitComfyUILog({
        level: code === 0 ? 'info' : 'error',
        stream: 'status',
        message: `ComfyUI process exited with code ${code}, signal ${signal}`,
      })
      clearProcessRefIfSame(spawnedProcess)
      if (!usingCmdWrapper) {
        clearComfyUIProcessLease()
        clearComfyUIManagedSession()
      } else {
        void recoverManagedComfyUIProcessWithRetry()
      }
    })

    spawnedProcess.on('error', (error) => {
      if (processDiagnostics !== diagnostics) return
      flushOutput()
      diagnostics.error = String(error.message || error)
      diagnostics.unexpectedExit = !expectedStops.has(spawnedProcess)
      diagnostics.output = `${diagnostics.output}\nComfyUI process error: ${diagnostics.error}`.slice(-65_536)
      console.error(`🦄 ComfyUI process error: ${error.message}`)
      console.error(`🦄 Error details:`, error)
      emitComfyUILog({
        level: 'error',
        stream: 'status',
        message: `ComfyUI process error: ${error.message}`,
      })
      clearProcessRefIfSame(spawnedProcess)
      if (!usingCmdWrapper) {
        clearComfyUIProcessLease()
        clearComfyUIManagedSession()
      }
    })

  }

  function buildManagedStartSuccessResult({
    mode,
    spawnedProcess,
    effectiveApiUrl,
    usingCmdWrapper,
  }) {
    const launchMessage = `ComfyUI 已通过当前激活环境启动（${mode}）`

    return {
      success: true,
      message: launchMessage,
      pendingHealthCheck: false,
      mode,
      processStatus: buildComfyUIProcessStatusResponse({
        running: true,
        pid: spawnedProcess.pid,
        owner: 'app',
        controlMode: 'local-managed',
        canStart: false,
        canStop: true,
        canRestart: true,
        apiUrl: normalizeComfyUIApiUrl(effectiveApiUrl),
        source: usingCmdWrapper ? 'cmd-wrapper' : 'process-ref',
      }),
    }
  }

  async function resolveManagedRuntimeForStop() {
    let managedRuntime = await getManagedComfyUIRuntimeInfo()

    if (
      (managedRuntime.owner !== 'app' || !managedRuntime.running || !managedRuntime.pid) &&
      hasManagedComfyUILease()
    ) {
      const recovered = await recoverManagedComfyUIProcessWithRetry()
      if (recovered.owner === 'app' && recovered.pid) {
        managedRuntime = {
          running: true,
          owner: 'app',
          pid: recovered.pid,
          source: recovered.source,
        }
      }
    }

    if (
      (managedRuntime.owner !== 'app' || !managedRuntime.running || !managedRuntime.pid) &&
      readComfyUIManagedSession()
    ) {
      const recoveredFromSession = await recoverManagedComfyUIProcessFromSessionWithRetry()
      if (recoveredFromSession.owner === 'app' && recoveredFromSession.pid) {
        managedRuntime = {
          running: true,
          owner: 'app',
          pid: recoveredFromSession.pid,
          source: recoveredFromSession.source,
        }
      }
    }

    if (managedRuntime.owner !== 'app' || !managedRuntime.running || !managedRuntime.pid) {
      // Status can recover the active environment from its executable path
      // even after both the launch lease and the in-memory session are gone.
      // Use that same ownership check for Stop instead of reporting a no-op.
      managedRuntime = await resolveComfyUIProcessStatus()
    }

    return managedRuntime
  }

  async function stopComfyUIProcess({ preserveDiagnostics = false } = {}) {
    try {
      const managedRuntime = await resolveManagedRuntimeForStop()

      if (managedRuntime.owner === 'external' && managedRuntime.running) {
        return {
          success: false,
          code: 'CONFLICT',
          message: comfyUIPortConflictMessage(portFromApiUrl(managedRuntime.apiUrl), managedRuntime.pid),
        }
      }

      if (managedRuntime.owner !== 'app' || !managedRuntime.running || !managedRuntime.pid) {
        const tunnelStopResult = await stopComfyUITunnelProxy()
        if (tunnelStopResult.success && !preserveDiagnostics) clearProcessDiagnostics()
        if (tunnelStopResult.success && tunnelStopResult.stopped) {
          return {
            success: true,
            message: 'ComfyUI process is not running, tunnel proxy stopped successfully',
          }
        }
        if (!tunnelStopResult.success) return tunnelStopResult
        return { success: true, message: 'ComfyUI process is not running' }
      }

      const targetProcess = getProcessRef()
      const targetPid = managedRuntime.pid
      console.log(`🦄 Stopping ComfyUI process (PID: ${targetPid})...`)
      if (targetProcess) expectedStops.add(targetProcess)
      try {
        const stopped = await killComfyUIProcessTreeByPid(targetPid)
        if (!stopped) throw new Error(`ComfyUI process tree ${targetPid} is still running`)
      } catch (error) {
        if (targetProcess) expectedStops.delete(targetProcess)
        throw error
      }
      if (!preserveDiagnostics) clearProcessDiagnostics()

      clearProcessRefIfSame(targetProcess)
      setProcessRef(null)
      clearComfyUIProcessLease()
      clearComfyUIManagedSession()

      const tunnelStopResult = await stopComfyUITunnelProxy()
      if (!tunnelStopResult.success) {
        return {
          success: false,
          message: `ComfyUI process stopped, but tunnel cleanup failed: ${tunnelStopResult.message}`,
        }
      }

      console.log('🦄 ComfyUI process stopped successfully')
      return {
        success: true,
        message: 'ComfyUI process and tunnel proxy stopped successfully',
      }
    } catch (error) {
      console.error('🦄 Failed to stop ComfyUI process:', error)

      return {
        success: false,
        message: `Failed to stop ComfyUI: ${error.message}`,
      }
    }
  }

  async function waitForManagedPortRelease() {
    const portReleaseResult = await waitForComfyUIPortRelease({ apiUrl: normalizeComfyUIApiUrl('') })
    if (!portReleaseResult.ok) {
      return {
        success: false,
        port: portReleaseResult.port,
        pid: portReleaseResult.pid,
        message: `ComfyUI 停止后端口未释放：${portReleaseResult.error}`,
      }
    }

    return {
      success: true,
      port: portReleaseResult.port,
    }
  }

  async function getComfyUIProcessStatus() {
    return await resolveComfyUIProcessStatus()
  }

  return {
    normalizeStartOptions,
    resolveStartPreflight,
    resolveStartupScript,
    buildSpawnPlan,
    registerManagedProcessRuntime,
    attachManagedProcessObservers,
    buildManagedStartSuccessResult,
    resolveManagedRuntimeForStop,
    stopComfyUIProcess,
    waitForManagedPortRelease,
    getComfyUIProcessStatus,
    getProcessDiagnostics,
    clearProcessDiagnostics,
  }
}

module.exports = {
  createComfyUISupervisor,
}
