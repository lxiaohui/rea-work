const sevenZip = require('7zip-min')

// Normal packaged launches and installer workers may not have app.asar in argv.
// Resolve from the binary path itself: spawn cannot execute a file inside ASAR.
const { binaryPath } = sevenZip.getConfig()
sevenZip.config({
  binaryPath: binaryPath.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2'),
})

module.exports = sevenZip
