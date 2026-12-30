let mainWindow

const setMainWindow = (window) => {
  mainWindow = window
}

const getMainWindow = () => mainWindow

module.exports = {
  setMainWindow,
  getMainWindow,
}
