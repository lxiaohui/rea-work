const log = require('electron-log')
const { join, dirname } = require('path')
const fs = require('fs')
const { app } = require('electron')
const isDev = require('electron-is-dev')
const { config } = require('../config')

const getLogsPath = () => {
  // 说明：
  // - electron-is-dev 在某些场景（例如直接运行 win-unpacked）可能误判为 dev，
  //   导致日志路径落到 `app.asar/resources/logs`（asar 内不可写），从而启动时一直报错。
  // - 这里以 `app.isPackaged` 为准：打包后日志统一写到可写的 userData 目录。
  if (app.isPackaged) {
    const userDataDir = process.env.USER_DATA_DIR || app.getPath('userData')
    return join(userDataDir, 'logs')
  }

  const appRootDir = app.getAppPath()
  return isDev ? join(appRootDir, 'resources', 'logs') : join(dirname(appRootDir), 'logs')
}

const logsPath = getLogsPath()

if (!fs.existsSync(logsPath)) {
  try {
    fs.mkdirSync(logsPath, { recursive: true })
  } catch (error) {
    config.appInitFailed = true
  }
}

log.transports.file.resolvePathFn = () => join(logsPath, `${config.name}.log`)
log.transports.file.maxSize = 10 * 1024 * 1024
log.transports.file.format = '[{y}-{m}-{d} {h}:{i}:{s}] [{level}] {text}'

const logit = (...args) => {
  log.log(...args)
  // Keep console output for quick debugging in dev.
  console.log(...args)
}

module.exports = logit
