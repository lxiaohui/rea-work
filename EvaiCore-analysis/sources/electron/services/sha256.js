/**
 * 内容更新 - SHA256 校验
 *
 * 用于对下载后的 zip 包做强校验（sha256），避免：
 * - CDN/网络问题导致文件不完整
 * - 文件被篡改或落盘损坏
 */

const fs = require('fs')
const crypto = require('crypto')

async function sha256File(filePath, signal) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    const abort = () => stream.destroy(Object.assign(new Error('Hashing cancelled'), { code: 'CANCELLED' }))
    if (signal?.aborted) return reject(Object.assign(new Error('Hashing cancelled'), { code: 'CANCELLED' }))
    signal?.addEventListener('abort', abort, { once: true })
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('close', () => signal?.removeEventListener('abort', abort))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function verifySha256(filePath, expectedHex) {
  if (!expectedHex) return { ok: false, actual: null, expected: expectedHex }
  const expected = String(expectedHex).toLowerCase()
  const actual = (await sha256File(filePath)).toLowerCase()
  return { ok: actual === expected, actual, expected }
}

module.exports = { sha256File, verifySha256 }
