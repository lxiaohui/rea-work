const definitions = {
  '.mp4': ['video/mp4'], '.webm': ['video/webm'], '.mov': ['video/quicktime'], '.mkv': ['video/x-matroska'], '.avi': ['video/x-msvideo'], '.m4v': ['video/x-m4v', 'video/mp4'], '.ogv': ['video/ogg'],
  '.wav': ['audio/wav', 'audio/x-wav', 'audio/wave'], '.mp3': ['audio/mpeg'], '.ogg': ['audio/ogg'], '.flac': ['audio/flac', 'audio/x-flac'], '.m4a': ['audio/mp4', 'audio/x-m4a'], '.aac': ['audio/aac'],
  '.png': ['image/png'], '.jpg': ['image/jpeg'], '.jpeg': ['image/jpeg'], '.webp': ['image/webp'], '.gif': ['image/gif'],
}
const limitByKind = { image: 25 * 1024 * 1024, audio: 50 * 1024 * 1024, video: 200 * 1024 * 1024 }

function workflowParameterUploadKind(parameter, agent) {
  const role = agent?.parameterRoles?.[parameter.id]
  return parameter.upload || (role === 'reference_video' ? 'video' : role === 'reference_audio' ? 'audio' : undefined)
}

function workflowInputFilenameSafe(value) {
  return typeof value === 'string' && Boolean(value) && !/[\\\u0000-\u001f:]/.test(value) && !value.startsWith('/') && value.split('/').every(part => part && part !== '.' && part !== '..')
}

function workflowMediaInputDescriptor(filename, mimeType, role) {
  if (!workflowInputFilenameSafe(filename) || filename.includes('/')) throw new Error('输入素材文件名无效')
  let extension = /\.[^.]+$/.exec(filename)?.[0].toLowerCase()
  const mime = String(mimeType || '').split(';', 1)[0].trim().toLowerCase()
  if (!extension && mime && mime !== 'application/octet-stream') extension = Object.keys(definitions).find(key => definitions[key].includes(mime))
  const allowed = definitions[extension]
  if (!allowed || mime && mime !== 'application/octet-stream' && !allowed.includes(mime)) throw new Error('输入素材的文件扩展名与媒体类型不匹配或不受支持')
  const selected = mime && mime !== 'application/octet-stream' ? mime : allowed[0]
  const kind = selected.split('/', 1)[0]
  if (role && kind !== (role === 'reference_video' ? 'video' : role === 'reference_audio' ? 'audio' : 'image')) throw new Error('输入素材与配置的参数用途不匹配')
  return { extension, mimeType: selected, kind, maxBytes: limitByKind[kind] }
}

module.exports = { workflowMediaInputDescriptor, workflowInputFilenameSafe, workflowParameterUploadKind }
