function normalizeRuntimeVersion(version) {
  const value = String(version || '').trim()
  if (!value || /[\u0000-\u001f]/.test(value)) {
    throw new Error(`Invalid managed runtime version: ${value || 'unknown'}`)
  }
  return value
}

function isSafeWindowsSegment(value) {
  return /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value) &&
    value !== '.' && value !== '..' &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
}

function encodeRuntimeVersion(version) {
  const value = normalizeRuntimeVersion(version)
  if (isSafeWindowsSegment(value)) return value
  return `v-${Buffer.from(value, 'utf8').toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')}`
}

function runtimeArchiveFileName(id, version) {
  const runtimeId = String(id || '').trim()
  if (!/^[a-z0-9-]+$/i.test(runtimeId)) throw new Error(`Invalid managed runtime: ${runtimeId || 'unknown'}`)
  return `${runtimeId}-${encodeRuntimeVersion(version)}.zip`
}

module.exports = {
  normalizeRuntimeVersion,
  encodeRuntimeVersion,
  runtimeArchiveFileName,
}
