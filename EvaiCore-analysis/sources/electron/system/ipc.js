const { runSystemDiagnostics, checkDiskSpace, checkNetwork, detectNvidiaGpu, checkWritableDirectory, getPlatformInfo, getMemoryInfo, SystemDiagnosticsError } = require('./systemDiagnostics')
const { SystemPerformanceSampler } = require('./systemPerformance')

function createSystemDiagnosticsIpc() {
  const performance = new SystemPerformanceSampler()
  const invoke = async (operation) => {
    try { return { ok: true, data: await operation() } }
    catch (error) {
      const normalized = error instanceof SystemDiagnosticsError ? error : new SystemDiagnosticsError('IO', String(error?.message || error))
      return { ok: false, code: normalized.code || 'IO', error: normalized.message, ...(normalized.details ? { details: normalized.details } : {}) }
    }
  }
  return {
    'system-performance': (_event, payload = {}) => invoke(() => performance.getSnapshot({ detail: payload?.detail === true })),
    'system-diagnostics': (_event, payload = {}) => invoke(() => runSystemDiagnostics(payload || {})),
    'system-disk-space': (_event, payload = {}) => invoke(() => checkDiskSpace(payload.path, payload.requiredBytes || 0)),
    'system-network-check': (_event, payload = {}) => invoke(() => checkNetwork(payload || {})),
    'system-gpu-info': (_event, payload = {}) => invoke(() => detectNvidiaGpu(payload || {})),
    'system-writable-check': (_event, payload = {}) => invoke(() => checkWritableDirectory(payload.path, payload || {})),
    'system-platform-info': (_event, payload = {}) => invoke(() => getPlatformInfo(payload || {})),
    'system-memory-info': (_event, payload = {}) => invoke(() => getMemoryInfo(payload || {})),
  }
}

module.exports = { createSystemDiagnosticsIpc }
