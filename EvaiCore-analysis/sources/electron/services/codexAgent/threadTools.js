const fs = require('node:fs')
const path = require('node:path')

function sameTools(a, b) { return JSON.stringify(a || []) === JSON.stringify(b || []) }
function backupPath(root, threadId) {
  const dir = path.join(root, 'tool-migrations'); fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, `${threadId}-${Date.now()}.jsonl`)
}

/** Keep an existing app-server thread's persisted tool contract in sync after a capability change. */
function syncThreadTools(homeDir, threadId, tools) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) throw new Error('Invalid thread id for tool migration')
  if (!Array.isArray(tools)) throw new Error('Thread tool contracts are not initialized')
  const dbPath = path.join(homeDir, 'state_5.sqlite')
  if (!fs.existsSync(dbPath)) return false
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 1000')
    const thread = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(threadId)
    if (!thread?.rollout_path || !fs.existsSync(thread.rollout_path)) return false
    const rows = db.prepare('SELECT name, description, input_schema, defer_loading, namespace FROM thread_dynamic_tools WHERE thread_id = ? ORDER BY position').all(threadId)
    const current = rows.map(row => ({ type: 'function', name: row.name, description: row.description, inputSchema: JSON.parse(row.input_schema), ...(row.defer_loading ? { deferLoading: true } : {}), ...(row.namespace ? { namespace: row.namespace } : {}) }))
    if (sameTools(current, tools)) return false
    const source = fs.readFileSync(thread.rollout_path, 'utf8')
    const newline = source.includes('\r\n') ? '\r\n' : '\n'
    const split = source.indexOf(newline)
    if (split < 0) return false
    const first = JSON.parse(source.slice(0, split))
    if (first.type !== 'session_meta' || first.payload?.id !== threadId) return false
    first.payload.dynamic_tools = tools
    const temp = `${thread.rollout_path}.tools-${process.pid}-${Date.now()}.tmp`
    const historyPath = path.join(homeDir, 'thread_history_1.sqlite')
    let historyTables = []
    if (fs.existsSync(historyPath)) {
      db.prepare('ATTACH DATABASE ? AS history_cache').run(historyPath)
      const available = new Set(db.prepare("SELECT name FROM history_cache.sqlite_master WHERE type = 'table'").all().map(row => row.name))
      historyTables = ['thread_turns', 'thread_items', 'thread_history_projection_state', 'thread_realtime_items'].filter(table => available.has(table))
    }
    // Acquire the database writer lease before changing either representation.
    // A busy app-server must leave both the rollout and its indexed tools intact.
    db.exec('BEGIN IMMEDIATE')
    let backup, replaced = false
    try {
      // Rewriting session_meta moves all later byte offsets. Let the native
      // runtime rebuild this thread's derived history from the intact rollout.
      // Lock/invalidate the cache before replacing the file, within the same
      // transaction as the tool contract so failures restore both indexes.
      for (const table of historyTables) {
        db.prepare(`DELETE FROM history_cache.${table} WHERE thread_id = ?`).run(threadId)
      }
      backup = backupPath(homeDir, threadId)
      fs.copyFileSync(thread.rollout_path, backup)
      fs.writeFileSync(temp, `${JSON.stringify(first)}${newline}${source.slice(split + newline.length)}`)
      fs.renameSync(temp, thread.rollout_path)
      replaced = true
      db.prepare('DELETE FROM thread_dynamic_tools WHERE thread_id = ?').run(threadId)
      const insert = db.prepare('INSERT INTO thread_dynamic_tools(thread_id, position, name, description, input_schema, defer_loading, namespace) VALUES (?, ?, ?, ?, ?, ?, ?)')
      tools.forEach((tool, index) => insert.run(threadId, index, tool.name, tool.description || '', JSON.stringify(tool.inputSchema || {}), tool.deferLoading ? 1 : 0, tool.namespace || null))
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      if (replaced) fs.copyFileSync(backup, thread.rollout_path)
      throw error
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp) }
    return true
  } finally { db.close() }
}

module.exports = { syncThreadTools }
