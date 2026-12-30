// ComfyUI 控制命令队列：
// 先做最小串行化能力，避免多个页面同时触发 start/stop/restart 时彼此打架。
function createComfyUICommandQueue() {
  let chain = Promise.resolve()
  let activeCommand = ''
  let pendingCount = 0

  async function enqueue(commandName, task) {
    pendingCount += 1

    const runTask = async () => {
      activeCommand = String(commandName || '').trim()
      try {
        return await task()
      } finally {
        activeCommand = ''
        pendingCount = Math.max(0, pendingCount - 1)
      }
    }

    const next = chain.then(runTask, runTask)
    chain = next.then(
      () => undefined,
      () => undefined
    )
    return await next
  }

  function getState() {
    return {
      activeCommand: activeCommand || undefined,
      pendingCount,
      busy: pendingCount > 0 || Boolean(activeCommand),
    }
  }

  return {
    enqueue,
    getState,
  }
}

module.exports = {
  createComfyUICommandQueue,
}
