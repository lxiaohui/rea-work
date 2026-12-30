const path = require('path')
const fs = require('fs')

function configureAppBranding(app) {
  if (app.isPackaged) {
    // The display name must not move existing canvases, settings or login sessions.
    const legacyUserData = path.join(app.getPath('appData'), 'Evai')
    fs.mkdirSync(legacyUserData, { recursive: true })
    app.setPath('userData', legacyUserData)
    app.setPath('sessionData', legacyUserData)
  }
  // Electron's internal name also identifies the updater cache. The OS display
  // name comes from electron-builder's productName and executable resources.
  if (app.isPackaged) app.setName('Evai')
}

module.exports = { configureAppBranding }
