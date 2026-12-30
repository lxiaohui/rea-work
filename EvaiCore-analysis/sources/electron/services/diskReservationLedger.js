const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const ACTIVE_STATUS = 'active'
const MAX_HISTORY = 200
const PERSIST_RETRY_COUNT = 3
const TRANSIENT_LOCK_CODES = ['EPERM', 'EACCES', 'EBUSY']

class DiskReservationError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'DiskReservationError'
    this.code = code
    this.details = details
  }
}

function nearestExistingPath(targetPath) {
  let current = path.resolve(targetPath)
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return current
}

function defaultVolumeResolver(targetPath) {
  const resolved = nearestExistingPath(targetPath)
  if (process.platform === 'win32') return `windows:${path.parse(resolved).root.toLowerCase()}`
  try { return `device:${fs.statSync(resolved).dev}` } catch { return `root:${path.parse(resolved).root}` }
}

function defaultAvailableBytes(targetPath) {
  if (typeof fs.statfsSync !== 'function') return null
  try {
    const stat = fs.statfsSync(nearestExistingPath(targetPath))
    return Number(stat.bavail ?? stat.bfree ?? 0) * Number(stat.bsize || stat.frsize || 0)
  } catch {
    return null
  }
}

function bytes(value, field) {
  const normalized = Number(value || 0)
  if (!Number.isSafeInteger(normalized) || normalized < 0) throw new DiskReservationError('VALIDATION', `${field} must be a non-negative safe integer`)
  return normalized
}

function identifier(value, field) {
  const normalized = String(value || '').trim()
  if (!normalized || normalized.length > 256 || /[\u0000-\u001f]/.test(normalized)) throw new DiskReservationError('VALIDATION', `Invalid ${field}`)
  return normalized
}

class DiskReservationLedger {
  constructor(options = {}) {
    this.filePath = options.filePath ? path.resolve(options.filePath) : null
    this.sessionId = String(options.sessionId || crypto.randomUUID())
    this.volumeResolver = options.volumeResolver || defaultVolumeResolver
    this.availableBytes = options.availableBytes || defaultAvailableBytes
    this.records = null
    this.persistTimer = null
    this.persistenceError = null
    this.deferredAttempts = 0
  }

  load() {
    if (this.records) return this.records
    let parsed = null
    if (this.filePath) {
      try { parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) } catch (error) {
        if (error?.code !== 'ENOENT') {
          try { fs.renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`) } catch {}
        }
      }
    }
    const source = Array.isArray(parsed?.reservations) ? parsed.reservations : []
    this.records = new Map()
    let reconciled = false
    for (const raw of source) {
      const reservationId = String(raw?.reservationId || '').trim()
      if (!reservationId) continue
      const record = { ...raw, reservationId }
      if (record.status === ACTIVE_STATUS && record.sessionId !== this.sessionId) {
        record.status = 'interrupted'
        record.reservedBytes = 0
        record.errorCode = 'APP_RESTARTED'
        record.completedAt = Date.now()
        record.updatedAt = record.completedAt
        reconciled = true
      }
      this.records.set(reservationId, record)
    }
    if (reconciled) this.persist()
    return this.records
  }

  persist() {
    if (!this.filePath) return
    clearTimeout(this.persistTimer)
    this.persistTimer = null
    const active = []
    const history = []
    for (const record of this.load().values()) {
      if (record.status === ACTIVE_STATUS) active.push(record)
      else history.push(record)
    }
    history.sort((left, right) => Number(right.updatedAt || 0) - Number(left.updatedAt || 0))
    const reservations = [...active, ...history.slice(0, MAX_HISTORY)]
    this.records = new Map(reservations.map((record) => [record.reservationId, record]))
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temporaryPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify({ version: 1, sessionId: this.sessionId, reservations, updatedAt: Date.now() }, null, 2))
      let lastError
      for (let attempt = 0; attempt < PERSIST_RETRY_COUNT; attempt += 1) {
        try {
          fs.renameSync(temporaryPath, this.filePath)
          lastError = null
          break
        } catch (error) {
          lastError = error
          if (!TRANSIENT_LOCK_CODES.includes(error?.code)) break
          // Keep the last complete snapshot in place while a reader or antivirus
          // holds a Windows handle. Never delete it to work around a file lock.
          if (attempt + 1 < PERSIST_RETRY_COUNT) continue
        }
      }
      if (lastError) throw lastError
      this.persistenceError = null
      this.deferredAttempts = 0
    } catch (error) {
      try { fs.rmSync(temporaryPath, { force: true }) } catch {}
      throw new DiskReservationError('IO', `Unable to persist disk reservation: ${error?.message || error}`, { causeCode: error?.code, path: this.filePath })
    }
  }

  deferPersist() {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      try { this.persist() } catch (error) {
        if (TRANSIENT_LOCK_CODES.includes(error?.details?.causeCode) && ++this.deferredAttempts < PERSIST_RETRY_COUNT) this.deferPersist()
        else this.persistenceError = error
      }
    }, 100 * (this.deferredAttempts + 1))
    this.persistTimer.unref?.()
  }

  capacity(targetPath, requestedBytes, excludedReservationId, minFreeBytes = 0) {
    const resolvedPath = path.resolve(String(targetPath || ''))
    const volumeKey = String(this.volumeResolver(resolvedPath) || '')
    if (!volumeKey) throw new DiskReservationError('IO', 'Unable to identify destination volume')
    const reservedByOtherTasks = [...this.load().values()].reduce((total, record) => {
      return record.status === ACTIVE_STATUS && record.volumeKey === volumeKey && record.reservationId !== excludedReservationId
        ? total + bytes(record.reservedBytes, 'reservedBytes')
        : total
    }, 0)
    const availableBytes = this.availableBytes(resolvedPath)
    const requiredBytes = reservedByOtherTasks + requestedBytes + minFreeBytes
    if (availableBytes != null && availableBytes < requiredBytes) {
      throw new DiskReservationError('DISK_SPACE_LOW', 'Insufficient disk space after active reservations', {
        targetPath: resolvedPath,
        volumeKey,
        availableBytes,
        requestedBytes,
        minFreeBytes,
        reservedByOtherTasks,
        requiredBytes,
      })
    }
    return { targetPath: resolvedPath, volumeKey, availableBytes, requestedBytes, minFreeBytes, reservedByOtherTasks, requiredBytes }
  }

  reserve({ reservationId, ownerId, kind, targetPath, reservedBytes, minFreeBytes = 0 }) {
    const id = identifier(reservationId, 'reservationId')
    const owner = identifier(ownerId || id, 'ownerId')
    const requested = bytes(reservedBytes, 'reservedBytes')
    const minimum = bytes(minFreeBytes, 'minFreeBytes')
    const capacity = this.capacity(targetPath, requested, id, minimum)
    const timestamp = Date.now()
    const previous = this.load().get(id)
    const record = {
      reservationId: id,
      ownerId: owner,
      kind: identifier(kind || 'disk-operation', 'kind'),
      targetPath: capacity.targetPath,
      volumeKey: capacity.volumeKey,
      reservedBytes: requested,
      minFreeBytes: minimum,
      status: ACTIVE_STATUS,
      sessionId: this.sessionId,
      createdAt: previous?.createdAt || timestamp,
      updatedAt: timestamp,
    }
    this.records.set(id, record)
    this.persist()
    return { ...record, availableBytes: capacity.availableBytes, reservedByOtherTasks: capacity.reservedByOtherTasks }
  }

  update(reservationId, reservedBytes) {
    if (this.persistenceError) throw this.persistenceError
    const id = identifier(reservationId, 'reservationId')
    const record = this.load().get(id)
    if (!record || record.status !== ACTIVE_STATUS) throw new DiskReservationError('NOT_FOUND', `Active disk reservation not found: ${id}`)
    const requested = bytes(reservedBytes, 'reservedBytes')
    const capacity = this.capacity(record.targetPath, requested, id, bytes(record.minFreeBytes, 'minFreeBytes'))
    const previousBytes = record.reservedBytes
    record.reservedBytes = requested
    record.updatedAt = Date.now()
    try { this.persist() } catch (error) {
      // Decreasing reservations are authoritative in this process; a stale disk
      // snapshot only over-reserves after a crash. New/increased reservations
      // still require synchronous persistence and never bypass capacity checks.
      if (requested <= previousBytes && TRANSIENT_LOCK_CODES.includes(error?.details?.causeCode)) this.deferPersist()
      else throw error
    }
    return { ...record, availableBytes: capacity.availableBytes, reservedByOtherTasks: capacity.reservedByOtherTasks }
  }

  assert(reservationId) {
    const record = this.get(reservationId)
    if (!record || record.status !== ACTIVE_STATUS) throw new DiskReservationError('NOT_FOUND', `Active disk reservation not found: ${reservationId}`)
    return this.update(record.reservationId, record.reservedBytes)
  }

  release(reservationId, status = 'completed') {
    const id = identifier(reservationId, 'reservationId')
    const record = this.load().get(id)
    if (!record) return null
    if (record.status !== ACTIVE_STATUS) return { ...record }
    const terminalStatus = ['completed', 'failed', 'cancelled', 'interrupted'].includes(status) ? status : 'failed'
    record.status = terminalStatus
    record.reservedBytes = 0
    record.updatedAt = Date.now()
    record.completedAt = record.updatedAt
    this.persist()
    return { ...record }
  }

  get(reservationId) {
    const record = this.load().get(String(reservationId || ''))
    return record ? JSON.parse(JSON.stringify(record)) : null
  }

  snapshot(targetPath) {
    const resolvedPath = path.resolve(String(targetPath || ''))
    const volumeKey = String(this.volumeResolver(resolvedPath) || '')
    const reservations = [...this.load().values()]
      .filter((record) => record.status === ACTIVE_STATUS && record.volumeKey === volumeKey)
      .map((record) => JSON.parse(JSON.stringify(record)))
    return {
      volumeKey,
      totalReservedBytes: reservations.reduce((total, record) => total + Number(record.reservedBytes || 0), 0),
      reservations,
    }
  }
}

module.exports = { DiskReservationLedger, DiskReservationError, defaultVolumeResolver, defaultAvailableBytes }
