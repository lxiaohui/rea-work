const fs = require('fs')
const path = require('path')
const { app, Menu, Tray, nativeImage } = require('electron')
const { getMainWindow } = require('./main-window')

let tray = null
let quittingViaTray = false

const isWindows = () => process.platform === 'win32'

const resolveTrayIconPath = () => {
  const candidates = [
    // packaged (best effort; depends on how resources are bundled)
    path.join(process.resourcesPath, 'assets', 'icons', 'logo.png'),
    // dev / repo layout
    path.join(__dirname, '../assets/icons/logo.png'),
  ]

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p
    } catch {
      // ignore
    }
  }
  return null
}

const ensureTray = () => {
  if (!isWindows()) return null
  if (tray) return tray

  const iconPath = resolveTrayIconPath()
  const icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty()

  tray = new Tray(icon)
  tray.setToolTip('Evai 算界')

  const show = () => {
    const win = getMainWindow()
    if (!win || win.isDestroyed()) return
    showFromTray(win)
  }

  tray.on('click', show)

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示 Evai 算界', click: show },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          quittingViaTray = true
          app.quit()
        },
      },
    ])
  )

  return tray
}

const hideToTray = (win) => {
  if (!isWindows() || !win || win.isDestroyed()) return
  ensureTray()
  win.hide()
  try {
    win.setSkipTaskbar(true)
  } catch {
    // ignore
  }
}

const showFromTray = (win) => {
  if (!isWindows() || !win || win.isDestroyed()) return
  try {
    win.setSkipTaskbar(false)
  } catch {
    // ignore
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

const destroyTray = () => {
  if (tray) {
    try {
      tray.destroy()
    } catch {
      // ignore
    }
    tray = null
  }
}

const isQuittingViaTray = () => quittingViaTray

module.exports = {
  ensureTray,
  hideToTray,
  showFromTray,
  destroyTray,
  isQuittingViaTray,
}

