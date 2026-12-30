const fs = require('fs')
const path = require('path')
const { createHash } = require('crypto')

function canonicalBase(value) {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return ''
    const pathname = url.pathname.replace(/\/+$/, '')
    return url.origin + pathname + (/\/v\d+(?:alpha|beta)?$/i.test(pathname) ? '' : '/v1')
  } catch { return '' }
}

// Python probes once when startup remote configuration arrives. Workers only read its choice.
function createOfficialRouteFallback({ statePath, stateDirectory, primaryBaseUrl, standbyBaseUrl } = {}) {
  const primary = canonicalBase(primaryBaseUrl)
  const standby = canonicalBase(standbyBaseUrl)
  if (!statePath && stateDirectory && primary && standby) {
    const key = createHash('sha256').update(JSON.stringify([primary, standby])).digest('hex')
    statePath = path.join(stateDirectory, key + '.json')
  }
  let useStandby = false

  function readChoice() {
    if (!statePath) return
    try {
      const value = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      if (value.version === 2 && value.primaryBaseUrl === primary && value.standbyBaseUrl === standby && value.useStandby === true) useStandby = true
    } catch { /* Missing/damaged state is equivalent to no saved choice. */ }
  }

  return {
    async select(baseUrl, { signal } = {}) {
      const url = new URL(baseUrl)
      const implicitRoot = url.pathname === '/' && /^https?:\/\/[^/?#]+(?:[?#]|$)/i.test(baseUrl)
      const address = url.origin + (implicitRoot ? '' : url.pathname)
      if (!primary || !standby || primary === standby || url.username || url.password) return baseUrl
      // A standby nested under the primary path must not be mapped a second time.
      if (standby.startsWith(primary + '/') && (address === standby || address.startsWith(standby + '/'))) return baseUrl
      const primaryRoot = primary.replace(/\/v\d+(?:alpha|beta)?$/i, '')
      let suffix
      if (address === primaryRoot || address === primaryRoot + '/') suffix = ''
      else if (address === primary || address.startsWith(primary + '/')) suffix = address.slice(primary.length)
      else return baseUrl
      signal?.throwIfAborted()
      readChoice()
      return useStandby ? standby + suffix + url.search + url.hash : baseUrl
    },
  }
}

module.exports = { createOfficialRouteFallback }
