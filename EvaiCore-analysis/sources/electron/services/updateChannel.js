const fs = require('fs')
const path = require('path')

const BASE_URL = 'https://eva-1313581156.cos.ap-nanjing.myqcloud.com/Eva%E7%9B%B8%E5%85%B3/client_2026'

function normalizeUpdateChannel(value) {
  return String(value || '').trim().toLowerCase() === 'test' ? 'test' : 'production'
}

function getUpdateEndpoints(options = {}) {
  const resourcesPath = String(options.resourcesPath || process.resourcesPath || '').trim()
  let packagedChannel = ''
  if (resourcesPath) {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(resourcesPath, 'update-channel.json'), 'utf8'))
      packagedChannel = config?.channel
    } catch {
      // Missing config intentionally selects production.
    }
  }
  const channel = normalizeUpdateChannel(packagedChannel || options.envChannel || process.env.EVAI_UPDATE_CHANNEL)
  return {
    channel,
    appBaseUrl: `${BASE_URL}/${channel === 'test' ? 'app_test' : 'app'}`,
    policyUrl: `${BASE_URL}/${channel === 'test' ? 'latest_test.json' : 'latest.json'}`,
  }
}

module.exports = { BASE_URL, normalizeUpdateChannel, getUpdateEndpoints }
