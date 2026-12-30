const fs = require('fs')
const path = require('path')

class ComputerUseApprovalsStore {
  constructor({ filePath }) {
    if (!filePath) throw new Error('Computer Use approvals file path is required.')
    this.filePath = path.resolve(filePath)
    this.apps = new Map()
    this.load()
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
      for (const app of Array.isArray(parsed?.apps) ? parsed.apps : []) {
        const id = String(app?.id || '').trim()
        if (id) this.apps.set(id, { id, displayName: String(app.displayName || ''), updatedAt: Number(app.updatedAt) || 0 })
      }
    } catch {}
  }

  has(id) { return this.apps.has(String(id || '').trim()) }
  list() { return [...this.apps.values()].map((app) => ({ ...app })) }

  set(id, { displayName = '' } = {}) {
    const key = String(id || '').trim()
    if (!key) throw new Error('Computer Use app id is required.')
    this.apps.set(key, { id: key, displayName: String(displayName || ''), updatedAt: Date.now() })
    this.save()
    return this.apps.get(key)
  }

  remove(id) {
    const removed = this.apps.delete(String(id || '').trim())
    if (removed) this.save()
    return removed
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.tmp-${process.pid}`
    fs.writeFileSync(temp, `${JSON.stringify({ schemaVersion: 1, apps: this.list() }, null, 2)}\n`)
    fs.renameSync(temp, this.filePath)
  }
}

module.exports = { ComputerUseApprovalsStore }
