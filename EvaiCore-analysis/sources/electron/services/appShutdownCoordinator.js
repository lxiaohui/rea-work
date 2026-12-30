function createAppShutdownCoordinator({ logger = console } = {}) {
  const handlers = new Map()
  let state = 'idle'
  let currentPromise = null
  let completedResult = null

  return {
    register(name, cleanup) {
      if (!name || typeof cleanup !== 'function') {
        throw new TypeError('Shutdown cleanup requires a name and function')
      }
      handlers.set(name, cleanup)
      return () => handlers.delete(name)
    },

    isPrepared() {
      return state === 'prepared'
    },

    reset() {
      if (currentPromise) return false
      state = 'idle'
      completedResult = null
      return true
    },

    prepare(reason = 'app-quit') {
      if (state === 'prepared') return Promise.resolve(completedResult)
      if (currentPromise) return currentPromise

      state = 'preparing'
      currentPromise = (async () => {
        const entries = [...handlers]
        logger.log('[shutdown]', 'prepare-start', { reason, handlers: entries.map(([name]) => name) })
        const settled = await Promise.allSettled(
          entries.map(async ([name, cleanup]) => {
            await cleanup({ reason })
            return name
          })
        )
        const errors = settled.flatMap((result, index) => {
          if (result.status === 'fulfilled') return []
          const name = entries[index][0]
          return [{ name, error: String(result.reason?.message || result.reason) }]
        })
        const result = { ok: errors.length === 0, reason, errors }

        if (result.ok) {
          state = 'prepared'
          completedResult = result
          logger.log('[shutdown]', 'prepare-complete', { reason })
        } else {
          state = 'failed'
          logger.error('[shutdown]', 'prepare-failed', result)
        }
        return result
      })().finally(() => {
        currentPromise = null
      })

      return currentPromise
    },
  }
}

module.exports = { createAppShutdownCoordinator }
