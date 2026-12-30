const TEXT_NOTICE = '\n[Earlier text omitted to fit the compaction request. Full text remains in the local conversation.]\n'
const HISTORY_NOTICE = {
  role: 'developer',
  content: [{ type: 'input_text', text: '[Older history was omitted because the provider rejected the full compaction request. Summarize only the available evidence; do not invent missing details. Full history remains in the local conversation.]' }],
}
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))

function nativeCompactionMetadata(body, headers = {}) {
  // Custom providers compact through the regular Responses endpoint. Use the
  // runtime's explicit request kind, never keywords in user message content.
  try {
    const metadata = headers['x-codex-turn-metadata'] ||
      JSON.parse(body.toString('utf8')).client_metadata?.['x-codex-turn-metadata']
    const parsed = typeof metadata === 'string' ? JSON.parse(metadata) : null
    return parsed?.request_kind === 'compaction' ? parsed : null
  } catch {
    return null
  }
}

function clipText(bytes, budget) {
  // A clipped file URL cannot be opened again. Preserve reference lines whole
  // while reducing their accompanying preview/log text. The caller still
  // bounds fallback attempts and may omit eligible complete old turns.
  const lines = bytes.toString('utf8').split(/\r?\n/)
  const isReference = line => /^(?:file:\/\/\/|Local image: file:\/\/\/|(?:Local path|Path):\s)/.test(line)
  const references = lines.filter(isReference)
  let referencePrefix = ''
  if (references.length) {
    referencePrefix = [...new Set(references)].join('\n') + '\n'
    budget -= Buffer.byteLength(referencePrefix)
    bytes = Buffer.from(lines.filter(line => !isReference(line)).join('\n'))
  }
  const keep = Math.max(0, Math.floor((budget - Buffer.byteLength(TEXT_NOTICE)) / 2))
  // Avoid splitting UTF-8 characters in either retained end.
  let end = keep
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  let start = Math.max(end, bytes.length - keep)
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return referencePrefix + bytes.toString('utf8', 0, end) + TEXT_NOTICE + bytes.toString('utf8', start)
}

function reduceCompactionRequest(body, limit, { signal, preserveLastUserMessages = 1 } = {}) {
  signal?.throwIfAborted()
  if (body.length <= limit) return body
  const request = JSON.parse(body.toString('utf8'))
  if (!Array.isArray(request.input)) return body
  const input = request.input
  const users = input.filter(item => item?.role === 'user')
  // Native history may begin with a user-role environment block before the
  // actual task. Protect the task as well as that initial runtime context.
  const firstTask = users.find(item => {
    const text = typeof item.content === 'string' ? item.content :
      (Array.isArray(item.content) ? item.content.map(part => part?.text || '').join('\n') : '')
    return !/^\s*<environment_context>[\s\S]*<\/environment_context>\s*$/.test(text)
  })
  const latestUsers = new Set(users.slice(-preserveLastUserMessages))
  const protectedItems = new Set(input.filter(item =>
    item === users[0] || item === firstTask || latestUsers.has(item) || ['system', 'developer'].includes(item?.role) ||
    !(['user', 'assistant'].includes(item?.role) || ['function_call', 'function_call_output'].includes(item?.type))))
  let bytes = jsonBytes(request)
  let changed = false

  // Clip verbose historical text, never arguments, instructions, opaque state,
  // or the original/latest user request. Keep both ends of logs and results.
  const fields = []
  for (const item of input) {
    signal?.throwIfAborted()
    if (protectedItems.has(item)) continue
    if (item.type === 'function_call_output') {
      if (typeof item.output === 'string') fields.push([item, 'output', 0])
      else if (Array.isArray(item.output)) for (const part of item.output) {
        if (part?.type === 'input_text' && typeof part.text === 'string') fields.push([part, 'text', 0])
      }
    } else if (['user', 'assistant'].includes(item.role)) {
      const priority = item.role === 'assistant' ? 1 : 2
      if (typeof item.content === 'string') fields.push([item, 'content', priority])
      else if (Array.isArray(item.content)) for (const part of item.content) {
        if (['input_text', 'output_text', 'text'].includes(part?.type) && typeof part.text === 'string') fields.push([part, 'text', priority])
      }
    }
  }
  // Prefer reducing logs over assistant history, and user requirements last.
  // Within each class, keep newer evidence until older evidence is reduced.
  fields.sort((a, b) => a[2] - b[2])
  for (const [owner, key] of fields) {
    signal?.throwIfAborted()
    if (bytes <= limit) break
    const original = Buffer.from(owner[key])
    if (original.length <= 512) continue
    const currentBytes = jsonBytes(owner[key])
    const target = currentBytes - (bytes - limit)
    let low = 512
    let high = original.length - 1
    let best = clipText(original, low)
    // Retain the most head/tail text that fits; count JSON escaping and UTF-8.
    while (low <= high) {
      const budget = Math.floor((low + high) / 2)
      const next = clipText(original, budget)
      if (jsonBytes(next) <= target) {
        best = next
        low = budget + 1
      } else {
        high = budget - 1
      }
    }
    const nextBytes = jsonBytes(best)
    if (nextBytes >= currentBytes) continue
    owner[key] = best
    bytes -= currentBytes - nextBytes
    changed = true
  }

  if (bytes > limit && users.length > 1) {
    // Drop complete older user turns only. A call spanning a turn boundary
    // makes that group ineligible, so reduction cannot create orphan results.
    const groups = new Map()
    const callGroups = new Map()
    let group = -1
    for (const item of input) {
      if (item?.role === 'user') group++
      if (!groups.has(group)) groups.set(group, [])
      groups.get(group).push(item)
      if (item?.call_id) {
        if (!callGroups.has(item.call_id)) callGroups.set(item.call_id, new Set())
        callGroups.get(item.call_id).add(protectedItems.has(item) ? 'protected' : group)
      }
    }
    const omitted = new Set()
    const noticeBytes = jsonBytes(HISTORY_NOTICE) + 1
    for (const [id, items] of groups) {
      signal?.throwIfAborted()
      if (id >= users.length - preserveLastUserMessages || bytes + noticeBytes <= limit) break
      const removable = items.filter(item => !protectedItems.has(item))
      if (removable.some(item => item.call_id && callGroups.get(item.call_id).size !== 1)) continue
      for (const item of removable) {
        omitted.add(item)
        bytes -= jsonBytes(item) + 1
      }
    }
    if (omitted.size) {
      request.input = [HISTORY_NOTICE, ...input.filter(item => !omitted.has(item))]
      changed = true
    }
  }
  signal?.throwIfAborted()
  if (!changed) return body
  const reduced = Buffer.from(JSON.stringify(request))
  return reduced.length < body.length ? reduced : body
}

module.exports = { reduceCompactionRequest, nativeCompactionMetadata }
