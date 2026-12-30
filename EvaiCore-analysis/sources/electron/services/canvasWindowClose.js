const { randomUUID } = require('node:crypto')
const controllers = new WeakMap()

/** Native close is distinct from reload/navigation, which also fires beforeunload. */
function attachCanvasWindowClose(window, ipcMain) {
  const contents = window.webContents
  let ready = false, token, confirmed = false
  let drain
  const release = () => {
    if (!drain) return
    const previous = drain; drain = undefined
    if (!previous.confirmed) previous.reject(new Error('页面已变化，更新前保存已取消'))
    if (!contents.isDestroyed()) contents.send('canvas-drain-release')
  }
  const reset = () => { ready = false; token = undefined; confirmed = false; release() }
  const onReady = (event, value) => { if (event.sender === contents) { ready = value === true; if (!ready) { token = undefined; release() } } }
  const onConfirm = (event, value) => {
    if (event.sender !== contents || !ready || !token || value !== token || window.isDestroyed()) return
    token = undefined; confirmed = true; window.close()
  }
  const onClose = event => {
    if (confirmed) { confirmed = false; return }
    if (!ready || contents.isDestroyed()) return
    event.preventDefault()
    token ||= randomUUID()
    contents.send('canvas-close-request', token)
  }
  const onNavigation = (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) reset() }
  const onDrainConfirm = (event, value) => {
    if (event.sender !== contents || !ready || !drain || value?.token !== drain.token) return
    if (value.error) { const pending = drain; drain = undefined; pending.reject(new Error(String(value.error))); if (!contents.isDestroyed()) contents.send('canvas-drain-release'); return }
    drain.confirmed = true; drain.resolve()
  }
  controllers.set(window, {
    request() {
      if (!ready || window.isDestroyed() || contents.isDestroyed()) return Promise.resolve()
      if (drain) return drain.promise
      const next = { token: randomUUID(), confirmed: false }
      next.promise = new Promise((resolve, reject) => { next.resolve = resolve; next.reject = reject })
      drain = next
      contents.send('canvas-drain-request', next.token)
      return next.promise
    },
    release,
  })
  ipcMain.on('canvas-close-ready', onReady)
  ipcMain.on('canvas-close-confirm', onConfirm)
  ipcMain.on('canvas-drain-confirm', onDrainConfirm)
  window.on('close', onClose)
  contents.on('did-start-navigation', onNavigation)
  contents.on('render-process-gone', reset)
  window.once('closed', () => {
    release(); controllers.delete(window)
    ipcMain.removeListener('canvas-close-ready', onReady)
    ipcMain.removeListener('canvas-close-confirm', onConfirm)
    ipcMain.removeListener('canvas-drain-confirm', onDrainConfirm)
    contents.removeListener('did-start-navigation', onNavigation)
    contents.removeListener('render-process-gone', reset)
  })
}
function requestCanvasDrain(window) { return controllers.get(window)?.request() || Promise.resolve() }
function releaseCanvasDrain(window) { controllers.get(window)?.release() }
module.exports = { attachCanvasWindowClose, requestCanvasDrain, releaseCanvasDrain }
