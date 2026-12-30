const path = require('path')

function resolveBundledRuntime({ resourcesPath, platform }) {
  const serverDir = path.join(resourcesPath, 'server', 'dist', 'main')
  return {
    uiDir: path.join(resourcesPath, 'react', 'dist'),
    serverDir,
    serverExe: path.join(serverDir, platform === 'win32' ? 'main.exe' : 'main'),
  }
}

module.exports = { resolveBundledRuntime }
