const ElectronStore = require('electron-store')
const Store = ElectronStore.default || ElectronStore
const { v4: uuidv4 } = require('uuid')
const logit = require('./log')

const readJson = async (response, label) => {
  try {
    const text = await response.text()
    if (!text) return null
    return JSON.parse(text)
  } catch (error) {
    logit(`Pin ${label} JSON parse failed:`, error)
    return null
  }
}

class PinStore {
  constructor() {
    this.store = new Store({
      name: 'pin-cookies',
      defaults: {
        cookies: [],
        deviceId: '',
        deviceData: {
          clientVersion: '',
          deviceModel: '',
          os: '',
          osVersion: '',
          platform: '',
        },
        addressData: {
          province: '',
          city: '',
          ip: '',
          country: '',
        },
      },
    })

    if (!this.store.get('deviceId')) {
      this.store.set('deviceId', uuidv4())
    }
    if (!this.store.get('deviceData')?.clientVersion) {
      this.store.set('deviceData', this.generateDeviceData())
    }
    if (!this.store.get('addressData')?.ip) {
      this.store.set('addressData', this.generateAddressData())
    }

    this.deviceId = this.store.get('deviceId')
    this.deviceData = this.store.get('deviceData')
    this.addressData = this.store.get('addressData')
    this.baseUrl = 'https://api.znztv.com'
  }

  static getInstance() {
    if (!PinStore.instance) {
      PinStore.instance = new PinStore()
    }
    return PinStore.instance
  }

  generateDeviceData() {
    const versions = ['120.0.0.0', '121.0.0.0', '122.0.0.0', '123.0.0.0', '124.0.0.0']
    const osVersions = ['10.0', '11.0']

    return {
      clientVersion: versions[Math.floor(Math.random() * versions.length)],
      deviceModel: 'Chrome',
      os: 'Windows NT',
      osVersion: osVersions[Math.floor(Math.random() * osVersions.length)],
      platform: 'web',
    }
  }

  generateAddressData() {
    const provinces = [
      {
        name: '山东省',
        cities: [
          '济南市',
          '青岛市',
          '烟台市',
          '威海市',
          '潍坊市',
          '临沂市',
          '济宁市',
          '东营市',
          '淄博市',
          '泰安市',
        ],
      },
      {
        name: '江苏省',
        cities: [
          '南京市',
          '苏州市',
          '无锡市',
          '常州市',
          '南通市',
          '扬州市',
          '镇江市',
          '徐州市',
          '盐城市',
          '泰州市',
        ],
      },
      {
        name: '浙江省',
        cities: [
          '杭州市',
          '宁波市',
          '温州市',
          '嘉兴市',
          '湖州市',
          '绍兴市',
          '金华市',
          '衢州市',
          '台州市',
          '丽水市',
        ],
      },
      {
        name: '广东省',
        cities: [
          '广州市',
          '深圳市',
          '东莞市',
          '佛山市',
          '珠海市',
          '中山市',
          '惠州市',
          '江门市',
          '汕头市',
          '湛江市',
        ],
      },
      {
        name: '北京市',
        cities: [
          '朝阳区',
          '海淀区',
          '丰台区',
          '西城区',
          '东城区',
          '昌平区',
          '通州区',
          '大兴区',
          '顺义区',
          '房山区',
        ],
      },
      {
        name: '上海市',
        cities: [
          '浦东新区',
          '徐汇区',
          '长宁区',
          '静安区',
          '普陀区',
          '虹口区',
          '杨浦区',
          '黄浦区',
          '闵行区',
          '宝山区',
        ],
      },
      {
        name: '四川省',
        cities: [
          '成都市',
          '绵阳市',
          '德阳市',
          '乐山市',
          '泸州市',
          '达州市',
          '内江市',
          '眉山市',
          '宜宾市',
          '自贡市',
        ],
      },
      {
        name: '湖北省',
        cities: [
          '武汉市',
          '宜昌市',
          '襄阳市',
          '荆州市',
          '黄石市',
          '十堰市',
          '孝感市',
          '黄冈市',
          '咸宁市',
          '恩施市',
        ],
      },
      {
        name: '河南省',
        cities: [
          '郑州市',
          '洛阳市',
          '新乡市',
          '开封市',
          '安阳市',
          '许昌市',
          '南阳市',
          '商丘市',
          '平顶山市',
          '焦作市',
        ],
      },
      {
        name: '福建省',
        cities: [
          '福州市',
          '厦门市',
          '泉州市',
          '莆田市',
          '漳州市',
          '宁德市',
          '三明市',
          '南平市',
          '龙岩市',
          '平潭市',
        ],
      },
    ]

    const randomProvince = provinces[Math.floor(Math.random() * provinces.length)]
    const randomCity =
      randomProvince.cities[Math.floor(Math.random() * randomProvince.cities.length)]

    const generateIP = () => {
      const segments = [
        [101, 124],
        [0, 255],
        [0, 255],
        [0, 255],
      ]

      return segments
        .map(([min, max]) => Math.floor(Math.random() * (max - min + 1) + min))
        .join('.')
    }

    return {
      province: randomProvince.name,
      city: randomCity,
      ip: generateIP(),
      country: '中国',
    }
  }

  getHeaders() {
    const cookieStr = this.getCookies()
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ')

    return {
      'content-type': 'application/json',
      cookie: cookieStr,
      origin: 'https://pin.znztv.com',
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
    }
  }

  getDeviceData() {
    return this.deviceData
  }

  getAddressIpData() {
    return this.addressData
  }

  async searchImages(keyword, page = 1, pageSize = 100, filters = {}) {
    try {
      const url = `${this.baseUrl}/pcsearch/ins/result`
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          ...this.getHeaders(),
          Accept: 'application/json',
        },
        body: JSON.stringify({
          page,
          pageSize,
          keyword,
          classifyId: null,
          attrIdClassifyItems: [],
          attrWordClassifyItems: [],
          entityClassifyItems: [],
          onlyChoosePng: 0,
          deviceId: this.deviceId,
          spm: '灵感$##$图片-列表页$##$搜索结果页$##$',
          addressIpData: this.getAddressIpData(),
          deviceData: this.getDeviceData(),
          filters: {
            sort_type: 0,
            web_cate: '',
            tags: '',
            recommendWord: '',
            type: 'ins',
            ...filters,
          },
          type: -1,
        }),
      })

      if (!response.ok) {
        logit(`Pin search response error: ${response.status}`)
      }
      const data = await readJson(response, '搜索图片')
      return data?.data?.imgUnionCollList || []
    } catch (error) {
      logit('Pin search failed:', error)
      return []
    }
  }

  async getHomeImages(page = 1, pageSize = 18) {
    try {
      const url = `${this.baseUrl}/pcsearch/ins/recommend/homeImage`

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          ...this.getHeaders(),
          Accept: 'application/json',
        },
        body: JSON.stringify({
          deviceId: this.deviceId,
          page,
          pageSize,
          spm: '灵感$##$首页$##$图片标签推荐$##$',
          careerTag: '',
          homeTag: '全部',
          userIdentifier: -1,
        }),
      })
      logit('Pin home images request:', {
        deviceId: this.deviceId,
        page,
        pageSize,
        spm: '灵感$##$首页$##$图片标签推荐$##$',
        careerTag: '',
        homeTag: '全部',
        userIdentifier: -1,
      })
      if (!response.ok) {
        logit(`Pin home images response error: ${response.status}`)
      }
      const data = await readJson(response, '首页图片')
      return data?.data || null
    } catch (error) {
      logit('Pin home images request failed:', error)
      return null
    }
  }

  async getDetail(insId) {
    try {
      const url = `${this.baseUrl}/ins/api/ins/detail`

      const response = await fetch(`${url}?insId=${insId}&deviceId=${this.deviceId}`, {
        method: 'GET',
        headers: this.getHeaders(),
      })
      if (!response.ok) {
        logit(`Pin detail response error: ${response.status}`)
      }
      const data = await readJson(response, '详情页')
      return data?.data || null
    } catch (error) {
      logit('Pin detail request failed:', error)
      return null
    }
  }

  async getRelatedCase(insId) {
    try {
      const url = `${this.baseUrl}/ins/api/ins/relatedCase`
      const response = await fetch(`${url}?insId=${insId}`, {
        headers: this.getHeaders(),
      })
      if (!response.ok) {
        logit(`Pin related case response error: ${response.status}`)
      }
      const data = await readJson(response, '相关案例')
      return data?.data || null
    } catch (error) {
      logit('Pin related case request failed:', error)
      return null
    }
  }

  async getImageCollection(insId) {
    try {
      const url = `${this.baseUrl}/ins/api/ins/belong`
      const response = await fetch(`${url}?insId=${insId}`, {
        headers: this.getHeaders(),
      })
      if (!response.ok) {
        logit(`Pin collection info response error: ${response.status}`)
      }
      const data = await readJson(response, '图集信息')
      return data?.data || null
    } catch (error) {
      logit('Pin collection info request failed:', error)
      return null
    }
  }

  async getRecommendWords(keyword) {
    try {
      const url = `${this.baseUrl}/case/api/case/classify/searchCaseAndInsHotListByChannal`
      const response = await fetch(
        `${url}?searchWord=${keyword}&channel=ins`,
        { headers: this.getHeaders() }
      )
      if (!response.ok) {
        logit(`Pin recommend words response error: ${response.status}`)
      }

      const data = await readJson(response, '联想搜索词')
      return data?.data || []
    } catch (error) {
      logit('Pin recommend words request failed:', error)
      return []
    }
  }

  async getRecommendTags(insId) {
    try {
      const url = `${this.baseUrl}/ins/api/ins/detailRecommendWord`
      const response = await fetch(`${url}?insId=${insId}`, {
        headers: this.getHeaders(),
      })
      if (!response.ok) {
        logit(`Pin recommend tags response error: ${response.status}`)
      }
      const data = await readJson(response, '推荐标签')
      return data?.data || []
    } catch (error) {
      logit('Pin recommend tags request failed:', error)
      return []
    }
  }

  async getRecommendImages(insId, page = 1, pageSize = 18) {
    try {
      const url = `${this.baseUrl}/pcsearch/ins/recommend/detail`
      const params = new URLSearchParams({
        insId,
        page: page.toString(),
        pageSize: pageSize.toString(),
        deviceId: this.deviceId,
        spm: '灵感$##$详情页$##$底部推荐$##$',
        coldStart: '1',
        userIdentifier: '-1',
      })

      const response = await fetch(`${url}?${params}`, {
        headers: this.getHeaders(),
      })
      if (!response.ok) {
        logit(`Pin recommend images response error: ${response.status}`)
      }
      const data = await readJson(response, '推荐图片')
      return data?.data || null
    } catch (error) {
      logit('Pin recommend images request failed:', error)
      return null
    }
  }

  async getCollectionContent(collId, page = 1, pageSize = 40) {
    try {
      const url = `${this.baseUrl}/ins/api/coll/content`
      const params = new URLSearchParams({
        collId,
        page: page.toString(),
        pageSize: pageSize.toString(),
      })

      const response = await fetch(`${url}?${params}`, {
        headers: this.getHeaders(),
      })
      if (!response.ok) {
        logit(`Pin collection content response error: ${response.status}`)
      }
      const data = await readJson(response, '图集内容')
      return data?.data || null
    } catch (error) {
      logit('Pin collection content request failed:', error)
      return null
    }
  }

  saveCookies(cookies) {
    try {
      this.store.set('cookies', cookies)
      logit('Pin cookies saved')
    } catch (error) {
      logit('Pin cookies save failed:', error)
    }
  }

  getCookies() {
    try {
      const cookies = this.store.get('cookies', [])
      return cookies
    } catch (error) {
      logit('Pin cookies read failed:', error)
      return []
    }
  }

  clearCookies() {
    try {
      this.store.set('cookies', [])
      logit('Pin cookies cleared')
    } catch (error) {
      logit('Pin cookies clear failed:', error)
    }
  }

  hasValidCookies() {
    return this.getCookies().length > 0
  }

  regenerateDeviceInfo() {
    try {
      const newDeviceId = uuidv4()
      const newDeviceData = this.generateDeviceData()
      const newAddressData = this.generateAddressData()

      this.store.set('deviceId', newDeviceId)
      this.store.set('deviceData', newDeviceData)
      this.store.set('addressData', newAddressData)

      this.deviceId = newDeviceId
      this.deviceData = newDeviceData
      this.addressData = newAddressData

      logit('Pin device info regenerated')
    } catch (error) {
      logit('Pin device info regeneration failed:', error)
    }
  }
}

module.exports = PinStore
