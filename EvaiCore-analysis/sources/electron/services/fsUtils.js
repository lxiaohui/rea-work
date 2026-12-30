/**
 * 内容更新 - 文件系统工具
 *
 * 一些纯工具函数（stat、递归目录大小、复制文件/目录等），供更新器/诊断/清理复用。
 * 目标：集中处理异常（权限/占用/不存在），避免上层逻辑到处 try/catch。
 */

const fs = require('fs')
const path = require('path')

function safeStat(p) {
  try {
    return fs.statSync(p)
  } catch {
    return null
  }
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true })
  return p
}

function listDirs(p) {
  try {
    return fs
      .readdirSync(p, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return []
  }
}

function dirSizeBytes(root) {
  const st = safeStat(root)
  if (!st) return 0
  if (st.isFile()) return st.size
  if (!st.isDirectory()) return 0

  let total = 0
  const stack = [root]
  while (stack.length) {
    const cur = stack.pop()
    const stCur = safeStat(cur)
    if (!stCur) continue
    if (stCur.isFile()) {
      total += stCur.size
      continue
    }
    if (!stCur.isDirectory()) continue
    let entries = []
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const child = path.join(cur, e.name)
      if (e.isDirectory()) stack.push(child)
      else if (e.isFile()) {
        const s = safeStat(child)
        if (s) total += s.size
      }
    }
  }
  return total
}

function copyIfExists(src, dst) {
  try {
    const st = safeStat(src)
    if (!st) return false
    ensureDir(path.dirname(dst))
    if (st.isDirectory()) {
      fs.cpSync(src, dst, { recursive: true, force: true })
    } else if (st.isFile()) {
      fs.copyFileSync(src, dst)
    } else {
      return false
    }
    return true
  } catch {
    return false
  }
}

module.exports = { safeStat, ensureDir, listDirs, dirSizeBytes, copyIfExists }
