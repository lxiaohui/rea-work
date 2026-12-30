const { contextBridge, ipcRenderer, webUtils } = require('electron')

// const ipcHandlers = require("./ipcHandlers");
// console.log("可用的 IPC handlers：", Object.keys(ipcHandlers));
//
// // 根据 handler 名称动态构建 API（调试用）
// const exposedAPI = {};
// for (const name of Object.keys(ipcHandlers)) {
//   exposedAPI[name] = (...args) => {
//     console.log(`调用 IPC handler: ${name}，参数：`, args);
//     return ipcRenderer.invoke(name, ...args);
//   };
// }
//
// console.log("对外暴露的方法：", Object.keys(exposedAPI));

contextBridge.exposeInMainWorld('electronAPI', {
  modelScopeGetConfig: () => ipcRenderer.invoke('modelscope-get-config'),
  comfyUIImagesLoad: () => ipcRenderer.invoke('comfyui-images-load'),
  comfyUIImagesPickArchive: () => ipcRenderer.invoke('comfyui-images-pick-archive'),
  comfyUIImagesSave: (payload) => ipcRenderer.invoke('comfyui-images-save', payload),
  comfyUIImagesDeleteArchive: (payload) => ipcRenderer.invoke('comfyui-images-delete-archive', payload),
  comfyUIImagesUploadArchive: (payload) => ipcRenderer.invoke('comfyui-images-upload-archive', payload),
  modelScopeLogin: (payload) => ipcRenderer.invoke('modelscope-login', payload),
  modelScopeSetToken: (token) => ipcRenderer.invoke('modelscope-set-token', token),
  modelScopeClearToken: () => ipcRenderer.invoke('modelscope-clear-token'),
  modelScopeRepoInfo: (payload) => ipcRenderer.invoke('modelscope-repo-info', payload),
  modelScopeRepoFiles: (payload) => ipcRenderer.invoke('modelscope-repo-files', payload),
  modelScopeResolveModelUrl: (payload) => ipcRenderer.invoke('modelscope-resolve-model-url', payload),
  modelScopeRepoRevisions: (payload) => ipcRenderer.invoke('modelscope-repo-revisions', payload),
  modelScopeCreateRepo: (payload) => ipcRenderer.invoke('modelscope-create-repo', payload),
  modelScopeDeleteRepo: (payload) => ipcRenderer.invoke('modelscope-delete-repo', payload),
  modelScopeCreateTag: (payload) => ipcRenderer.invoke('modelscope-create-tag', payload),
  modelScopeCreateCommit: (payload) => ipcRenderer.invoke('modelscope-create-commit', payload),
  modelScopeValidateBlobs: (payload) => ipcRenderer.invoke('modelscope-validate-blobs', payload),
  modelScopeGetDownloadUrl: (payload) => ipcRenderer.invoke('modelscope-get-download-url', payload),
  modelScopeReadFile: (payload) => ipcRenderer.invoke('modelscope-read-file', payload),
  modelScopeDownloadFile: (payload) => ipcRenderer.invoke('modelscope-download-file', payload),
  modelScopeDownloadArchive: (payload) => ipcRenderer.invoke('modelscope-download-archive', payload),
  modelScopeDownloadFolder: (payload) => ipcRenderer.invoke('modelscope-download-folder', payload),
  modelScopeUploadFile: (payload) => ipcRenderer.invoke('modelscope-upload-file', payload),
  modelScopePickModelFile: () => ipcRenderer.invoke('modelscope-pick-model-file'),
  modelScopeUploadContent: (payload) => ipcRenderer.invoke('modelscope-upload-content', payload),
  modelScopeUploadFolder: (payload) => ipcRenderer.invoke('modelscope-upload-folder', payload),
  modelScopeDeleteFile: (payload) => ipcRenderer.invoke('modelscope-delete-file', payload),
  modelScopeGetJob: (jobId) => ipcRenderer.invoke('modelscope-get-job', jobId),
  modelScopeCancelJob: (jobId) => ipcRenderer.invoke('modelscope-cancel-job', jobId),
  systemDiagnostics: (payload) => ipcRenderer.invoke('system-diagnostics', payload),
  systemDiskSpace: (payload) => ipcRenderer.invoke('system-disk-space', payload),
  systemNetworkCheck: (payload) => ipcRenderer.invoke('system-network-check', payload),
  systemGpuInfo: (payload) => ipcRenderer.invoke('system-gpu-info', payload),
  systemWritableCheck: (payload) => ipcRenderer.invoke('system-writable-check', payload),
  systemPlatformInfo: (payload) => ipcRenderer.invoke('system-platform-info', payload),
  systemMemoryInfo: (payload) => ipcRenderer.invoke('system-memory-info', payload),
  systemPerformance: (payload) => ipcRenderer.invoke('system-performance', { detail: payload?.detail === true }),
  onModelScopeProgress: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('modelscope-progress', listener)
    return () => ipcRenderer.removeListener('modelscope-progress', listener)
  },
  comfyUIEnvironmentList: () => ipcRenderer.invoke('comfyui-environment-list'),
  comfyUIEnvironmentCurrent: () => ipcRenderer.invoke('comfyui-environment-current'),
  comfyUIEnvironmentInstall: (payload) => ipcRenderer.invoke('comfyui-environment-install', payload),
  comfyUIEnvironmentUpdate: (payload) => ipcRenderer.invoke('comfyui-environment-update', payload),
  comfyUIEnvironmentVerify: (payload) => ipcRenderer.invoke('comfyui-environment-verify', payload),
  comfyUIEnvironmentActivate: (payload) => ipcRenderer.invoke('comfyui-environment-activate', payload),
  comfyUIEnvironmentDelete: (payload) => ipcRenderer.invoke('comfyui-environment-delete', payload),
  comfyUIEnvironmentGetPaths: () => ipcRenderer.invoke('comfyui-environment-get-paths'),
  comfyUIEnvironmentSetPaths: (payload) => ipcRenderer.invoke('comfyui-environment-set-paths', payload),
  comfyUIModelMigrationProgress: () => ipcRenderer.invoke('comfyui-model-migration-progress'),
  onComfyUIModelMigrationProgress: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('comfyui-model-migration-progress', listener)
    return () => ipcRenderer.removeListener('comfyui-model-migration-progress', listener)
  },
  comfyUIEnvironmentRuntimeAction: (payload) => ipcRenderer.invoke('comfyui-environment-runtime-action', payload),
  comfyUIEnvironmentOverview: (payload) => ipcRenderer.invoke('comfyui-environment-overview', payload || {}),
  comfyUIEnvironmentDiskSpace: (payload) => ipcRenderer.invoke('comfyui-environment-disk-space', payload || {}),
  comfyUIModelInstallTask: (payload) => ipcRenderer.invoke('comfyui-model-install-task', payload),
  comfyUIEnvironmentTaskGet: (payload) => ipcRenderer.invoke('comfyui-environment-task-get', payload),
  comfyUIEnvironmentTaskCancel: (payload) => ipcRenderer.invoke('comfyui-environment-task-cancel', payload),
  comfyUIWorkflowList: (payload) => ipcRenderer.invoke('comfyui-workflow-list', payload),
  comfyUIWorkflowGet: (payload) => ipcRenderer.invoke('comfyui-workflow-get', payload),
  comfyUIWorkflowAnalyzeModels: (payload) => ipcRenderer.invoke('comfyui-workflow-analyze-models', payload),
  comfyUIWorkflowCheck: (payload) => ipcRenderer.invoke('comfyui-workflow-check', payload),
  comfyUIWorkflowInstallModels: (payload) => ipcRenderer.invoke('comfyui-workflow-install-models', payload),
  comfyUIWorkflowUninstall: (payload) => ipcRenderer.invoke('comfyui-workflow-uninstall', payload),
  comfyUIWorkflowUninstallTask: (payload) => ipcRenderer.invoke('comfyui-workflow-uninstall-task', payload),
  comfyUIWorkflowParameterOptions: (payload) => ipcRenderer.invoke('comfyui-workflow-parameter-options', payload),
  comfyUIWorkflowRun: (payload) => ipcRenderer.invoke('comfyui-workflow-run', payload),
  comfyUIWorkflowHistory: (payload) => ipcRenderer.invoke('comfyui-workflow-history', payload),
  comfyUIWorkflowOutput: (payload) => ipcRenderer.invoke('comfyui-workflow-output', payload),
  comfyUIWorkflowQueue: () => ipcRenderer.invoke('comfyui-workflow-queue'),
  comfyUIWorkflowCancel: (payload) => ipcRenderer.invoke('comfyui-workflow-cancel', payload),
  comfyUIWorkflowInterrupt: (payload) => ipcRenderer.invoke('comfyui-workflow-interrupt', payload),
  onComfyUIWorkflowEvent: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('comfyui-workflow-event', listener)
    return () => ipcRenderer.removeListener('comfyui-workflow-event', listener)
  },
  onTaskProgress: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('task-progress', listener)
    return () => ipcRenderer.removeListener('task-progress', listener)
  },
  canvasProjectWriteBegin: payload => ipcRenderer.invoke('canvas-project-write-begin', payload),
  canvasProjectWriteAppend: payload => ipcRenderer.invoke('canvas-project-write-append', payload),
  canvasProjectWriteCommit: payload => ipcRenderer.invoke('canvas-project-write-commit', payload),
  canvasProjectWriteAbort: payload => ipcRenderer.invoke('canvas-project-write-abort', payload),
  canvasProjectReadBegin: payload => ipcRenderer.invoke('canvas-project-read-begin', payload),
  canvasProjectReadChunk: payload => ipcRenderer.invoke('canvas-project-read-chunk', payload),
  canvasProjectReadEnd: payload => ipcRenderer.invoke('canvas-project-read-end', payload),
  canvasProjectList: () => ipcRenderer.invoke('canvas-project-list'),
  canvasLegacyMigrationStatus: () => ipcRenderer.invoke('canvas-legacy-migration-status'),
  materialsDirectoryGet: () => ipcRenderer.invoke('materials-directory-get'),
  materialsDirectorySet: (directory) => ipcRenderer.invoke('materials-directory-set', directory),
  materialsDirectoryStatus: () => ipcRenderer.invoke('materials-directory-status'),
  canvasProjectCreate: (payload) => ipcRenderer.invoke('canvas-project-create', payload),
  canvasProjectRead: (projectId) => ipcRenderer.invoke('canvas-project-read', projectId),
  canvasProjectSave: (payload) => ipcRenderer.invoke('canvas-project-save', payload),
  canvasProjectRename: (payload) => ipcRenderer.invoke('canvas-project-rename', payload),
  canvasProjectDelete: (projectId) => ipcRenderer.invoke('canvas-project-delete', projectId),
  canvasMediaRequestWrite: (payload) => ipcRenderer.invoke('canvas-media-request-write', payload),
  canvasMediaRequestRead: (requestStorageKey) => ipcRenderer.invoke('canvas-media-request-read', requestStorageKey),
  canvasMediaRequestDelete: (requestStorageKey) => ipcRenderer.invoke('canvas-media-request-delete', requestStorageKey),
  canvasAgentRespond: (payload) => ipcRenderer.invoke('canvas-agent-response', payload),
  canvasAgentPrepare: (projectId) => ipcRenderer.invoke('canvas-agent-prepare', { projectId }),
  canvasAgentReference: (payload) => ipcRenderer.invoke('canvas-agent-reference', payload),
  onCanvasAgentRequest: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('canvas-agent-request', listener)
    return () => ipcRenderer.removeListener('canvas-agent-request', listener)
  },
  onCanvasAgentCancel: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('canvas-agent-cancel', listener)
    return () => ipcRenderer.removeListener('canvas-agent-cancel', listener)
  },
  canvasRunStart: (payload) => ipcRenderer.invoke('canvas-run-start', payload),
  canvasRunUpdate: (payload) => ipcRenderer.invoke('canvas-run-update', payload),
  canvasRunList: (payload) => ipcRenderer.invoke('canvas-run-list', payload),
  canvasAssetList: () => ipcRenderer.invoke('canvas-asset-list'),
  canvasAssetCatalogList: () => ipcRenderer.invoke('canvas-asset-catalog-list'),
  canvasAssetCatalogSave: (assets) => ipcRenderer.invoke('canvas-asset-catalog-save', assets),
  canvasAssetCatalogDelete: (assetId) => ipcRenderer.invoke('canvas-asset-catalog-delete', assetId),
  canvasAssetImportFile: (payload) => ipcRenderer.invoke('canvas-asset-import-file', payload),
  canvasAssetImportBegin: (payload) => ipcRenderer.invoke('canvas-asset-import-begin', payload),
  canvasAssetImportAppend: (payload) => ipcRenderer.invoke('canvas-asset-import-append', payload),
  canvasAssetImportCommit: (payload) => ipcRenderer.invoke('canvas-asset-import-commit', payload),
  canvasAssetImportAbort: (importId) => ipcRenderer.invoke('canvas-asset-import-abort', importId),
  canvasAssetCatalogImportBegin: (payload) => ipcRenderer.invoke('canvas-asset-catalog-import-begin', payload),
  canvasAssetCatalogImportAppend: (payload) => ipcRenderer.invoke('canvas-asset-catalog-import-append', payload),
  canvasAssetCatalogImportCommit: (payload) => ipcRenderer.invoke('canvas-asset-catalog-import-commit', payload),
  canvasAssetCatalogImportAbort: (transactionId) => ipcRenderer.invoke('canvas-asset-catalog-import-abort', transactionId),
  canvasAssetUploadCopy: (payload) => ipcRenderer.invoke('canvas-asset-upload-copy', payload),
  canvasAssetWrite: (payload) => ipcRenderer.invoke('canvas-asset-write', payload),
  canvasAssetWriteAndCatalog: (payload) => ipcRenderer.invoke('canvas-asset-write-and-catalog', payload),
  canvasAssetWriteBatchAndCatalog: (payload) => ipcRenderer.invoke('canvas-asset-write-batch-and-catalog', payload),
  canvasAssetRead: (storageKey) => ipcRenderer.invoke('canvas-asset-read', storageKey),
  canvasAssetUrl: (storageKey) => ipcRenderer.invoke('canvas-asset-url', storageKey),
  canvasAssetMetadata: (storageKey) => ipcRenderer.invoke('canvas-asset-metadata', storageKey),
  canvasArchiveDownload: (payload) => ipcRenderer.invoke('canvas-archive-download', payload),
  canvasAssetDelete: (storageKey) => ipcRenderer.invoke('canvas-asset-delete', storageKey),
  canvasAssetCleanup: () => ipcRenderer.invoke('canvas-asset-cleanup'),
  canvasSettingRead: (key) => ipcRenderer.invoke('canvas-setting-read', key),
  canvasSettingSave: (key, value) => ipcRenderer.invoke('canvas-setting-save', { key, value }),
  setEvaiOfficialLlmConfig: (config) =>
    ipcRenderer.invoke('evai-official-llm-config-set', { config }),
  openBrowserUrl: (url) => ipcRenderer.invoke('open-browser-url', url),
  openLocalFolder: (folderPath) => ipcRenderer.invoke('open-local-folder', folderPath),
  codexAgentStatus: (payload) => ipcRenderer.invoke('codex-agent-status', payload),
  computerUseStatus: () => ipcRenderer.invoke('computer-use-status'),
  computerUseStart: () => ipcRenderer.invoke('computer-use-start'),
  computerUseStop: () => ipcRenderer.invoke('computer-use-stop'),
  computerUseCancel: () => ipcRenderer.invoke('computer-use-cancel'),
  computerUseListApps: () => ipcRenderer.invoke('computer-use-list-apps'),
  computerUseListWindows: () => ipcRenderer.invoke('computer-use-list-windows'),
  computerUseGetWindow: (payload) => ipcRenderer.invoke('computer-use-get-window', payload),
  computerUseGetWindowState: (payload) => ipcRenderer.invoke('computer-use-get-window-state', payload),
  computerUseLaunchApp: (payload) => ipcRenderer.invoke('computer-use-launch-app', payload),
  computerUseActivateWindow: (payload) => ipcRenderer.invoke('computer-use-activate-window', payload),
  computerUseClick: (payload) => ipcRenderer.invoke('computer-use-click', payload),
  computerUsePressKey: (payload) => ipcRenderer.invoke('computer-use-press-key', payload),
  computerUseTypeText: (payload) => ipcRenderer.invoke('computer-use-type-text', payload),
  computerUseScroll: (payload) => ipcRenderer.invoke('computer-use-scroll', payload),
  computerUseSetValue: (payload) => ipcRenderer.invoke('computer-use-set-value', payload),
  computerUseDrag: (payload) => ipcRenderer.invoke('computer-use-drag', payload),
  computerUseSecondaryAction: (payload) => ipcRenderer.invoke('computer-use-secondary-action', payload),
  computerUseListAppApprovals: () => ipcRenderer.invoke('computer-use-list-app-approvals'),
  computerUseSetAppApproval: (payload) => ipcRenderer.invoke('computer-use-set-app-approval', payload),
  computerUseRemoveAppApproval: (id) => ipcRenderer.invoke('computer-use-remove-app-approval', { id }),
  computerUseResolveApproval: (payload) => ipcRenderer.invoke('computer-use-resolve-approval', payload),
  onComputerUseEvent: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('computer-use-event', listener)
    return () => ipcRenderer.removeListener('computer-use-event', listener)
  },
  codexAgentListProjects: (payload) => ipcRenderer.invoke('codex-agent-list-projects', payload),
  codexAgentOpenProject: (projectPath) =>
    ipcRenderer.invoke('codex-agent-open-project', { projectPath }),
  codexAgentRemoveProject: (projectPath) =>
    ipcRenderer.invoke('codex-agent-remove-project', { projectPath }),
  codexAgentStartThread: (payload) => ipcRenderer.invoke('codex-agent-start-thread', payload),
  codexAgentResumeThread: (threadId) =>
    ipcRenderer.invoke('codex-agent-resume-thread', { threadId }),
  codexAgentListThreadTurns: (payload) => ipcRenderer.invoke('codex-agent-list-thread-turns', payload),
  codexAgentListThreadItems: (payload) => ipcRenderer.invoke('codex-agent-list-thread-items', payload),
  codexAgentCompactThread: (threadId) =>
    ipcRenderer.invoke('codex-agent-compact-thread', { threadId }),
  codexAgentSendTurn: (payload) => ipcRenderer.invoke('codex-agent-send-turn', payload),
  codexAgentRetryFailedTurn: (payload) => ipcRenderer.invoke('codex-agent-retry-failed-turn', payload),
  codexAgentSteerTurn: (payload) => ipcRenderer.invoke('codex-agent-steer-turn', payload),
  codexAgentSubmitFollowUp: (payload) => ipcRenderer.invoke('codex-agent-submit-follow-up', payload),
  codexAgentListFollowUps: (threadId) =>
    ipcRenderer.invoke('codex-agent-list-follow-ups', { threadId }),
  codexAgentUpdateFollowUp: (payload) => ipcRenderer.invoke('codex-agent-update-follow-up', payload),
  codexAgentRemoveFollowUp: (payload) => ipcRenderer.invoke('codex-agent-remove-follow-up', payload),
  codexAgentReorderFollowUps: (payload) => ipcRenderer.invoke('codex-agent-reorder-follow-ups', payload),
  codexAgentSteerFollowUp: (payload) => ipcRenderer.invoke('codex-agent-steer-follow-up', payload),
  codexAgentResumeFollowUps: (threadId) =>
    ipcRenderer.invoke('codex-agent-resume-follow-ups', { threadId }),
  codexAgentSetFollowUpMode: (mode, threadId) =>
    ipcRenderer.invoke('codex-agent-set-follow-up-mode', { mode, threadId }),
  codexAgentInterruptTurn: (payload) =>
    ipcRenderer.invoke(
      'codex-agent-interrupt-turn',
      typeof payload === 'string' ? { threadId: payload } : payload || {}
    ),
  codexAgentRespondServerRequest: (payload) =>
    ipcRenderer.invoke('codex-agent-respond-server-request', payload),
  codexAgentRenameThread: (threadId, title) =>
    ipcRenderer.invoke('codex-agent-rename-thread', { threadId, title }),
  codexAgentSetThreadPinned: (threadId, pinned) =>
    ipcRenderer.invoke('codex-agent-set-thread-pinned', { threadId, pinned }),
  codexAgentArchiveThread: (threadId) =>
    ipcRenderer.invoke('codex-agent-archive-thread', { threadId }),
  codexAgentDeleteThread: (threadId) =>
    ipcRenderer.invoke('codex-agent-delete-thread', { threadId }),
  codexAgentExportDiagnostics: () => ipcRenderer.invoke('codex-agent-export-diagnostics'),
  codexAgentReportTraffic: (payload) => ipcRenderer.invoke('codex-agent-report-traffic', payload),
  codexAgentRefreshSettings: (payload) =>
    ipcRenderer.invoke('codex-agent-refresh-settings', payload),
  codexAgentTestConfig: (payload) => ipcRenderer.invoke('codex-agent-test-config', payload),
  codexAgentListCatalog: (payload) => ipcRenderer.invoke('codex-agent-list-catalog', payload),
  codexAgentSearchFiles: (payload) => ipcRenderer.invoke('codex-agent-search-files', payload),
  codexAgentOpenPath: (path, context) =>
    ipcRenderer.invoke('codex-agent-open-path', { path, ...(context || {}) }),
  codexAgentShowPathContextMenu: (path, context) =>
    ipcRenderer.invoke('codex-agent-show-path-context-menu', { path, ...(context || {}) }),
  codexAgentListCapabilities: (payload) =>
    ipcRenderer.invoke('codex-agent-list-capabilities', payload),
  codexAgentSaveMcpServer: (payload) =>
    ipcRenderer.invoke('codex-agent-save-mcp-server', payload),
  codexAgentDeleteMcpServer: (name, context) =>
    ipcRenderer.invoke('codex-agent-delete-mcp-server', { name, ...(context || {}) }),
  codexAgentSetMcpServerEnabled: (name, enabled, context) =>
    ipcRenderer.invoke('codex-agent-set-mcp-server-enabled', { name, enabled, ...(context || {}) }),
  codexAgentUpdateMcpDisabledTools: (name, disabledTools, context) =>
    ipcRenderer.invoke('codex-agent-update-mcp-disabled-tools', { name, disabledTools, ...(context || {}) }),
  codexAgentSetSkillEnabled: (payload) =>
    ipcRenderer.invoke('codex-agent-set-skill-enabled', payload),
  codexAgentImageModelSettings: () =>
    ipcRenderer.invoke('codex-agent-image-model-settings'),
  codexAgentSetImageModelPreference: (payload) =>
    ipcRenderer.invoke('codex-agent-set-image-model-preference', payload),
  codexAgentResolveImageModelSelection: (payload) =>
    ipcRenderer.invoke('codex-agent-resolve-image-model-selection', payload),
  codexAgentUpdateImageModelSelection: (payload) =>
    ipcRenderer.invoke('codex-agent-update-image-model-selection', payload),
  codexAgentCancelImageModelSelection: (payload) =>
    ipcRenderer.invoke('codex-agent-cancel-image-model-selection', payload),
  codexAgentVideoModelSettings: () =>
    ipcRenderer.invoke('codex-agent-video-model-settings'),
  codexAgentSetVideoModelPreference: (payload) =>
    ipcRenderer.invoke('codex-agent-set-video-model-preference', payload),
  codexAgentResolveVideoModelSelection: (payload) =>
    ipcRenderer.invoke('codex-agent-resolve-video-model-selection', payload),
  codexAgentUpdateVideoModelSelection: (payload) =>
    ipcRenderer.invoke('codex-agent-update-video-model-selection', payload),
  codexAgentCancelVideoModelSelection: (payload) =>
    ipcRenderer.invoke('codex-agent-cancel-video-model-selection', payload),
  codexAgentImportSkill: (payload) => ipcRenderer.invoke('codex-agent-import-skill', payload),
  codexAgentReadSkill: (payload) => ipcRenderer.invoke('codex-agent-read-skill', payload),
  codexAgentReadUserText: (payload) => ipcRenderer.invoke('codex-agent-read-user-text', payload),
  codexAgentOpenSkill: (payload) => ipcRenderer.invoke('codex-agent-open-skill', payload),
  codexAgentUninstallSkill: (payload) => ipcRenderer.invoke('codex-agent-uninstall-skill', payload),
  codexAgentOpenSkillsDirectory: () => ipcRenderer.invoke('codex-agent-open-skills-directory'),
  codexAgentOpenMcpResource: (payload) => ipcRenderer.invoke('codex-agent-open-mcp-resource', payload),
  codexAgentDownloadMcpResource: (payload) => ipcRenderer.invoke('codex-agent-download-mcp-resource', payload),
  codexAgentLoginMcpServer: (payload) => ipcRenderer.invoke('codex-agent-login-mcp-server', payload),
  onCodexAgentEvent: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('codex-agent-event', listener)
    return () => {
      ipcRenderer.removeListener('codex-agent-event', listener)
    }
  },
  codexWorkflowPreprocessingRespond: (payload) => ipcRenderer.invoke('codex-workflow-preprocessing-response', payload),
  onCodexWorkflowPreprocessingRequest: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('codex-workflow-preprocessing-request', listener)
    return () => ipcRenderer.removeListener('codex-workflow-preprocessing-request', listener)
  },
  onCodexWorkflowPreprocessingCancel: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('codex-workflow-preprocessing-cancel', listener)
    return () => ipcRenderer.removeListener('codex-workflow-preprocessing-cancel', listener)
  },
  onCodexAgentPathContextMenuResult: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('codex-agent-path-context-menu-result', listener)
    return () => {
      ipcRenderer.removeListener('codex-agent-path-context-menu-result', listener)
    }
  },

  publishPost: (...args) => {
    return ipcRenderer.invoke('publishPost', ...args)
  },

  // 文件选择相关
  pickImage: () => ipcRenderer.invoke('pick-image'),
  readImageAttachment: (filePath) => ipcRenderer.invoke('read-image-attachment', filePath),
  savePastedImage: (payload) => ipcRenderer.invoke('save-pasted-image', payload),
  pickVideo: () => ipcRenderer.invoke('pick-video'),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  pickFileSystemEntries: (options) => ipcRenderer.invoke('pick-file-system-entries', options),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  // 暴露系统剪贴板里的本地文件/文件夹条目。
  readClipboardFileSystemEntries: () => ipcRenderer.invoke('read-clipboard-file-system-entries'),
  pickComfyUIModelFiles: () => ipcRenderer.invoke('pick-comfyui-model-files'),

  // ComfyUI 运行状态和动作统一通过 comfyUIEnvironment* 接口暴露。
  onComfyUIProcessLog: (callback) => {
    ipcRenderer.on('comfyui-process-log', (_event, payload) => callback(payload))
  },
  removeComfyUIProcessLogListener: () => {
    ipcRenderer.removeAllListeners('comfyui-process-log')
  },

  // Electron 自动更新（旧方案）相关
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  restartAndInstall: () => ipcRenderer.invoke('restart-and-install'),

  // 窗口控制（无边框窗口）
  windowMinimize: () => ipcRenderer.invoke('window-minimize'),
  windowHideToTray: () => ipcRenderer.invoke('window-hide-to-tray'),
  windowToggleMaximize: () => ipcRenderer.invoke('window-toggle-maximize'),
  windowClose: () => ipcRenderer.invoke('window-close'),
  onCanvasCloseRequest: (callback) => {
    const listener = (_event, token) => callback(token)
    ipcRenderer.on('canvas-close-request', listener)
    ipcRenderer.send('canvas-close-ready', true)
    return () => { ipcRenderer.removeListener('canvas-close-request', listener); ipcRenderer.send('canvas-close-ready', false) }
  },
  confirmCanvasClose: (token) => ipcRenderer.send('canvas-close-confirm', token),
  onCanvasDrainRequest: (callback) => {
    const listener = (_event, token) => callback(token)
    ipcRenderer.on('canvas-drain-request', listener)
    return () => ipcRenderer.removeListener('canvas-drain-request', listener)
  },
  confirmCanvasDrain: (token, error) => ipcRenderer.send('canvas-drain-confirm', { token, ...(error ? { error } : {}) }),
  onCanvasDrainRelease: (callback) => {
    const listener = () => callback()
    ipcRenderer.on('canvas-drain-release', listener)
    return () => ipcRenderer.removeListener('canvas-drain-release', listener)
  },
  windowIsMaximized: () => ipcRenderer.invoke('window-is-maximized'),

  // 监听自动更新事件
  onUpdateDownloaded: (callback) => {
    ipcRenderer.on('update-downloaded', (_event, info) => callback(info))
  },
  removeUpdateDownloadedListener: () => {
    ipcRenderer.removeAllListeners('update-downloaded')
  },

  // App version policy (latest.json: minAppVersion + notes only)
  appVersionPolicyCheck: (manifestUrl) => ipcRenderer.invoke('app-version-policy-check', { manifestUrl }),
  // Compatibility alias for UI bundles shipped before full-app-only updates.
  contentUpdateCheck: (manifestUrl) => ipcRenderer.invoke('content-update-check', { manifestUrl }),

  // Electron 本体更新（Windows, electron-updater/generic）
  appUpdateGetState: () => ipcRenderer.invoke('app-update-get-state'),
  appUpdateCheck: () => ipcRenderer.invoke('app-update-check'),
  appUpdateDownload: () => ipcRenderer.invoke('app-update-download'),
  appUpdateQuitAndInstall: () => ipcRenderer.invoke('app-update-quit-and-install'),
  onAppUpdateProgress: (callback) => {
    ipcRenderer.on('app-update-progress', (_event, payload) => callback(payload))
  },
  removeAppUpdateProgressListener: () => {
    ipcRenderer.removeAllListeners('app-update-progress')
  },
  onAppUpdateState: (callback) => {
    ipcRenderer.on('app-update-state', (_event, payload) => callback(payload))
  },
  removeAppUpdateStateListener: () => {
    ipcRenderer.removeAllListeners('app-update-state')
  },

  getDesktopSources: () => ipcRenderer.invoke('get-desktop-sources'),
  getDeviceId: () => ipcRenderer.invoke('get-device-id'),
  getLocalApiBaseUrl: () => ipcRenderer.invoke('get-local-api-base-url'),
})

contextBridge.exposeInMainWorld('electron', {
  invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
  send: (channel, payload) => ipcRenderer.send(channel, payload),
})
