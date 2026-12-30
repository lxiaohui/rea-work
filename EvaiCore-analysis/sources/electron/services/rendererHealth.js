const fs = require('fs')
const path = require('path')
const os = require('os')

/** Main-process diagnostics and a native recovery prompt survive a dead renderer. */
function attachRendererHealth({ app, window, dialog, userDataDir, logger = console, canRecover = () => true }) {
  const contents = window.webContents
  const filePath = path.join(userDataDir, 'logs', 'renderer-health.jsonl')
  let disposed = false
  let quitting = false
  let recoveryPending = false
  let previousSample

  const sample = () => {
    try {
      return {
        ts: new Date().toISOString(),
        // Electron reports process memory in KiB; keep the native field names.
        processes: app.getAppMetrics().slice(0, 100).map(item => ({
          pid: item.pid, type: item.type,
          memory: item.memory && {
            workingSetSize: item.memory.workingSetSize,
            peakWorkingSetSize: item.memory.peakWorkingSetSize,
            privateBytes: item.memory.privateBytes,
          },
        })),
        system: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
        mainProcess: process.memoryUsage(),
      }
    } catch { return undefined }
  }
  const record = (kind, details = {}) => {
    try {
      const row = {
        ts: new Date().toISOString(), kind, webContentsId: contents.id,
        reason: details.reason, exitCode: details.exitCode, processType: details.type,
        previousSample, currentSample: sample(),
        gpuFeatures: app.getGPUFeatureStatus?.(),
      }
      const line = `${JSON.stringify(row)}\n`
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      if (fs.existsSync(filePath) && fs.statSync(filePath).size + Buffer.byteLength(line) > 5 * 1024 * 1024) {
        fs.rmSync(`${filePath}.1`, { force: true })
        fs.renameSync(filePath, `${filePath}.1`)
      }
      fs.appendFileSync(filePath, line, 'utf8')
    } catch (error) { logger.error('[renderer-health] Could not persist diagnostics:', error) }
  }

  previousSample = sample()
  const timer = setInterval(() => { previousSample = sample() || previousSample }, 30_000)
  timer.unref?.()
  const alive = () => !disposed && !quitting && !window.isDestroyed() && !contents.isDestroyed() && canRecover()
  const onGone = (_event, details) => {
    record('render-process-gone', details)
    if (details.reason === 'clean-exit' || recoveryPending || !alive()) return
    recoveryPending = true
    void (async () => {
      try {
        const { response } = await dialog.showMessageBox(window, {
          type: 'error', title: '页面显示异常', message: '软件页面意外停止了',
          detail: '可以重新加载页面，恢复已保存的画布。最近未保存的操作可能无法恢复。',
          buttons: ['重新加载', '暂不处理'], defaultId: 0, cancelId: 1, noLink: true,
        })
        if (response === 0 && alive()) {
          record('recovery-reload')
          contents.reload()
        }
      } catch (error) {
        logger.error('[renderer-health] Recovery failed:', error)
        record('recovery-failed')
      } finally { recoveryPending = false }
    })()
  }
  const onChildGone = (_event, details) => record('child-process-gone', details)
  const onUnresponsive = () => record('unresponsive')
  const onResponsive = () => record('responsive')
  const onBeforeQuit = () => { quitting = true; clearInterval(timer) }
  const dispose = () => {
    if (disposed) return
    disposed = true
    clearInterval(timer)
    contents.removeListener('render-process-gone', onGone)
    contents.removeListener('unresponsive', onUnresponsive)
    contents.removeListener('responsive', onResponsive)
    app.removeListener('child-process-gone', onChildGone)
    app.removeListener('will-quit', onBeforeQuit)
    window.removeListener('closed', dispose)
  }
  contents.on('render-process-gone', onGone)
  contents.on('unresponsive', onUnresponsive)
  contents.on('responsive', onResponsive)
  app.on('child-process-gone', onChildGone)
  app.on('will-quit', onBeforeQuit)
  window.once('closed', dispose)
  return dispose
}
module.exports = { attachRendererHealth }
