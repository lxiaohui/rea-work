const fs = require('fs')
const path = require('path')

const MANAGED_ENV_KEYS = new Set([
  'PYTHONUNBUFFERED',
  'GIT_TERMINAL_PROMPT',
  'NO_PROXY',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
])

function findEnvironmentValue(environment, key) {
  const existingKey = Object.keys(environment).find(
    (candidate) => candidate.toLowerCase() === key.toLowerCase()
  )
  return existingKey ? environment[existingKey] : undefined
}

function expandBatchValue(value, environment, workingDir) {
  return String(value || '')
    .replace(/%~dp0/gi, `${workingDir}${path.sep}`)
    .replace(/%([^%]+)%/g, (match, token) => {
    if (token.toLowerCase() === '~dp0') {
      return `${workingDir}${path.sep}`
    }
    const expanded = findEnvironmentValue(environment, token)
    return expanded === undefined ? match : expanded
    })
}

function parseEnvironmentAssignment(line) {
  const match = line.match(/^\s*(set|setx)\s+(.*)$/i)
  if (!match) return null

  const command = match[1].toLowerCase()
  let assignment = match[2].trim()
  if (assignment.startsWith('"') && assignment.endsWith('"')) {
    assignment = assignment.slice(1, -1)
  }

  const separator = assignment.indexOf('=')
  if (separator <= 0) {
    if (command !== 'setx') return null
    const setxMatch = assignment.match(/^(\S+)\s+(.+)$/)
    if (!setxMatch) return null
    return { key: setxMatch[1], value: setxMatch[2].replace(/^"|"$/g, '') }
  }

  return {
    key: assignment.slice(0, separator).trim(),
    value: assignment.slice(separator + 1),
  }
}

function parseBatEnvironment(batFilePath, baseEnvironment = process.env) {
  const workingDir = path.dirname(batFilePath)
  const environment = { ...baseEnvironment }
  const assignedKeys = new Set()
  const content = fs.readFileSync(batFilePath, 'utf8').replace(/^\uFEFF/, '')

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('::') || /^rem(?:\s|$)/i.test(line)) continue

    const assignment = parseEnvironmentAssignment(line)
    if (!assignment) continue

    environment[assignment.key] = expandBatchValue(
      assignment.value,
      environment,
      workingDir
    )
    assignedKeys.add(assignment.key)
  }

  const parsed = {}
  for (const key of assignedKeys) {
    parsed[key] = environment[key]
  }
  return parsed
}

function mergeBatEnvironment(baseEnvironment, batEnvironment) {
  const merged = { ...baseEnvironment, ...batEnvironment }
  for (const key of Object.keys(merged)) {
    if (!MANAGED_ENV_KEYS.has(key.toUpperCase())) continue
    const baseKey = Object.keys(baseEnvironment).find(
      (candidate) => candidate.toLowerCase() === key.toLowerCase()
    )
    if (baseKey) merged[key] = baseEnvironment[baseKey]
  }
  return merged
}

module.exports = {
  MANAGED_ENV_KEYS,
  parseBatEnvironment,
  mergeBatEnvironment,
}
