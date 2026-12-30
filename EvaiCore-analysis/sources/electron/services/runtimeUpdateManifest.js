const crypto = require('crypto')

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue)
  if (!value || typeof value !== 'object') return value
  return Object.keys(value).sort().reduce((result, key) => {
    result[key] = sortValue(value[key])
    return result
  }, {})
}

function canonicalManifestBytes(manifest) {
  return Buffer.from(JSON.stringify(sortValue(manifest)), 'utf8')
}

function verifyRuntimeManifest({ manifest, signature, publicKey, expectedAppVersion = '' }) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Runtime update manifest is invalid')
  }
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.runtimes)) {
    throw new Error('Runtime update manifest schema is unsupported')
  }
  if (!publicKey) throw new Error('Runtime update public key is unavailable')
  const signatureBytes = Buffer.isBuffer(signature) ? signature : Buffer.from(String(signature || ''), 'base64')
  if (!signatureBytes.length || !crypto.verify(null, canonicalManifestBytes(manifest), publicKey, signatureBytes)) {
    throw new Error('Runtime update manifest signature is invalid')
  }
  if (expectedAppVersion && String(manifest.appVersion || '') !== String(expectedAppVersion)) {
    throw new Error('Runtime update manifest app version does not match the core update')
  }
  return manifest
}

module.exports = {
  canonicalManifestBytes,
  verifyRuntimeManifest,
}
