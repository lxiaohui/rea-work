// An update may stop only some services before preparation or handoff fails.
// Keep the pre-update state until the caller either exits or aborts the update.
function createAppUpdateLifecycle({ shutdownCoordinator, capture, restore, canRestore, flushLog, beforePrepare, afterAbort }) {
  let snapshot = null
  let recoveryPromise = null

  const abort = () => {
    if (recoveryPromise) return recoveryPromise
    const recovery = (async () => {
      // A normal quit owns shutdown once it has begun. Never start services
      // behind that shutdown or invalidate its completed preparation.
      try {
        if (!canRestore()) { snapshot = null; return }
        if (!shutdownCoordinator.reset()) throw new Error('Background service cleanup is still running')
        const previous = snapshot
        snapshot = null
        if (previous) await restore(previous)
      } finally { await afterAbort?.() }
    })()
    const tracked = recovery.finally(() => {
      if (recoveryPromise === tracked) recoveryPromise = null
    })
    recoveryPromise = tracked
    return tracked
  }

  return {
    async prepare() {
      try {
        await beforePrepare?.()
        snapshot = capture()
        const result = await shutdownCoordinator.prepare('app-update')
        await flushLog()
        return result
      } catch (error) {
        // runPreparedInstall cannot release a preparation which threw before
        // returning. Recover here, including failures after cleanup completed.
        try {
          await abort()
        } catch (recoveryError) {
          throw new Error(`${String(error?.message || error)}; ${String(recoveryError?.message || recoveryError)}`)
        }
        throw error
      }
    },
    abort,
  }
}

module.exports = { createAppUpdateLifecycle }
