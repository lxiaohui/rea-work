const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_INTERVAL_MS = 500

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForFile(
  filePath,
  {
    existsSync = require('fs').existsSync,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    intervalMs = DEFAULT_INTERVAL_MS,
  } = {},
) {
  const deadline = Date.now() + Math.max(0, timeoutMs)

  do {
    if (existsSync(filePath)) return true
    if (Date.now() >= deadline) return false
    await delay(Math.max(1, intervalMs))
  } while (true)
}

module.exports = { waitForFile }
