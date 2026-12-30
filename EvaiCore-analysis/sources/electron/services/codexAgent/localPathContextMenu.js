const { execFile } = require('child_process')
const { pathToFileURL } = require('url')

const WINDOWS_FILE_DROP_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$files = New-Object System.Collections.Specialized.StringCollection',
  '[void]$files.Add($env:EVAI_CLIPBOARD_FILE)',
  '$dropEffect = [System.IO.MemoryStream]::new([byte[]](1, 0, 0, 0))',
  '$lastError = $null',
  'for ($attempt = 0; $attempt -lt 5; $attempt++) {',
  '  try {',
  '    $data = New-Object System.Windows.Forms.DataObject',
  '    $data.SetFileDropList($files)',
  "    $data.SetData('Preferred DropEffect', $dropEffect)",
  '    [System.Windows.Forms.Clipboard]::SetDataObject($data, $true)',
  '    $stored = [System.Windows.Forms.Clipboard]::GetDataObject()',
  "    if (-not $stored.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop)) { throw 'FileDrop verification failed.' }",
  "    if (-not $stored.GetDataPresent('Preferred DropEffect')) { throw 'DropEffect verification failed.' }",
  '    exit 0',
  '  } catch {',
  '    $lastError = $_',
  '    if ($attempt -lt 4) { Start-Sleep -Milliseconds 50 }',
  '  }',
  '}',
  'throw $lastError',
].join('; ')

function execFileAsync(execFileImpl, command, args, options) {
  return new Promise((resolve, reject) => {
    execFileImpl(command, args, options, (error) => {
      if (error) {
        reject(error)
        return
      }
      resolve()
    })
  })
}

async function copyLocalPathToClipboard(targetPath, options = {}) {
  const {
    platform = process.platform,
    execFileImpl = execFile,
    clipboardApi,
  } = options

  if (platform === 'win32') {
    await execFileAsync(
      execFileImpl,
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', WINDOWS_FILE_DROP_SCRIPT],
      {
        windowsHide: true,
        timeout: 5000,
        env: { ...process.env, EVAI_CLIPBOARD_FILE: targetPath },
      }
    )
    return
  }

  if (!clipboardApi) throw new Error('Electron clipboard is unavailable.')
  const fileUrl = pathToFileURL(targetPath).toString()
  clipboardApi.clear()
  if (platform === 'darwin') {
    clipboardApi.writeBuffer('public.file-url', Buffer.from(fileUrl))
    return
  }

  clipboardApi.writeBuffer(
    'x-special/gnome-copied-files',
    Buffer.from(`copy\n${fileUrl}`)
  )
}

function actionError(result) {
  if (!result || result.ok !== false) return null
  return new Error(result.error || 'Action failed.')
}

function invokeMenuAction(action, { onSuccess, onError } = {}) {
  try {
    const result = action()
    Promise.resolve(result)
      .then((value) => {
        const error = actionError(value)
        if (error) throw error
        onSuccess?.(value)
      })
      .catch((error) => onError?.(error))
  } catch (error) {
    onError?.(error)
  }
}

function createLocalPathContextMenuTemplate({
  targetPath,
  clipboardApi,
  onOpen,
  onCopyFile,
  onReveal,
  onActionSuccess = () => { },
  onActionError = () => { },
}) {
  return [
    {
      label: '打开文件',
      click: () => invokeMenuAction(onOpen, {
        onSuccess: (result) => onActionSuccess('open', result),
        onError: (error) => onActionError('open', error),
      }),
    },
    { type: 'separator' },
    {
      label: '复制路径',
      click: () => invokeMenuAction(
        () => clipboardApi.writeText(targetPath),
        {
          onSuccess: (result) => onActionSuccess('copy-path', result),
          onError: (error) => onActionError('copy-path', error),
        }
      ),
    },
    {
      label: '复制文件',
      click: () => invokeMenuAction(onCopyFile, {
        onSuccess: (result) => onActionSuccess('copy-file', result),
        onError: (error) => onActionError('copy-file', error),
      }),
    },
    {
      label: '打开所在文件夹',
      click: () => invokeMenuAction(onReveal, {
        onSuccess: (result) => onActionSuccess('reveal', result),
        onError: (error) => onActionError('reveal', error),
      }),
    },
  ]
}

async function popupLocalPathContextMenu({
  event,
  payload,
  codexAgent,
  MenuApi,
  BrowserWindowApi,
  clipboardApi,
  shellApi,
  copyFile = copyLocalPathToClipboard,
}) {
  const resolved = codexAgent.resolveExistingPath(payload.path, payload)
  if (!resolved.ok) return resolved

  const sourceWindow = BrowserWindowApi.fromWebContents(event.sender)
  if (!sourceWindow || sourceWindow.isDestroyed?.()) {
    return { ok: false, error: 'Source window is unavailable.' }
  }

  const notifyRenderer = (result) => {
    if (sourceWindow.webContents?.isDestroyed?.()) return
    sourceWindow.webContents?.send?.('codex-agent-path-context-menu-result', result)
  }

  const template = createLocalPathContextMenuTemplate({
    targetPath: resolved.path,
    clipboardApi,
    onOpen: () => codexAgent.openPath(encodeURIComponent(resolved.path)),
    onCopyFile: () => copyFile(resolved.path, { clipboardApi }),
    onReveal: () => shellApi.showItemInFolder(resolved.path),
    onActionSuccess: (action) => {
      if (action !== 'copy-file') return
      notifyRenderer({ action, ok: true, path: resolved.path })
    },
    onActionError: (action, error) => notifyRenderer({
      action,
      ok: false,
      path: resolved.path,
      error: String(error?.message || error),
    }),
  })
  const menu = MenuApi.buildFromTemplate(template)
  menu.popup({ window: sourceWindow })
  return { ok: true, path: resolved.path }
}

module.exports = {
  copyLocalPathToClipboard,
  createLocalPathContextMenuTemplate,
  popupLocalPathContextMenu,
}
