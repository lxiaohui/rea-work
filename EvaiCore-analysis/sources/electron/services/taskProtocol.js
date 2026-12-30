const TASK_TERMINAL_PHASES = new Set(['completed', 'failed', 'cancelled'])

function statusForPhase(phase) {
  if (phase === 'completed') return 'completed'
  if (phase === 'failed') return 'failed'
  if (phase === 'cancelled') return 'cancelled'
  if (phase === 'queued') return 'queued'
  return 'running'
}

function normalizeProgress(value = {}) {
  const transferredBytes = Math.max(0, Number(value.transferredBytes ?? value.transferred ?? 0) || 0)
  const totalValue = value.totalBytes ?? value.total
  const totalBytes = totalValue == null ? undefined : Math.max(0, Number(totalValue) || 0)
  const percentValue = value.percent == null && totalBytes ? transferredBytes / totalBytes * 100 : value.percent
  const percent = percentValue == null ? undefined : Math.min(100, Math.max(0, Number(percentValue) || 0))
  const bytesPerSecond = value.bytesPerSecond == null ? undefined : Math.max(0, Number(value.bytesPerSecond) || 0)
  return { transferredBytes, totalBytes, percent, bytesPerSecond }
}

function toTaskSnapshot(task = {}) {
  const phase = String(task.phase || 'queued')
  const progress = normalizeProgress(task.progress || task)
  return {
    taskId: String(task.taskId || task.jobId || ''),
    jobId: String(task.jobId || task.taskId || ''),
    kind: String(task.kind || task.operation || 'task'),
    ...(task.operation ? { operation: task.operation } : {}),
    // phase is the source of truth; persisted legacy status may lag behind it.
    status: statusForPhase(phase),
    phase,
    progress,
    transferredBytes: progress.transferredBytes,
    ...(progress.totalBytes === undefined ? {} : { totalBytes: progress.totalBytes }),
    ...(progress.percent === undefined ? {} : { percent: progress.percent }),
    ...(progress.bytesPerSecond === undefined ? {} : { bytesPerSecond: progress.bytesPerSecond }),
    startedAt: Number(task.startedAt || Date.now()),
    updatedAt: Number(task.updatedAt || Date.now()),
    ...(task.errorCode ? { errorCode: task.errorCode } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.message ? { message: task.message } : {}),
    ...(task.failedPhase ? { failedPhase: task.failedPhase } : {}),
    ...(task.errorDetails ? { errorDetails: task.errorDetails } : {}),
    ...(task.result === undefined ? {} : { result: task.result }),
    ...(task.repoId ? { repoId: task.repoId } : {}),
    ...(task.filePath ? { filePath: task.filePath } : {}),
    ...(task.environmentId ? { environmentId: task.environmentId } : {}),
    ...(task.version ? { version: task.version } : {}),
  }
}

function isTerminalTask(task) {
  return TASK_TERMINAL_PHASES.has(String(task?.phase || task?.status || ''))
}

module.exports = { TASK_TERMINAL_PHASES, statusForPhase, normalizeProgress, toTaskSnapshot, isTerminalTask }
