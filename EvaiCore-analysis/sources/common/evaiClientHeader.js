const identity = require('./evaiClientHeader.json')

const EVAI_CLIENT_URLS = ['http', 'https', 'ws', 'wss'].map(scheme => `${scheme}://${identity.hostname}/*`)

function evaiClientHeaders(rawUrl, headers = {}) {
  const result = { ...headers }
  try {
    const url = new URL(rawUrl)
    if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && url.hostname === identity.hostname) {
      for (const name of Object.keys(result)) if (name.toLowerCase() === identity.header.toLowerCase()) delete result[name]
      result[identity.header] = identity.value
    }
  } catch { /* Non-network references keep their existing headers. */ }
  return result
}

module.exports = { EVAI_CLIENT_URLS, evaiClientHeaders }
