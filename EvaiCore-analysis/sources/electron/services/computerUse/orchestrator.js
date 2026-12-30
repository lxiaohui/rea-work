const { EventEmitter } = require('events')
const { evaluateComputerUseAction } = require('./policy')

function appIdFromWindow(window) {
  return String(window?.appId || window?.app?.id || window?.processName || window?.exe || '').trim()
}

class ComputerUseOrchestrator extends EventEmitter {
  constructor({ service, approvals, requestApproval, maxSteps = 40 }) {
    super()
    if (!service || !approvals) throw new Error('Computer Use service and approvals are required.')
    this.service = service
    this.approvals = approvals
    this.requestApproval = requestApproval || (async () => false)
    this.maxSteps = maxSteps
    this.cancelled = false
    this.target = null
  }

  cancel() { this.cancelled = true; return this.service.cancel() }

  async selectTarget(window) {
    const appId = appIdFromWindow(window)
    if (!appId) throw new Error('Computer Use target application is missing.')
    this.target = { window, appId }
    this.emit('activity', { type: 'target_selected', appId, windowId: window.id ?? window.windowId })
    return this.target
  }

  async execute(method, args = {}, metadata = {}) {
    if (!this.target) await this.selectTarget(args.window)
    if (this.cancelled) throw new Error('Computer Use action cancelled.')
    const appId = this.target.appId
    const persisted = this.approvals.has(appId)
    const decision = evaluateComputerUseAction(method, args, { ...metadata, approved: persisted || metadata.approved === true })
    if (!decision.allowed) {
      this.emit('activity', { type: 'approval_required', method, appId, highRisk: Boolean(decision.highRisk) })
      const approved = await this.requestApproval({ method, args, appId, highRisk: Boolean(decision.highRisk) })
      if (!approved) { this.emit('activity', { type: 'rejected', method, appId }); throw new Error('Computer Use action was rejected.') }
      if (approved === 'always') this.approvals.set(appId, { displayName: this.target.window?.app || '' })
    }
    if (this.cancelled) throw new Error('Computer Use action cancelled.')
    this.emit('activity', { type: 'action_started', method, appId })
    const result = await this.service.action(method, { ...args, approved: true }, { ...metadata, approved: true })
    this.emit('activity', { type: 'action_completed', method, appId, result })
    return result
  }
}

module.exports = { ComputerUseOrchestrator, appIdFromWindow }
