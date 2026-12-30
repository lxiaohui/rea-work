async function respondToServerRequest(service, payload) {
  const { id, processGeneration, threadId, turnId } = payload
  if (!((typeof id === 'number' && Number.isSafeInteger(id)) || (typeof id === 'string' && id.trim()))) {
    throw new Error('Invalid app-server request id.')
  }
  const hasError = typeof payload.error === 'string' && payload.error.length > 0
  const ok = await service.respondServerRequest(id, hasError ? null : payload.result, hasError ? payload.error : null, {
    ...(processGeneration === undefined ? {} : { processGeneration }),
    ...(threadId === undefined ? {} : { threadId }),
    ...(turnId === undefined ? {} : { turnId }),
  })
  return ok ? { ok: true } : {
    ok: false, code: 'SERVER_REQUEST_EXPIRED', error: '这个问题已结束或连接已更新，请等待新的问题。',
  }
}

module.exports = { respondToServerRequest }
