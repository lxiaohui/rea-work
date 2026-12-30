const { spawn } = require('child_process')
const { TextDecoder } = require('util')

const terminations = new WeakMap()
const unconfirmedTrees = new WeakMap()
const terminatedTrees = new WeakSet()

function hasExited(child) {
  return !child || child.exitCode != null || child.signalCode != null
}

function waitForExit(child, timeoutMs) {
  if (hasExited(child)) return Promise.resolve(true)

  return new Promise((resolve) => {
    const onExit = () => finish(true)
    const timer = setTimeout(() => finish(hasExited(child)), timeoutMs)
    const finish = (exited) => {
      clearTimeout(timer)
      child.removeListener('exit', onExit)
      resolve(exited)
    }
    child.once('exit', onExit)
  })
}

function runProcess(spawnProcess, command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child
    let settled = false
    let exitResult = null
    let output = Buffer.alloc(0)
    const capture = (chunk) => {
      output = Buffer.concat([output, Buffer.from(chunk)]).subarray(-8192)
    }
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child?.removeListener('exit', onExit)
      child?.removeListener('close', onClose)
      for (const stream of [child?.stdout, child?.stderr]) {
        stream?.removeListener('data', capture)
        stream?.destroy?.()
      }
      if (error) {
        let detail
        try {
          detail = new TextDecoder('utf-8', { fatal: true }).decode(output)
        } catch {
          // taskkill uses the Windows console code page on Chinese systems.
          detail = new TextDecoder('gbk').decode(output)
        }
        error.message += detail.trim() ? `: ${detail.trim()}` : ''
        reject(error)
      } else resolve()
    }
    const resultError = (code, signal) => code === 0 ? null
      : new Error(`${command} failed with exit code ${code}, signal ${signal || 'none'}`)
    const onExit = (code, signal) => {
      exitResult = { code, signal }
      // Successful exit proves taskkill finished; inherited pipes may close later.
      if (code === 0) finish()
    }
    const onClose = (code, signal) => finish(resultError(code, signal))
    const timer = setTimeout(() => {
      if (exitResult) {
        finish(resultError(exitResult.code, exitResult.signal))
        return
      }
      const error = new Error(`${command} timed out after ${timeoutMs}ms`)
      error.code = 'ETIMEDOUT'
      finish(error)
      try {
        child?.kill()
      } catch {
        // The helper may already have exited.
      }
    }, timeoutMs)

    try {
      child = spawnProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      child.stdout?.on('data', capture)
      child.stderr?.on('data', capture)
      child.once('error', finish)
      child.once('exit', onExit)
      child.once('close', onClose)
    } catch (error) {
      finish(error)
    }
  })
}

function terminateProcessTree(child, options = {}) {
  if (child && terminations.has(child)) return terminations.get(child)
  if (hasExited(child)) {
    const failure = child && unconfirmedTrees.get(child)
    if (failure) {
      return Promise.reject(new Error(`Process tree shutdown is unconfirmed after parent exit. Restart Windows before installing the update. ${failure.message}`))
    }
    return Promise.resolve({ exited: true, alreadyExited: true })
  }

  const termination = stopProcessTree(child, options).finally(() => terminations.delete(child))
  terminations.set(child, termination)
  return termination
}

async function stopProcessTree(child, options) {
  const platform = options.platform || process.platform
  const spawnProcess = options.spawnProcess || spawn
  const timeoutMs = options.timeoutMs || (platform === 'win32' ? 15000 : 5000)
  const exitTimeoutMs = options.exitTimeoutMs || options.timeoutMs || 5000
  const pid = Number(child?.pid || 0)

  if (platform === 'win32' && pid > 0) {
    const startedAt = Date.now()
    for (let attempt = 1; attempt <= 2 && !terminatedTrees.has(child); attempt += 1) {
      try {
        await runProcess(spawnProcess, 'taskkill', ['/pid', String(pid), '/t', '/f'], timeoutMs)
        unconfirmedTrees.delete(child)
        terminatedTrees.add(child)
        break
      } catch (error) {
        const failure = new Error(`taskkill PID ${pid}, attempt ${attempt}/2, elapsed ${Date.now() - startedAt}ms, parentExited=${hasExited(child)}: ${error.message}`)
        unconfirmedTrees.set(child, failure)
        // An exited parent cannot be used to rediscover any surviving descendants.
        if (error.code !== 'ETIMEDOUT' || hasExited(child) || attempt === 2) throw failure
        console.warn('[process-tree] Retrying Windows tree termination:', failure.message)
      }
    }
    if (await waitForExit(child, exitTimeoutMs)) return { exited: true }
    throw new Error(`Process tree ${pid} did not exit within ${exitTimeoutMs}ms after taskkill completed (elapsed ${Date.now() - startedAt}ms)`)
  }

  try {
    child.kill('SIGTERM')
  } catch {
    // Verify the process state below.
  }
  if (await waitForExit(child, timeoutMs)) return { exited: true }

  try {
    child.kill('SIGKILL')
  } catch {
    // Verify the process state below.
  }
  if (await waitForExit(child, timeoutMs)) return { exited: true }
  throw new Error(`Process ${pid || 'unknown'} did not exit within ${timeoutMs * 2}ms`)
}

module.exports = { terminateProcessTree }

