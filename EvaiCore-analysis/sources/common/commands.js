const COMMAND = {
  // window controls (main)
  WIN_MIN: 'Window minimization',
  WIN_FULLSCREEN: 'Window fullscreen',
  WIN_RESTORE: 'Window restore',
  WIN_CLOSE: 'Window close',
  FORCE_WIN_CLOSE: 'Force window close',
  WIN_ACTIVATE: 'Window activate',

  // config
  GET_CONFIG: 'get global config',
  UPDATE_CONFIG: 'update global config',

  // app/meta
  OS: 'Get OS',
  GET_VERSION: 'get-version',
  GET_APP_INIT_FAILED: 'get-app-init-failed',

  // apps
  UPDATE_APP_STATUS: 'update-app-status',

  // auto update
  CHECK_UPDATE: 'check-update',
  SEND_UPDATE: 'send update',
  UPDATE_PROGRESS: 'update progress',
  DOWNLOAD_SUCCESS: 'download success',
  UPDATE_AVAILABLE: 'update-available',
  UPDATE_NOT_AVAILABLE: 'update-not-available',
  UPDATE_ERROR: 'update-error',

  // logs
  OPEN_LOG_FILE: 'OPEN_LOG_FILE',

  // settings
  GET_AUTO_LAUNCH: 'GET_AUTO_LAUNCH',
  SET_AUTO_LAUNCH: 'SET_AUTO_LAUNCH',
  AUTH_GET_SESSION: 'AUTH_GET_SESSION',
  AUTH_SET_SESSION: 'AUTH_SET_SESSION',
  AUTH_CLEAR_SESSION: 'AUTH_CLEAR_SESSION',

  // system status
  GET_SYSTEM_STATUS: 'get-system-status',
  GET_CPU_LOAD: 'get-cpu-load',
  GET_MEMORY_INFO: 'get-memory-info',
  GET_GPU_INFO: 'get-gpu-info',
  GET_WINDOWS_SYSTEM_STATUS: 'get-windows-system-status',
}

module.exports = COMMAND
