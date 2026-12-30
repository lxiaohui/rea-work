const CHECK_INTERVAL_MS = 30_000
const CHECK_AFTER_MS = 60_000
const STALL_TIMEOUT_MS = 30 * 60_000
const TERMINAL = new Set(['completed', 'failed', 'interrupted'])

// Observe liveness beside the normal request path. Never replay user input.
class CodexTurnWatchdog {
  constructor(service) {
    this.service = service
    this.progress = new Map()
    this.inflight = new Set()
    this.timer = null
  }

  start(client) {
    this.stop()
    this.client = client
    this.timer = setInterval(() => { void this.check() }, CHECK_INTERVAL_MS)
    this.timer.unref?.()
  }

  stop() {
    clearInterval(this.timer)
    this.timer = null
    this.client = null
    this.progress.clear()
  }

  observe(event) {
    const method = String(event.method || '')
    if (!(method.startsWith('item/') || method === 'turn/started' || method === 'codex-agent/workflow-progress')) return
    const params = event.params || {}
    const threadId = params.threadId || params.thread_id
    if (!threadId) return
    const service = this.service
    const visited = new Set()
    let id = threadId
    let turnId = params.turnId || params.turn_id
    while (id && !visited.has(id)) {
      visited.add(id)
      const active = service.activeTurnsByThread[id]
      if (active && turnId && active.turnId && turnId !== active.turnId) break
      if (active) {
        const previous = this.progress.get(id)
        // Repeated polling of the same workflow status is not fresh progress.
        const signature = method === 'codex-agent/workflow-progress' ? JSON.stringify(params) : null
        if (!signature || previous?.turnId !== active.turnId || previous.signature !== signature) {
          this.progress.set(id, { turnId: active.turnId, at: service.now(), signature })
        }
      }
      const parent = service.parentTurnBySubAgentThread.get(id)
      id = parent?.threadId
      turnId = parent?.turnId
    }
  }

  ownersFor(active) {
    const parents = this.service.parentTurnBySubAgentThread
    const owners = new Set([active.threadId])
    for (const childId of parents.keys()) {
      const visited = new Set()
      let id = childId
      while (id && !visited.has(id)) {
        visited.add(id)
        const parent = parents.get(id)
        if (parent?.threadId === active.threadId) {
          if (parent.turnId === active.turnId) owners.add(childId)
          break
        }
        id = parent?.threadId
      }
    }
    return owners
  }

  waitingForUser(threadIds) {
    const service = this.service
    return [...(service.client?.pendingServerRequests?.values() || [])].some(request => threadIds.has(request.params?.threadId)) ||
      [...service.imageModelSelectionWaiters.values(), ...service.videoModelSelectionWaiters.values()]
        .some(waiter => threadIds.has(waiter.request?.threadId))
  }

  async latestTurn(client, threadId) {
    const result = await client.request('thread/turns/list', { threadId, limit: 1, itemsView: 'summary', sortDirection: 'desc' }, 5000)
    return result?.data?.[0]
  }

  async check() {
    const service = this.service
    const client = this.client
    if (!client || service.client !== client || service.expectedClientStops.has(client) || service.recoveryState) return
    for (const id of this.progress.keys()) if (!service.activeTurnsByThread[id]) this.progress.delete(id)
    await Promise.allSettled(Object.values(service.activeTurnsByThread).map(async active => {
      const threadId = active.threadId
      if (this.inflight.has(threadId)) return
      const progress = this.progress.get(threadId)
      const lastProgressAt = progress?.turnId === active.turnId ? progress.at : active.startedAt
      const owners = this.ownersFor(active)
      const children = service.subAgentRuntimeSnapshot().filter(agent => owners.has(agent.agentId) && !TERMINAL.has(agent.status))
      if (this.waitingForUser(owners)) {
        this.progress.set(threadId, { turnId: active.turnId, at: service.now() })
        return
      }
      if (!Number.isFinite(lastProgressAt) || service.now() - lastProgressAt < CHECK_AFTER_MS) return
      const stillCurrent = () => this.client === client && service.client === client &&
        !service.expectedClientStops.has(client) && service.activeTurnsByThread[threadId]?.turnId === active.turnId &&
        service.activeTurnsByThread[threadId]?.startedAt === active.startedAt
      this.inflight.add(threadId)
      try {
        try {
          // Recover missing child terminals before considering the parent terminal.
          for (const child of children) {
            const turn = await this.latestTurn(client, child.agentId)
            if (!stillCurrent() || this.progress.get(threadId) !== progress) return
            if (turn && TERMINAL.has(turn.status)) service.handleNotification({ method: 'turn/completed', params: { threadId: child.agentId, turn } })
          }
          if (!stillCurrent()) return
          const latest = await this.latestTurn(client, threadId)
          if (!stillCurrent()) return
          // A preceding historical turn must never finish an unaccepted new turn.
          if (active.turnId && latest && latest.id !== active.turnId && !TERMINAL.has(latest.status)) return
          if (active.turnId && latest?.id === active.turnId && TERMINAL.has(latest.status)) {
            // Full items are needed by existing final-answer/continuation logic.
            const result = await client.request('thread/read', { threadId, includeTurns: true }, 5000)
            if (!stillCurrent()) return
            const turn = result?.thread?.turns?.find(entry => entry.id === active.turnId)
            if (turn && TERMINAL.has(turn.status)) service.handleNotification({ method: 'turn/completed', params: { threadId, turn } })
            if (!stillCurrent()) return
          }
        } catch (error) {
          if (stillCurrent()) service.recordEvent({ method: 'codex-agent/status-reconcile-failed', params: { threadId, turnId: active.turnId, error: String(error?.message || error) } })
        }
        if (!stillCurrent() || this.progress.get(threadId) !== progress || this.waitingForUser(owners) ||
          service.now() - lastProgressAt < STALL_TIMEOUT_MS) return
        service.recordEvent({ method: 'warning', params: { threadId, turnId: active.turnId, source: 'stall_watchdog', message: '任务已连续 30 分钟没有新进展，正在停止本轮。不会自动重复提交生成任务。' } })
        if (active.turnId) await service.interruptTurn({ threadId, turnId: active.turnId })
        else await service.stopUnresponsiveTurn(client, threadId, owners, active)
      } finally {
        this.inflight.delete(threadId)
      }
    }))
  }
}

module.exports = { CodexTurnWatchdog }
