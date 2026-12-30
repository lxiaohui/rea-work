const fs = require('fs')
const path = require('path')

/**
 * Durable snapshots for ComfyUI tasks. This repository intentionally stores
 * snapshots only; AbortControllers and promises never cross this boundary.
 */
class ComfyUITaskRepository {
  constructor(filePath) {
    if (!filePath || !path.isAbsolute(filePath)) throw new Error('Task repository path must be absolute')
    this.filePath = path.resolve(filePath)
    this.tasks = null
  }

  load() {
    if (this.tasks) return this.tasks
    this.tasks = new Map()
    let reconciled = false
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
      const entries = Array.isArray(parsed) ? parsed : parsed?.tasks
      if (Array.isArray(entries)) {
        for (const task of entries) {
          const key = String(task?.taskId || task?.jobId || '')
          if (!key) continue
          const phase = String(task?.phase || task?.status || '')
          if (!['completed', 'failed', 'cancelled'].includes(phase)) {
            reconciled = true
            this.tasks.set(key, {
              ...task,
              phase: 'cancelled',
              status: 'cancelled',
              errorCode: 'APP_RESTARTED',
              error: '应用已重启，未完成的任务已取消，请重新执行。',
              message: '应用已重启，未完成的任务已取消，请重新执行。',
              failedPhase: phase || undefined,
              bytesPerSecond: 0,
              updatedAt: Date.now(),
            })
          } else this.tasks.set(key, task)
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        try { fs.renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`) } catch {}
      }
    }
    if (reconciled) this.save()
    return this.tasks
  }

  save() {
    const directory = path.dirname(this.filePath)
    fs.mkdirSync(directory, { recursive: true })
    const temporaryPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify([...this.load().values()], null, 2))
      fs.renameSync(temporaryPath, this.filePath)
    } catch (error) {
      try { if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath) } catch {}
      throw error
    }
  }

  upsert(snapshot) {
    const key = String(snapshot?.taskId || snapshot?.jobId || '')
    if (!key) return
    this.load().set(key, JSON.parse(JSON.stringify(snapshot)))
    this.save()
  }

  get(taskId) {
    const snapshot = this.load().get(String(taskId || ''))
    return snapshot ? JSON.parse(JSON.stringify(snapshot)) : null
  }

  listActive() {
    return [...this.load().values()]
      .filter((task) => !['completed', 'failed', 'cancelled'].includes(String(task?.phase || task?.status || '')))
      .sort((left, right) => Number(right.updatedAt || 0) - Number(left.updatedAt || 0))
      .map((task) => JSON.parse(JSON.stringify(task)))
  }

  list() {
    return [...this.load().values()]
      .sort((left, right) => Number(right.updatedAt || 0) - Number(left.updatedAt || 0))
      .map((task) => JSON.parse(JSON.stringify(task)))
  }

  latest(kind) {
    const expectedKind = String(kind || '')
    return this.list().find((task) => !expectedKind || task.kind === expectedKind) || null
  }
}

module.exports = { ComfyUITaskRepository }
