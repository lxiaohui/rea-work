const fs = require('node:fs')
const crypto = require('node:crypto')
const error = (code, message) => Object.assign(new Error(message), { code })

/** Keep staged files invisible until the repository's existing journal commits. */
class CanvasAssetCatalogImports {
  constructor(repository) { this.repository = repository; this.active = new Map() }
  begin(payload = {}) {
    for (const [id, state] of this.active) if (state.cancelled) try { this.abort(id) } catch {}
    if (this.active.size >= 4) throw error('BUSY', '正在保存素材，请等待当前保存完成')
    if (!Array.isArray(payload.files) || !Array.isArray(payload.catalogEntries)) throw error('VALIDATION', 'Asset files and catalog entries are required')
    const keys = new Set()
    for (const file of payload.files) {
      if (!file || typeof file.storageKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/.test(file.storageKey) || !Number.isSafeInteger(file.expectedBytes) || file.expectedBytes < 0 || keys.has(file.storageKey)) throw error('VALIDATION', 'Invalid asset transaction file')
      keys.add(file.storageKey)
    }
    if (payload.single && (payload.files.length !== 1 || payload.catalogEntries.length !== 1 || !payload.catalogEntries[0] || typeof payload.catalogEntries[0] !== 'object' || Array.isArray(payload.catalogEntries[0]))) throw error('VALIDATION', 'Invalid single asset transaction')
    this.repository.imageImports().initialize()
    const transactionId = crypto.randomUUID()
    this.active.set(transactionId, { payload: structuredClone(payload), staged: [], current: undefined })
    return { transactionId }
  }
  state(transactionId) { const state = this.active.get(transactionId); if (!state || state.cancelled) throw error('NOT_FOUND', 'Asset catalog transaction is unavailable'); return state }
  append({ transactionId, index, offset, bytes } = {}) {
    const state = this.state(transactionId), imports = this.repository.imageImports()
    try {
      if (!Number.isSafeInteger(index) || index !== state.staged.length || index >= state.payload.files.length) throw error('CONFLICT', 'Asset transaction file order does not match')
      const file = state.payload.files[index]
      if (!state.current) state.current = imports.begin({ ...file, requireImage: false, replaceExisting: true }).importId
      const result = imports.append({ importId: state.current, offset, bytes })
      const source = imports.state(state.current)
      if (source.size === file.expectedBytes) {
        fs.fsyncSync(source.fd); fs.closeSync(source.fd); source.fd = undefined
        state.staged.push({ file: source.file, storageKey: source.storageKey, size: source.size, sha256: source.digest.digest('hex') })
        imports.active.delete(state.current); state.current = undefined
      }
      return result
    } catch (failure) { try { this.abort(transactionId) } catch (cleanup) { console.error('[CanvasAssetCatalogImport.cleanup]', cleanup) } throw failure }
  }
  commit({ transactionId } = {}) {
    const state = this.state(transactionId)
    let committed = false, failure
    try {
      if (state.current || state.staged.length !== state.payload.files.length) throw error('VERIFY', 'Asset transaction transfer is incomplete')
      const files = state.payload.files.map(file => ({ storageKey: file.storageKey, mimeType: file.mimeType, metadata: file.metadata }))
      const result = state.payload.single
        ? this.repository.writeAssetAndCatalog({ ...files[0], catalogEntry: state.payload.catalogEntries[0] }, state.staged[0])
        : this.repository.writeAssetsAndCatalog({ files, catalogEntries: state.payload.catalogEntries }, state.staged)
      committed = true
      return result
    } catch (error) { failure = error; throw error }
    finally {
      try { this.abort(transactionId) }
      catch (cleanup) { if (committed || failure) console.error('[CanvasAssetCatalogImport.cleanup]', cleanup); else throw cleanup }
    }
  }
  abort(transactionId) {
    const state = this.active.get(transactionId)
    if (state) {
      state.cancelled = true
      let failure
      if (state.current) try { this.repository.imageImports().abort(state.current); state.current = undefined } catch (error) { failure ||= error }
      const remaining = []
      for (const source of state.staged) try { fs.rmSync(source.file, { force: true }) } catch (error) { failure ||= error; remaining.push(source) }
      state.staged = remaining
      if (failure) throw failure
      this.active.delete(transactionId)
    }
    return { aborted: true }
  }
  close() { let failure; for (const transactionId of this.active.keys()) try { this.abort(transactionId) } catch (error) { failure ||= error } if (failure) throw failure }
}
module.exports = { CanvasAssetCatalogImports }
