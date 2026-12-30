const fs = require('fs')
const got = require('got')

function parseVersion(value) {
  const match = String(value || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return 0
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

function normalizeAppVersionPolicy(value) {
  if (!value || typeof value !== 'object') return null
  return {
    channel: String(value.channel || 'stable'),
    minAppVersion: String(value.minAppVersion || '').trim() || null,
    notes: String(value.notes || ''),
    publishedAt: value.publishedAt ? String(value.publishedAt) : null,
  }
}

async function fetchAppVersionPolicy(manifestUrl) {
  let raw
  if (manifestUrl.startsWith('file://')) {
    raw = fs.readFileSync(manifestUrl.replace('file://', ''), 'utf-8')
  } else if (!/^https?:\/\//i.test(manifestUrl)) {
    raw = fs.readFileSync(manifestUrl, 'utf-8')
  } else {
    const response = await got(manifestUrl, {
      timeout: { request: 15000 },
      retry: { limit: 2 },
      responseType: 'text',
      headers: { accept: 'application/json' },
    })
    raw = String(response.body || '')
  }

  return JSON.parse(String(raw).replace(/^\uFEFF/, ''))
}

async function checkAppVersionPolicy({ manifestUrl, currentVersion, fetchManifest }) {
  const url = String(manifestUrl || '').trim()
  if (!url) return { ok: false, error: 'Missing manifestUrl' }

  const raw = await (fetchManifest || fetchAppVersionPolicy)(url)
  const manifest = normalizeAppVersionPolicy(raw)
  if (!manifest) return { ok: false, error: 'Invalid app version policy' }

  const minAppVersionOk =
    !manifest.minAppVersion || compareVersions(currentVersion, manifest.minAppVersion) >= 0

  return {
    ok: true,
    currentVersion,
    manifest,
    minAppVersionOk,
    reason: minAppVersionOk ? null : 'min_app_version',
    updateAvailable: false,
    eligible: false,
  }
}

module.exports = {
  checkAppVersionPolicy,
  compareVersions,
  fetchAppVersionPolicy,
  normalizeAppVersionPolicy,
}
