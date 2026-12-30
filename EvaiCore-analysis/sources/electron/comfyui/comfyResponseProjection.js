const { createJsonProjection } = require('../../common/jsonProjection')

const diagnosticFields = new Set(['prompt_id', 'node_id', 'node_type', 'exception_message', 'exception_type', 'traceback', 'timestamp', 'execution_time'])
const outputKinds = new Set(['images', 'gifs', 'videos', 'audios', 'audio', 'text', 'texts'])
const fileFields = new Set(['filename', 'subfolder', 'type', 'width', 'height', 'bytes', 'mimeType', 'format'])
const errorFields = new Set(['error', 'message', 'detail'])

function createComfyResponseProjection(requestName, { nodeTypes, budgetError } = {}) {
  let select
  if (requestName === '/ws') {
    select = path => !path.length || path[0] === 'type' && path.length === 1
      || path[0] === 'data' && (path.length === 1 || path[1] === 'node' && path.length === 2 || diagnosticFields.has(path[1]))
  } else if (requestName === '/object_info' && nodeTypes) {
    const needed = new Set(nodeTypes)
    select = path => !path.length || needed.has(path[0]) && (path.length === 1 || path[1] === 'input')
  } else if (requestName === '/queue') {
    select = path => {
      if (!path.length || errorFields.has(path[0])) return true
      if (!['queue_running', 'queue_pending'].includes(path[0])) return false
      if (path.length <= 2) return true
      return path.length === 3 && [0, 1, 'prompt_id', 'promptId', 'id'].includes(path[2])
    }
  } else if (requestName.startsWith('/history/')) {
    const promptId = decodeURIComponent(requestName.slice('/history/'.length))
    select = path => {
      if (!path.length || errorFields.has(path[0])) return true
      if (path[0] !== promptId) return false
      if (path.length === 1) return true
      if (path[1] === 'status') {
        if (path.length === 2) return true
        if (path[2] === 'completed' || path[2] === 'status_str') return path.length === 3
        if (path[2] !== 'messages') return false
        if (path.length <= 5) return true
        return path[4] === 1 && diagnosticFields.has(path[5])
      }
      if (path[1] !== 'outputs') return false
      if (path.length === 2) return true
      if (!outputKinds.has(path[3])) return false
      if (path.length <= 5) return true
      return ['text', 'texts'].includes(path[3]) ? ['text', 'content'].includes(path[5]) && path.length === 6
        : fileFields.has(path[5]) && path.length === 6
    }
  } else return null
  return createJsonProjection({ select, budgetError })
}

module.exports = { createComfyResponseProjection }
