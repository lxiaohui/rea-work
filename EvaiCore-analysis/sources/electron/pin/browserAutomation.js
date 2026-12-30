const { BrowserWindow } = require('electron')
const { randomUUID } = require('crypto')
const logit = require('./log')

class BrowserAutomation {
  constructor() {
    this.win = null
    this.setupWindow()
  }

  setupWindow(options) {
    this.win = new BrowserWindow({
      show: false,
      width: (options && options.width) || 1024,
      height: (options && options.height) || 768,
      webPreferences: {
        // Each bootstrap owns its headers/cookies without replacing the main
        // session's local API authentication hook (including concurrent runs).
        partition: `evai-pin-${randomUUID()}`,
        nodeIntegration: false,
        contextIsolation: true,
        javascript: true,
      },
    })
  }

  async getCookies(options) {
    try {
      if (!this.win) {
        this.setupWindow({ width: options.width, height: options.height })
      }

      // Match the main session's network policy after isolating this window.
      await this.win.webContents.session.setProxy({ mode: 'direct' })

      if (options.extraHeaders || options.userAgent) {
        await this.win.webContents.session.webRequest.onBeforeSendHeaders(
          { urls: ['*://*/*'] },
          (details, callback) => {
            const headers = { ...details.requestHeaders }
            if (options.userAgent) {
              headers['User-Agent'] = options.userAgent
            }
            if (options.extraHeaders) {
              Object.assign(headers, options.extraHeaders)
            }
            callback({ requestHeaders: headers })
          }
        )
      }

      await this.win.loadURL(options.url)

      if (options.waitForSelector) {
        await this.waitForElement(options.waitForSelector, options.timeout || 5000)
      } else {
        await new Promise((resolve) => setTimeout(resolve, options.timeout || 5000))
      }

      const cookies = await this.win.webContents.session.cookies.get({
        url: options.url,
      })
      logit(`Pin cookies fetched: ${cookies.length}`)

      return cookies
    } catch (error) {
      logit('Pin cookies fetch failed:', error)
      return []
    } finally {
      this.cleanup()
    }
  }

  async waitForElement(selector, timeout) {
    try {
      return await Promise.race([
        new Promise(async (resolve) => {
          const checkElement = async () => {
            const exists = await this.win.webContents.executeJavaScript(
              `!!document.querySelector('${selector}')`
            )
            if (exists) {
              resolve(true)
            } else {
              setTimeout(checkElement, 100)
            }
          }
          await checkElement()
        }),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`Waited for selector "${selector}" timed out`)),
            timeout
          )
        ),
      ])
    } catch (error) {
      logit(`Wait for selector failed: ${error}`)
      return false
    }
  }

  cleanup() {
    if (this.win) {
      this.win.destroy()
      this.win = null
    }
  }
}

module.exports = { BrowserAutomation }
