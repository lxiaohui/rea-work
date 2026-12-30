/** Shared paths for persistent Electron runtime data. */

const path = require('path')
const fs = require('fs')

function tryGetElectronApp() {
  try {
    // eslint-disable-next-line import/no-extraneous-dependencies
    const { app } = require('electron')
    return app
  } catch {
    return null
  }
}

function getUserDataDir() {
  // 优先使用显式覆盖（用于自定义目录/调试）
  if (process.env.USER_DATA_DIR) return process.env.USER_DATA_DIR
  const electronApp = tryGetElectronApp()
  if (electronApp) return electronApp.getPath('userData')
  // 非 Electron 环境（例如本地脚本测试）时的兜底目录
  return path.join(process.cwd(), '.user_data')
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
  return dirPath
}

function getRuntimeRoot(userDataDir = getUserDataDir()) {
  return ensureDir(path.join(userDataDir, 'runtime'))
}

function getLogsDir(userDataDir) {
  return ensureDir(path.join(getRuntimeRoot(userDataDir), 'logs'))
}

module.exports = {
  getUserDataDir,
  getRuntimeRoot,
  getLogsDir,
}
