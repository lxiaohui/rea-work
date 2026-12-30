const tierMaxPixels = { auto: 1200 * 1200 - 1, '1k': 1200 * 1200 - 1, '2k': 2048 * 2048 - 1, '4k': 8294400 }

// Shared by the selector and generation bridge so accepted ratios reach the API unchanged.
function dynamicImageSize(model, aspectRatio, resolution = '1k') {
  if (!model?.capabilities?.includes('exact-size') || model.local || model.protocol === 'configured_comfyui_workflow') return ''
  const match = String(aspectRatio || '').trim().match(/^(\d+):(\d+)$/)
  if (!match) return ''
  let width = Number(match[1])
  let height = Number(match[2])
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return ''
  if (Math.max(width, height) / Math.min(width, height) > 3) return ''
  let a = width
  let b = height
  while (b) [a, b] = [b, a % b]
  width = width / a * 16
  height = height / a * 16
  const cap = tierMaxPixels[resolution]
  if (!cap) return ''
  const scale = Math.min(Math.floor(3840 / Math.max(width, height)), Math.floor(Math.sqrt(cap / (width * height))))
  if (scale < 1 || width * height * scale * scale < 655360) return ''
  return `${width * scale}x${height * scale}`
}

function normalizeExactImageSize(value, resolution = '1k') {
  const match = String(value || '').trim().match(/^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i)
  if (!match) return ''
  const width = Number(match[1])
  const height = Number(match[2])
  const pixels = width * height
  const cap = tierMaxPixels[resolution]
  if (!cap || !width || !height || width % 16 || height % 16 ||
      Math.max(width, height) > 3840 || Math.max(width, height) / Math.min(width, height) > 3 ||
      pixels < 655360 || pixels > cap) return ''
  return `${width}x${height}`
}

module.exports = { dynamicImageSize, normalizeExactImageSize }
