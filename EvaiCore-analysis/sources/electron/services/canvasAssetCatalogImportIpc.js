/** A renderer reload must not retain invisible multi-gigabyte staging files. */
function createAssetCatalogImportIpc(invoke) {
  const owners = new WeakMap(), sessions = new Map()
  const unavailable = () => ({ ok: false, code: 'NOT_FOUND', error: 'Asset catalog transaction is unavailable' })
  function detach(owner) {
    owner.sender.removeListener('destroyed', owner.cancel)
    owner.sender.removeListener('render-process-gone', owner.cancel)
    owner.sender.removeListener('did-start-navigation', owner.navigate)
    if (owners.get(owner.sender) === owner) owners.delete(owner.sender)
  }
  function idle(owner) { if (!owner.pending && !owner.ids.size) detach(owner) }
  function forget(id) { const owner = sessions.get(id); if (owner) { sessions.delete(id); owner.ids.delete(id); idle(owner) } }
  function abort(id) { return invoke(repo => repo.abortAssetCatalogImport(id)).catch(() => undefined) }
  function getOwner(sender) {
    let owner = owners.get(sender)
    if (owner) return owner
    owner = { sender, pending: 0, ids: new Set(), cancelled: false }
    owner.cancel = () => {
      owner.cancelled = true; detach(owner)
      for (const id of [...owner.ids]) { forget(id); void abort(id) }
    }
    owner.navigate = (_event, _url, inPlace, mainFrame) => { if (!inPlace && mainFrame) owner.cancel() }
    sender.once('destroyed', owner.cancel)
    sender.once('render-process-gone', owner.cancel)
    sender.on('did-start-navigation', owner.navigate)
    owners.set(sender, owner)
    return owner
  }
  const owned = (event, id) => { const owner = sessions.get(id); return owner && owner.sender === event.sender && !owner.cancelled }
  return {
    'canvas-asset-catalog-import-begin': async (event, payload) => {
      const owner = getOwner(event.sender); owner.pending++
      try {
        const result = await invoke(repo => repo.beginAssetCatalogImport(payload || {}))
        const id = result.ok && result.data?.transactionId
        if (id) {
          if (owner.cancelled || event.sender.isDestroyed?.()) { await abort(id); return { ok: false, code: 'CANCELLED', error: 'Asset save was cancelled' } }
          owner.ids.add(id); sessions.set(id, owner)
        }
        return result
      } finally { owner.pending--; idle(owner) }
    },
    'canvas-asset-catalog-import-append': async (event, payload = {}) => {
      if (!owned(event, payload.transactionId)) return unavailable()
      const result = await invoke(repo => repo.appendAssetCatalogImport(payload))
      if (!result.ok) { await abort(payload.transactionId); forget(payload.transactionId) }
      return result
    },
    'canvas-asset-catalog-import-commit': async (event, payload = {}) => {
      if (!owned(event, payload.transactionId)) return unavailable()
      try {
        const result = await invoke(repo => repo.commitAssetCatalogImport(payload))
        if (!result.ok) await abort(payload.transactionId)
        return result
      } catch (error) { await abort(payload.transactionId); throw error }
      finally { forget(payload.transactionId) }
    },
    'canvas-asset-catalog-import-abort': async (event, id) => {
      if (!owned(event, id)) return unavailable()
      try { return await abort(id) }
      finally { forget(id) }
    },
  }
}
module.exports = { createAssetCatalogImportIpc }
