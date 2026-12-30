const os = require('os')
const path = require('path')
const { execFile: nodeExecFile } = require('child_process')
const { promisify } = require('util')
const { getMemoryInfo } = require('./systemDiagnostics')

const execFile = promisify(nodeExecFile)
const PROCESS_OPTIONS = { timeout: 2500, windowsHide: true, maxBuffer: 64 * 1024, encoding: 'utf8' }
const GPU_ARGS = ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits']

function finiteReading(value, max = Infinity) {
  if (value === null || value === undefined || String(value).trim() === '') return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 && number <= max ? number : null
}

function parseGpuMetrics(output) {
  return String(output || '').split(/\r?\n/).flatMap((line) => {
    const fields = line.split(',').map((field) => field.trim())
    if (fields.length !== 6 || !/^\d+$/.test(fields[0]) || !fields[1]) return []
    const used = finiteReading(fields[3])
    const total = finiteReading(fields[4])
    return [{
      id: fields[0], name: fields[1], usagePercent: finiteReading(fields[2], 100),
      memoryUsedBytes: used === null ? null : used * 1024 * 1024,
      memoryTotalBytes: total === null ? null : total * 1024 * 1024,
      temperatureC: finiteReading(fields[5], 150),
    }]
  })
}

// Windows does not expose a reliable CPU die temperature in its standard ACPI
// thermal zones. Only use actual CPU sensors from an installed sensor provider.
const CPU_TEMPERATURE_SCRIPT = `
$ErrorActionPreference = 'Stop'
foreach ($ns in @('root/LibreHardwareMonitor', 'root/OpenHardwareMonitor')) {
  try {
    $sensors = @(Get-CimInstance -Namespace $ns -ClassName Sensor -Filter "SensorType='Temperature'" -OperationTimeoutSec 1 |
      Where-Object { $_.Identifier -match '(intelcpu|amdcpu|/cpu/)' -and $_.Value -gt 0 -and $_.Value -lt 150 })
    $package = @($sensors | Where-Object { $_.Name -match '(Package|Tctl|Tdie)' })
    if ($package.Count -gt 0) { $sensors = $package }
    if ($sensors.Count -gt 0) { ($sensors | Measure-Object -Property Value -Maximum).Maximum; break }
  } catch {}
}`

async function readCpuTemperature() {
  if (process.platform !== 'win32') return null
  const command = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await execFile(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CPU_TEMPERATURE_SCRIPT], PROCESS_OPTIONS)
  return finiteReading(String(stdout).trim(), 150)
}

function cachedSensor(read, { interval, retryInterval, empty, available }, now) {
  let value = empty
  let checkedAt = null
  let nextReadAt = 0
  let pending = null
  return {
    get value() { return value },
    get checkedAt() { return checkedAt },
    refresh() {
      if (pending) return pending
      if (now() < nextReadAt) return Promise.resolve()
      pending = Promise.resolve().then(read).then((result) => { value = result }, () => { value = empty }).finally(() => {
        checkedAt = now()
        nextReadAt = checkedAt + (available(value) ? interval : retryInterval)
        pending = null
      })
      return pending
    },
  }
}

class SystemPerformanceSampler {
  constructor(options = {}) {
    this.os = options.os || os
    this.now = options.now || Date.now
    this.execFile = options.execFile || execFile
    this.previousCpu = null
    this.basic = null
    this.gpu = cachedSensor(async () => {
      const { stdout } = await this.execFile('nvidia-smi', GPU_ARGS, PROCESS_OPTIONS)
      return parseGpuMetrics(stdout)
    }, { interval: 2000, retryInterval: 60000, empty: [], available: (value) => value.length > 0 }, this.now)
    this.temperature = cachedSensor(async () => finiteReading(await (options.readCpuTemperature || readCpuTemperature)(), 150), {
      interval: 30000, retryInterval: 300000, empty: null, available: (value) => value !== null,
    }, this.now)
  }

  sampleBasic() {
    const now = this.now()
    if (this.basic && now - this.basic.sampledAt < 1000) return this.basic
    const cpus = this.os.cpus()
    const counters = cpus.reduce((sum, cpu) => ({
      idle: sum.idle + cpu.times.idle,
      total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0),
    }), { idle: 0, total: 0 })
    const previous = this.previousCpu
    const delta = previous ? counters.total - previous.total : 0
    const comparable = previous && cpus.length === previous.count && now - previous.at <= 20000 && delta > 0
    const usagePercent = comparable ? Math.round(Math.max(0, Math.min(100, (1 - (counters.idle - previous.idle) / delta) * 100))) : null
    this.previousCpu = { ...counters, count: cpus.length, at: now }
    const memory = getMemoryInfo({ totalBytes: this.os.totalmem(), freeBytes: this.os.freemem() })
    this.basic = {
      sampledAt: now,
      cpu: { name: cpus[0]?.model || 'CPU', logicalCores: cpus.length, usagePercent },
      memory: { totalBytes: memory.totalBytes, usedBytes: memory.usedBytes, usagePercent: memory.totalBytes > 0 ? Math.round(memory.usedBytes / memory.totalBytes * 100) : null },
    }
    return this.basic
  }

  async getSnapshot({ detail = false } = {}) {
    this.sampleBasic()
    if (detail) await Promise.all([this.gpu.refresh(), this.temperature.refresh()])
    const basic = this.sampleBasic()
    return {
      ...basic,
      cpu: { ...basic.cpu, temperatureC: this.temperature.value, temperatureSampledAt: this.temperature.checkedAt },
      gpus: this.gpu.value,
      gpuStatus: this.gpu.checkedAt === null ? 'idle' : this.gpu.value.length ? 'available' : 'unavailable',
      gpuSampledAt: this.gpu.checkedAt,
    }
  }
}

module.exports = { SystemPerformanceSampler, parseGpuMetrics }
