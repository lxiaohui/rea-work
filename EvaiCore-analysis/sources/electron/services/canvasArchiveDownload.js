const path = require('node:path')

/** Keep the renderer's disk-backed Blob alive until Chromium releases the download. */
function downloadCanvasArchive(event, payload, expectedSender, downloadsDirectory) {
  const sender = event.sender
  let origin
  try { origin = new URL(sender.getURL()).origin } catch { return Promise.resolve({ ok: false, error: 'Invalid canvas window' }) }
  if (sender !== expectedSender || event.senderFrame !== sender.mainFrame || typeof payload?.url !== 'string' || !payload.url.startsWith(`blob:${origin}/`) || typeof payload.filename !== 'string') return Promise.resolve({ ok: false, error: 'Invalid canvas archive download' })
  const filename = payload.filename.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 200)
  if (!filename || !filename.toLowerCase().endsWith('.zip')) return Promise.resolve({ ok: false, error: 'Invalid archive filename' })
  return new Promise(resolve => {
    let current, finished = false
    const cleanup = () => {
      sender.session.removeListener('will-download', onDownload)
      sender.removeListener('destroyed', destroyed)
      sender.removeListener('render-process-gone', destroyed)
      sender.removeListener('did-fail-load', failed)
      sender.removeListener('did-start-navigation', navigation)
    }
    const finish = result => { if (!finished) { finished = true; cleanup(); resolve(result) } }
    const destroyed = () => { current?.cancel(); finish({ ok: false, code: 'CANCELLED', error: '归档下载已取消' }) }
    const failed = (_event, _code, description, url) => { if (url === payload.url) { current?.cancel(); finish({ ok: false, code: 'IO', error: String(description || '归档下载失败，请重试') }) } }
    const navigation = (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace && !current) destroyed() }
    const onDownload = (_event, item, contents) => {
      if (contents !== sender || item.getURL() !== payload.url) return
      current = item
      sender.session.removeListener('will-download', onDownload)
      try { item.setSaveDialogOptions({ defaultPath: path.join(downloadsDirectory, filename) }) }
      catch (error) { item.cancel(); finish({ ok: false, code: 'IO', error: String(error?.message || error) }); return }
      item.once('done', (_event, state) => finish(state === 'completed' ? { ok: true } : { ok: false, code: state === 'cancelled' ? 'CANCELLED' : 'IO', error: state === 'cancelled' ? '归档下载已取消' : '归档下载失败，请重试' }))
    }
    sender.session.on('will-download', onDownload)
    sender.once('destroyed', destroyed)
    sender.once('render-process-gone', destroyed)
    sender.on('did-fail-load', failed)
    sender.on('did-start-navigation', navigation)
    try { sender.downloadURL(payload.url) } catch (error) { finish({ ok: false, error: String(error?.message || error) }) }
  })
}
module.exports = { downloadCanvasArchive }
