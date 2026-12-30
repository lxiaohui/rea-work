const fs = require('fs')
const path = require('path')
const { ensureDir, getProjectsIndexPath } = require('./paths')
const { isLocalTimelineJournalEvent } = require('./timelinePersistence')

const INDEX_SCHEMA_VERSION = 2
let temporaryFileSequence = 0

function now() {
  return Date.now()
}

function readJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { ok: false, missing: true, value: null }
    return { ok: true, missing: false, value: JSON.parse(fs.readFileSync(filePath, 'utf8')) }
  } catch (error) {
    return { ok: false, missing: false, value: null, error }
  }
}

function normalizeState(state) {
  const keepJournal = Number(state?.schemaVersion) === INDEX_SCHEMA_VERSION
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    projects: Array.isArray(state?.projects) ? state.projects : [],
    threads: (Array.isArray(state?.threads) ? state.threads : []).map((thread) => {
      if (!thread || typeof thread !== 'object') return null
      const normalized = { ...thread }
      delete normalized.timelineEvents
      const turnTimings = normalizeTurnTimings(thread.turnTimings)
      const timelineEvents = keepJournal ? normalizeTimelineEvents(thread.timelineEvents) : []
      if (turnTimings.length > 0) normalized.turnTimings = turnTimings
      else delete normalized.turnTimings
      if (timelineEvents.length > 0) normalized.timelineEvents = timelineEvents
      return normalized
    }).filter(Boolean),
    activeProjectPath: typeof state?.activeProjectPath === 'string' ? state.activeProjectPath : '',
  }
}

function positiveNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

function nonNegativeNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

function normalizeTurnTiming(value) {
  const id = String(value?.id || value?.turnId || '').trim()
  if (!id) return null

  const startedAt = positiveNumber(value?.startedAt)
  const completedAt = positiveNumber(value?.completedAt)
  const durationMs = nonNegativeNumber(value?.durationMs)
  const timing = { id }
  if (startedAt) timing.startedAt = startedAt
  if (completedAt) timing.completedAt = completedAt
  if (durationMs != null) {
    timing.durationMs = durationMs
  } else if (startedAt && completedAt) {
    timing.durationMs = Math.max(0, completedAt - startedAt)
  }
  return Object.keys(timing).length > 1 ? timing : null
}

function normalizeTurnTimings(value) {
  const entries = Array.isArray(value) ? value : []
  const byId = new Map()
  for (const entry of entries) {
    const timing = normalizeTurnTiming(entry)
    if (!timing) continue
    byId.set(timing.id, { ...(byId.get(timing.id) || {}), ...timing })
  }
  return [...byId.values()].slice(-200)
}

function normalizeTimelineEvent(value) {
  const method = String(value?.method || '').trim()
  const params = value?.params && typeof value.params === 'object' ? value.params : {}
  if (!isLocalTimelineJournalEvent({ method, params })) return null
  const createdAt = positiveNumber(value?.createdAt) || now()
  return { method, params, createdAt }
}

function normalizeTimelineEvents(value) {
  return (Array.isArray(value) ? value : [])
    .map(normalizeTimelineEvent)
    .filter(Boolean)
    .slice(-500)
}

class CodexAgentIndexStore {
  constructor({ userDataDir, documentsDir = '' }) {
    this.userDataDir = userDataDir
    this.indexPath = getProjectsIndexPath(userDataDir)
    this.backupPath = `${this.indexPath}.bak`
    this.state = null
    this.defaultProjectPath = documentsDir
      ? path.resolve(documentsDir, 'Evai', '默认项目')
      : ''
  }

  isDefaultProject(projectPath) {
    if (!this.defaultProjectPath) return false
    return path.resolve(projectPath) === this.defaultProjectPath
  }

  ensureDefaultProject(state) {
    if (!this.defaultProjectPath) return state

    ensureDir(this.defaultProjectPath)
    let changed = false
    const existing = state.projects.find((project) => path.resolve(project.path) === this.defaultProjectPath)
    if (!existing) {
      state.projects.push({
        path: this.defaultProjectPath,
        name: '默认项目',
        openedAt: now(),
      })
      changed = true
    }

    const hasActiveProject = state.projects.some((project) => {
      if (project.path !== state.activeProjectPath) return false
      try {
        return fs.statSync(project.path).isDirectory()
      } catch {
        return false
      }
    })
    if (!hasActiveProject) {
      state.activeProjectPath = this.defaultProjectPath
      changed = true
    }
    if (changed) this.save(state)
    return state
  }

  load() {
    if (this.state) return this.state

    const primary = readJson(this.indexPath)
    if (primary.ok) {
      this.state = normalizeState(primary.value)
      return this.state
    }

    const backup = readJson(this.backupPath)
    if (backup.ok) {
      this.state = normalizeState(backup.value)
      this.writeAtomic(this.state, { backupCurrent: false })
      return this.state
    }

    this.state = normalizeState({})
    return this.state
  }

  save(state) {
    const normalized = normalizeState({ ...state, schemaVersion: INDEX_SCHEMA_VERSION })
    this.writeAtomic(normalized)
    this.state = normalized
  }

  writeAtomic(state, { backupCurrent = true } = {}) {
    ensureDir(path.dirname(this.indexPath))
    const data = JSON.stringify(normalizeState({ ...state, schemaVersion: INDEX_SCHEMA_VERSION }), null, 2)
    const temporaryPath = `${this.indexPath}.tmp-${process.pid}-${Date.now()}-${temporaryFileSequence += 1}`
    let descriptor = null
    try {
      descriptor = fs.openSync(temporaryPath, 'wx')
      fs.writeFileSync(descriptor, data, 'utf8')
      fs.fsyncSync(descriptor)
      fs.closeSync(descriptor)
      descriptor = null

      if (backupCurrent && fs.existsSync(this.indexPath)) {
        const current = readJson(this.indexPath)
        if (current.ok) fs.copyFileSync(this.indexPath, this.backupPath)
      }
      fs.renameSync(temporaryPath, this.indexPath)
    } catch (error) {
      if (descriptor != null) {
        try {
          fs.closeSync(descriptor)
        } catch {}
      }
      try {
        fs.rmSync(temporaryPath, { force: true })
      } catch {}
      throw error
    }
  }

  listProjects() {
    const state = this.ensureDefaultProject(this.load())
    const existingProjects = state.projects
      .filter((project) => {
        try {
          return fs.existsSync(project.path) && fs.statSync(project.path).isDirectory()
        } catch {
          return false
        }
      })
      .map((project) => ({
        ...project,
        isDefault: this.isDefaultProject(project.path),
        canRemove: !this.isDefaultProject(project.path),
        threads: state.threads
          .filter((thread) => thread.projectPath === project.path)
          .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0)),
      }))

    return {
      projects: existingProjects,
      recentThreads: existingProjects
        .flatMap((project) => project.threads.map((thread) => ({ ...thread, projectName: project.name })))
        .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0)),
      activeProjectPath: existingProjects.some((project) => project.path === state.activeProjectPath)
        ? state.activeProjectPath
        : '',
    }
  }

  upsertProject(projectPath) {
    const resolvedPath = path.resolve(String(projectPath || '').trim())
    if (!resolvedPath || !fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
      throw new Error('Project path does not exist.')
    }

    const state = this.load()
    const existing = state.projects.find((project) => project.path === resolvedPath)
    const project = {
      path: resolvedPath,
      name: path.basename(resolvedPath) || resolvedPath,
      openedAt: now(),
    }

    state.projects = existing
      ? state.projects.map((item) => (item.path === resolvedPath ? { ...item, ...project } : item))
      : [project, ...state.projects]
    state.activeProjectPath = resolvedPath
    this.save(state)
    return {
      ...project,
      isDefault: this.isDefaultProject(project.path),
      canRemove: !this.isDefaultProject(project.path),
    }
  }

  removeProject(projectPath) {
    const resolvedPath = path.resolve(String(projectPath || '').trim())
    if (this.isDefaultProject(resolvedPath)) {
      throw new Error('默认项目不能移除。')
    }
    const state = this.load()
    state.projects = state.projects.filter((project) => project.path !== resolvedPath)
    if (state.activeProjectPath === resolvedPath) {
      state.activeProjectPath = this.defaultProjectPath || state.projects[0]?.path || ''
    }
    this.save(state)
  }

  upsertThread(thread) {
    const state = this.load()
    const existing = state.threads.find((item) => item.id === thread.id)
    const turnTimings = normalizeTurnTimings(thread.turnTimings || existing?.turnTimings)
    const timelineEvents = normalizeTimelineEvents(thread.timelineEvents || existing?.timelineEvents)
    const updatedThread = {
      id: thread.id,
      projectPath: thread.projectPath,
      title: thread.title || thread.preview || '未命名线程',
      preview: thread.preview || '',
      model: thread.model || '',
      modelProvider: thread.modelProvider || '',
      reasoningEffort: thread.reasoningEffort || '',
      createdAt: thread.createdAt || now(),
      updatedAt: thread.updatedAt || now(),
    }
    if (turnTimings.length > 0) updatedThread.turnTimings = turnTimings
    if (timelineEvents.length > 0) updatedThread.timelineEvents = timelineEvents
    // Pin state belongs to the local index, not potentially stale runtime metadata.
    if (existing?.pinnedAt) updatedThread.pinnedAt = existing.pinnedAt
    state.threads = [
      updatedThread,
      ...state.threads.filter((item) => item.id !== updatedThread.id),
    ]
    this.save(state)
    return updatedThread
  }

  recordThreadEvent(threadId, event) {
    const normalized = normalizeTimelineEvent(event)
    if (!threadId || !normalized) return null

    const state = this.load()
    let updatedThread = null
    state.threads = state.threads.map((thread) => {
      if (thread.id !== threadId) return thread
      const timelineEvents = normalizeTimelineEvents([
        ...normalizeTimelineEvents(thread.timelineEvents),
        normalized,
      ])
      updatedThread = { ...thread, timelineEvents }
      return updatedThread
    })
    if (!updatedThread) return null
    this.save(state)
    return updatedThread
  }

  recordTurnTiming(threadId, timing) {
    const normalized = normalizeTurnTiming(timing)
    if (!threadId || !normalized) return null

    const state = this.load()
    let updatedThread = null
    state.threads = state.threads.map((thread) => {
      if (thread.id !== threadId) return thread
      const currentTimings = normalizeTurnTimings(thread.turnTimings)
      const current = currentTimings.find((entry) => entry.id === normalized.id) || {}
      const nextTiming = normalizeTurnTiming({ ...current, ...normalized })
      const nextTimings = normalizeTurnTimings([
        ...currentTimings.filter((entry) => entry.id !== normalized.id),
        nextTiming,
      ])
      updatedThread = { ...thread, turnTimings: nextTimings }
      return updatedThread
    })
    if (!updatedThread) return null
    this.save(state)
    return updatedThread
  }

  setThreadPinned(threadId, pinned) {
    const state = this.load()
    const existing = state.threads.find((thread) => thread.id === threadId)
    if (!existing) throw new Error('线程不存在。')
    const updatedThread = { ...existing }
    if (pinned) updatedThread.pinnedAt = existing.pinnedAt || now()
    else delete updatedThread.pinnedAt
    this.save({
      ...state,
      threads: state.threads.map((thread) => thread.id === threadId ? updatedThread : thread),
    })
    return updatedThread
  }

  renameThread(threadId, title) {
    const state = this.load()
    state.threads = state.threads.map((thread) =>
      thread.id === threadId ? { ...thread, title: String(title || '').trim() || thread.title, updatedAt: now() } : thread
    )
    this.save(state)
  }

  deleteThread(threadId) {
    const state = this.load()
    state.threads = state.threads.filter((thread) => thread.id !== threadId)
    this.save(state)
  }

  getThread(threadId) {
    return this.load().threads.find((thread) => thread.id === threadId) || null
  }

  getThreadTurnTimings(threadId) {
    const thread = this.getThread(threadId)
    return normalizeTurnTimings(thread?.turnTimings)
  }

  getThreadTimelineEvents(threadId) {
    const thread = this.getThread(threadId)
    return normalizeTimelineEvents(thread?.timelineEvents)
  }
}

module.exports = {
  CodexAgentIndexStore,
}
