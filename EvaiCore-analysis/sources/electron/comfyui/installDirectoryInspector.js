const fs = require('fs')
const path = require('path')

function resolveAppInstallDirectory({ app: electronApp, processObj = process } = {}) {
  if (electronApp?.isPackaged && processObj?.execPath) {
    return path.dirname(processObj.execPath)
  }

  if (electronApp?.getAppPath) {
    return electronApp.getAppPath()
  }

  return processObj?.cwd?.() || ''
}

function collectAppInstallSearchRoots({ app: electronApp, processObj = process } = {}) {
  const primaryRoot = resolveAppInstallDirectory({ app: electronApp, processObj })
  return primaryRoot ? [primaryRoot] : []
}

function findDirectoriesContainingKeyword(rootDir, keyword, fsImpl = fs) {
  const baseDir = String(rootDir || '').trim()
  const normalizedKeyword = String(keyword || '').trim().toLowerCase()

  if (!baseDir || !normalizedKeyword || !fsImpl.existsSync(baseDir)) {
    return []
  }

  let entries = []
  try {
    entries = fsImpl.readdirSync(baseDir, { withFileTypes: true })
  } catch {
    return []
  }

  return entries
    .filter((entry) => entry?.isDirectory?.() && entry.name.toLowerCase().includes(normalizedKeyword))
    .map((entry) => ({
      name: entry.name,
      path: path.join(baseDir, entry.name),
    }))
}

function inspectInstallDirectoryForComfyUI(options = {}) {
  const searchedRoots = collectAppInstallSearchRoots(options)
  const matchGroups = searchedRoots
    .map((rootDir) => ({
      rootDir,
      matches: findDirectoriesContainingKeyword(rootDir, 'comfyui', options.fsImpl),
    }))
    .filter((group) => group.matches.length > 0)
  const matches = matchGroups.flatMap((group) =>
    group.matches.map((match) => ({
      ...match,
      rootDir: group.rootDir,
    }))
  )
  const installDir = matchGroups[0]?.rootDir || searchedRoots[0] || ''

  return {
    installDir,
    searchedRoots,
    matches,
    hasConflict: matches.length > 0,
  }
}

module.exports = {
  collectAppInstallSearchRoots,
  findDirectoriesContainingKeyword,
  inspectInstallDirectoryForComfyUI,
  resolveAppInstallDirectory,
}
