const { app, ipcMain } = require('electron')
const { PIN_COMMANDS } = require('../../common/pin-commands')
const PinStore = require('./pinStore')
const { BrowserAutomation } = require('./browserAutomation')
const logit = require('./log')

let bootstrapCookiesPromise = null

const runBrowserApplication = async (appPath, appId) => {
  try {
    await app.whenReady()
    logit(`Start pin browser session: ${appId}`)
    logit(`Pin app path: ${appPath}`)

    const browser = new BrowserAutomation()
    const cookies = await browser.getCookies({
      url: 'https://interior.znzmo.com/pin',
      timeout: 10000,
      waitForSelector: '.ReactVirtualized__Masonry',
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      extraHeaders: {
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        Pragma: 'no-cache',
        'Sec-Ch-Ua': '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
      },
    })

    if (!cookies || cookies.length === 0) return false

    PinStore.getInstance().saveCookies(cookies)

    return true
  } catch (error) {
    logit('Run pin browser session failed:', error)
    return false
  }
}

const registerPinCommands = () => {
  logit('registerPinCommands mounted')
  const getPinStore = () => PinStore.getInstance()
  const ensurePinCookies = async () => {
    await app.whenReady()
    const pinStore = getPinStore()
    if (pinStore.hasValidCookies()) return true
    if (!bootstrapCookiesPromise) {
      bootstrapCookiesPromise = runBrowserApplication('', 'evai-pin', []).finally(
        () => {
          bootstrapCookiesPromise = null
        }
      )
    }
    const ok = await bootstrapCookiesPromise
    if (!ok) {
      logit('Pin cookies not ready')
    }
    return ok
  }

  ipcMain.handle(
    PIN_COMMANDS.RUN_BROWSER_APPLICATION,
    async (_, params = {}) => {
      const appPath = params?.appPath ?? ''
      const appId = params?.appId ?? 'evai-pin'
      return await runBrowserApplication(appPath, appId)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.HOME_IMAGES,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { page = 1, pageSize = 18 } = params
      logit(`Pin home images: page=${page}, pageSize=${pageSize}`)
      return await getPinStore().getHomeImages(page, pageSize)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.SEARCH_IMAGES,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { keyword, page, pageSize, filters } = params
      logit(
        `Pin search images: keyword=${keyword}, page=${page}, pageSize=${pageSize}`
      )
      return await getPinStore().searchImages(keyword, page, pageSize, filters)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.GET_RELATED_CASE,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { insId } = params
      logit(`Pin related case: insId=${insId}`)
      return await getPinStore().getRelatedCase(insId)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.GET_DETAIL,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { insId } = params
      logit(`Pin detail: insId=${insId}`)
      return await getPinStore().getDetail(insId)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.GET_IMAGE_COLLECTION,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { insId } = params
      logit(`Pin collection info: insId=${insId}`)
      return await getPinStore().getImageCollection(insId)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.GET_IMAGE_COLLECTION_CONTENT,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { collId, page = 1, pageSize = 40 } = params
      logit(
        `Pin collection content: collId=${collId}, page=${page}, pageSize=${pageSize}`
      )
      return await getPinStore().getCollectionContent(collId, page, pageSize)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.GET_RECOMMEND_WORDS,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { keyword } = params
      logit(`Pin recommend words: keyword=${keyword}`)
      return await getPinStore().getRecommendWords(keyword)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.GET_RECOMMEND_TAGS,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { insId } = params
      logit(`Pin recommend tags: insId=${insId}`)
      return await getPinStore().getRecommendTags(insId)
    }
  )

  ipcMain.handle(
    PIN_COMMANDS.GET_RECOMMEND_IMAGES,
    async (_, params = {}) => {
      await ensurePinCookies()
      const { insId, page, pageSize } = params
      logit(
        `Pin recommend images: insId=${insId}, page=${page}, pageSize=${pageSize}`
      )
      return await getPinStore().getRecommendImages(insId, page, pageSize)
    }
  )

  ipcMain.handle(PIN_COMMANDS.CHECK_COOKIE_STATUS, () => {
    const hasValid = getPinStore().hasValidCookies()
    return hasValid
  })

  ipcMain.handle(PIN_COMMANDS.CLEAR_COOKIES, () => {
    logit('Pin cookies cleared')
    getPinStore().clearCookies()
  })

  ipcMain.handle(PIN_COMMANDS.REGENERATE_DEVICE_INFO, () => {
    logit('Pin device info regenerated')
    getPinStore().regenerateDeviceInfo()
  })
}

module.exports = { registerPinCommands }
