const path = require('path')
const yauzl = require('yauzl')
const { ModelScopeError } = require('../modelscope/modelScopeClient')
const { inferAccelerator, inferPlatform } = require('./catalogGeneration')

// Read central-directory records only: no entry streams, extraction or hashing.
function inspectArchive(localPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(localPath, { lazyEntries: true, autoClose: false }, (error, zip) => {
      if (error) { reject(new ModelScopeError('VALIDATION', `无法读取 ZIP 中央目录：${error.message}`)); return }
      let installedSizeBytes = 0
      const scripts = []
      const pluginRoots = new Map()
      let finished = false, result, failure
      const finish = (error, inspection) => {
        if (finished) return
        finished = true
        failure = error
        result = inspection
        try { zip.close() } catch (closeError) { reject(error || closeError) }
      }
      zip.once('close', () => {
        if (!finished) reject(new ModelScopeError('VALIDATION', 'ZIP 中央目录读取中断'))
        else if (failure) reject(new ModelScopeError('VALIDATION', `无法检查 ZIP：${failure.message}`))
        else resolve(result)
      })
      zip.on('error', (error) => finish(error))
      zip.on('entry', (entry) => {
        try {
          const name = entry.fileName
          const directory = name.endsWith('/')
          if (!directory) {
            installedSizeBytes += entry.uncompressedSize
            if (!Number.isSafeInteger(installedSizeBytes) || installedSizeBytes < 0) throw new Error('解压大小超出安全整数范围')
          }
          // A plugin's own run_cpu script is not an environment launcher.
          const parts = name.split('/')
          const symlink = ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000
          if (!directory && !symlink && parts.length <= 2
            && !/^(custom_nodes|__MACOSX)$/i.test(parts.length === 2 ? parts[0] : '')
            && /^run_(nvidia_gpu|cpu)\.(bat|sh)$/i.test(parts.at(-1))) scripts.push(name)

          const plugin = name.match(/^(.*?(?:ComfyUI\/)?custom_nodes\/)([^/]+)(\/|$)/i)
          if (plugin && !symlink && !/^(?:\.|__)|\.disabled$|\.example$/i.test(plugin[2])
            && (plugin[3] === '/' || /\.py$/i.test(plugin[2]))) {
            const prefix = plugin[1].toLowerCase()
            if (!pluginRoots.has(prefix)) pluginRoots.set(prefix, new Set())
            pluginRoots.get(prefix).add(plugin[2])
          }
          zip.readEntry()
        } catch (error) { finish(error) }
      })
      zip.once('end', () => {
        try {
          const filename = path.basename(localPath)
          const preferredAccelerator = inferAccelerator(filename)
          const preferredExtension = /linux|mac|darwin/i.test(filename) ? '.sh' : '.bat'
          const score = (script) => (script.split('/').length - 1) * 4
            + (inferAccelerator(script) === preferredAccelerator ? 0 : 2)
            + (script.toLowerCase().endsWith(preferredExtension) ? 0 : 1)
          scripts.sort((a, b) => score(a) - score(b) || a.localeCompare(b))
          const entrypoint = scripts[0]
          const base = entrypoint?.includes('/') ? `${entrypoint.split('/')[0]}/`.toLowerCase() : ''
          const plugins = new Set()
          for (const prefix of [`${base}comfyui/custom_nodes/`, `${base}custom_nodes/`]) {
            for (const plugin of pluginRoots.get(prefix) || []) plugins.add(plugin)
          }
          result = { installedSizeBytes, plugins: [...plugins].sort() }
          if (entrypoint) {
            result.entrypoint = entrypoint
            result.accelerator = inferAccelerator(path.posix.basename(entrypoint))
            const platformHint = /\.bat$/i.test(entrypoint) ? 'windows'
              : /mac|darwin/i.test(filename) ? 'macos' : 'linux'
            result.platform = inferPlatform(`${platformHint}-${result.accelerator}`)
          } else if (/windows|win|linux|mac|darwin/i.test(filename)) {
            result.platform = inferPlatform(filename)
            result.accelerator = inferAccelerator(filename)
          } else if (/cpu|cuda|nvidia/i.test(filename)) {
            result.accelerator = inferAccelerator(filename)
          }
          finish(null, result)
        } catch (error) { finish(error) }
      })
      try { zip.readEntry() } catch (error) { finish(error) }
    })
  })
}

module.exports = { inspectArchive }
