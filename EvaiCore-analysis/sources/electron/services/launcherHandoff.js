const fs = require('fs')
const path = require('path')

function resolveLauncherPath({ executable, localAppData = process.env.LOCALAPPDATA }) {
  const installDir = path.dirname(String(executable || process.execPath))
  const local = String(localAppData || '').trim()
  const perUserLauncher = local ? path.join(local, 'Evai', 'Launcher', 'EvaiLauncher.exe') : ''
  if (perUserLauncher && fs.existsSync(perUserLauncher)) return perUserLauncher

  // A per-machine installation gives every Windows user the compatibility
  // proxy in the install directory, while its per-user Launcher may not exist.
  const installProxy = path.join(installDir, 'Evai.exe')
  return fs.existsSync(installProxy) ? installProxy : ''
}

function validatePreparedUpdate(value) {
  if (!value || typeof value !== 'object') throw new Error('Prepared update is invalid')
  const installerPath = String(value.installerPath || '').trim()
  const installDir = String(value.installDir || '').trim()
  const corePid = Number(value.corePid)
  const version = String(value.version || '').trim()
  if (!installerPath || !installDir || !Number.isInteger(corePid) || corePid <= 0 || !version) {
    throw new Error('Prepared update is incomplete')
  }
  return { installerPath, installDir, corePid, version }
}

function writePreparedUpdate(statePath, value) {
  const prepared = validatePreparedUpdate(value)
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 })
  const payload = { phase: 'prepared', createdAt: new Date().toISOString(), ...prepared }
  const temporary = `${statePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(temporary, statePath)
  return payload
}

function readPreparedUpdate(statePath) {
  return JSON.parse(fs.readFileSync(statePath, 'utf8'))
}

module.exports = {
  readPreparedUpdate,
  resolveLauncherPath,
  writePreparedUpdate,
}
