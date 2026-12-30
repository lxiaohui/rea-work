/**
 * 内容更新 - 设备 ID
 *
 * 优先使用 node-machine-id 获取真实硬件机器码。
 * 若获取失败，降级为持久化随机 ID：<USER_DATA_DIR>/runtime/device_id.txt
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { getRuntimeRoot, getUserDataDir } = require('./contentPaths')

let _machineId = null

async function getHardwareMachineId() {
  try {
    const { machineId } = require('node-machine-id')
    const id = await machineId()
    if (id) return id
  } catch {
    // 降级
  }
  return null
}

function generateId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return crypto.randomBytes(16).toString('hex')
}

function getDeviceIdPath(userDataDir = getUserDataDir()) {
  return path.join(getRuntimeRoot(userDataDir), 'device_id.txt')
}

function getFallbackDeviceId(userDataDir = getUserDataDir()) {
  const p = getDeviceIdPath(userDataDir)
  try {
    if (fs.existsSync(p)) {
      const v = String(fs.readFileSync(p, 'utf-8')).trim()
      if (v) return v
    }
  } catch {
    // 忽略
  }

  const id = generateId()
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, id, 'utf-8')
  } catch {
    // 忽略
  }
  return id
}

function getStableDeviceId(userDataDir = getUserDataDir()) {
  if (_machineId) return _machineId
  return getFallbackDeviceId(userDataDir)
}

async function initMachineId(userDataDir = getUserDataDir()) {
  const id = await getHardwareMachineId()
  _machineId = id || getFallbackDeviceId(userDataDir)
  return _machineId
}

module.exports = { getStableDeviceId, getDeviceIdPath, initMachineId }
