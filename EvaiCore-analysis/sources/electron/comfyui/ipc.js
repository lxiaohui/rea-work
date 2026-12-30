const { ComfyUIEnvironmentError } = require('./comfyUIEnvironmentManager')

function record(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ComfyUIEnvironmentError('VALIDATION', `${name} 必须是对象`)
  }
  return value
}

function text(value, name) {
  const result = typeof value === 'string' ? value.trim() : ''
  if (!result) throw new ComfyUIEnvironmentError('VALIDATION', `${name} 不能为空`)
  return result
}

function pathSetting(value, name) {
  if (typeof value !== 'string') throw new ComfyUIEnvironmentError('VALIDATION', `${name} 必须是字符串`)
  return value.trim()
}

function exact(value, allowed, name) {
  const payload = record(value, name)
  const unknown = Object.keys(payload).filter((key) => !allowed.includes(key))
  if (unknown.length) throw new ComfyUIEnvironmentError('VALIDATION', `${name} 包含不支持的字段：${unknown.join(', ')}`)
  return payload
}

function environmentVersionPayload(value, name) {
  const payload = exact(value, ['environmentId', 'version'], name)
  return { environmentId: text(payload.environmentId, 'environmentId'), version: text(payload.version, 'version') }
}

function workflowRequest(value, name) {
  const payload = exact(value, ['workflowId', 'workflowVersion'], name)
  return { workflowId: text(payload.workflowId, 'workflowId'), workflowVersion: text(payload.workflowVersion, 'workflowVersion') }
}

function workflowModelInstallRequest(value) {
  const payload = exact(value, ['workflowId', 'workflowVersion', 'modelIds', 'modelRoot'], 'workflowInstallModels')
  const identity = workflowRequest({ workflowId: payload.workflowId, workflowVersion: payload.workflowVersion }, 'workflowInstallModels')
  if (payload.modelIds !== undefined && (!Array.isArray(payload.modelIds) || payload.modelIds.some((modelId) => typeof modelId !== 'string' || !modelId.trim()))) {
    throw new ComfyUIEnvironmentError('VALIDATION', 'modelIds 必须是非空字符串数组')
  }
  return { ...identity, ...(payload.modelIds === undefined ? {} : { modelIds: payload.modelIds.map((modelId) => modelId.trim()) }), ...(payload.modelRoot === undefined ? {} : { modelRoot: text(payload.modelRoot, 'modelRoot') }) }
}

function workflowAnalysisPayload(value) {
  const payload = exact(value, ['apiWorkflow', 'uiWorkflow'], 'workflowModelAnalysis')
  const apiWorkflow = record(payload.apiWorkflow, 'apiWorkflow')
  const result = { apiWorkflow }
  if (payload.uiWorkflow !== undefined && payload.uiWorkflow !== null) {
    result.uiWorkflow = record(payload.uiWorkflow, 'uiWorkflow')
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 10 * 1024 * 1024) {
    throw new ComfyUIEnvironmentError('VALIDATION', '工作流分析内容不能超过 10 MB')
  }
  return result
}

function workflowOutputPayload(value) {
  const payload = exact(value, ['filename', 'subfolder', 'type'], 'workflowOutput')
  const filename = text(payload.filename, 'filename')
  const subfolder = payload.subfolder === undefined ? undefined : pathSetting(payload.subfolder, 'subfolder')
  const type = payload.type === undefined ? undefined : text(payload.type, 'type')
  if (type && !['input', 'output', 'temp'].includes(type)) throw new ComfyUIEnvironmentError('VALIDATION', 'type 无效')
  return { filename, ...(subfolder ? { subfolder } : {}), ...(type ? { type } : {}) }
}

function createComfyUIResourceIpc({ invokeEnvironment, invokeWorkflow, getEnvironmentManager, getWorkflowService, getWindows }) {
  const env = (operation, context) => invokeEnvironment(operation, context)
  const handlers = {
    'comfyui-environment-list': () => env((manager) => manager.list(), { operation: '读取 ComfyUI 环境列表' }),
    'comfyui-environment-current': () => env((manager) => manager.current(), { operation: '读取当前 ComfyUI 环境' }),
    'comfyui-environment-overview': (_event, payload = {}) => env(async (manager) => {
      const request = exact(payload, ['refresh', 'runtimeOnly'], 'overview')
      if (request.refresh !== undefined && typeof request.refresh !== 'boolean') throw new ComfyUIEnvironmentError('VALIDATION', 'refresh 必须是布尔值')
      if (request.runtimeOnly !== undefined && typeof request.runtimeOnly !== 'boolean') throw new ComfyUIEnvironmentError('VALIDATION', 'runtimeOnly 必须是布尔值')
      return manager.overview({ refresh: request.refresh === true, ...(request.runtimeOnly === undefined ? {} : { runtimeOnly: request.runtimeOnly }) })
    }, { operation: '读取 ComfyUI 环境概览' }),
    'comfyui-environment-disk-space': (_event, payload = {}) => env((manager) => {
      const request = exact(payload, ['path', 'requiredBytes'], 'diskSpace')
      return manager.diskSpace(text(request.path, 'path'), request.requiredBytes === undefined ? 0 : request.requiredBytes)
    }, { operation: '检查 ComfyUI 磁盘空间' }),
    'comfyui-environment-install': (_event, payload = {}) => env((manager) => manager.startInstallTask(environmentVersionPayload(payload, 'environmentInstall')), { operation: '安装 ComfyUI 环境' }),
    'comfyui-environment-update': (_event, payload = {}) => env((manager) => manager.startUpdateTask(environmentVersionPayload(payload, 'environmentUpdate')), { operation: '更新 ComfyUI 环境' }),
    'comfyui-environment-task-get': (_event, payload = {}) => env((manager) => manager.getTask(text(exact(payload, ['taskId'], 'taskGet').taskId, 'taskId')), { operation: '读取 ComfyUI 环境任务状态' }),
    'comfyui-environment-task-cancel': (_event, payload = {}) => env((manager) => manager.cancelTask(text(exact(payload, ['taskId'], 'taskCancel').taskId, 'taskId')), { operation: '取消 ComfyUI 环境任务' }),
    'comfyui-environment-verify': (_event, payload = {}) => env((manager) => { const request = environmentVersionPayload(payload, 'environmentVerify'); return manager.verify(request.environmentId, request.version) }, { operation: '校验 ComfyUI 环境' }),
    'comfyui-environment-activate': (_event, payload = {}) => env((manager) => { const request = environmentVersionPayload(payload, 'environmentActivate'); return manager.activate(request.environmentId, request.version) }, { operation: '激活 ComfyUI 环境' }),
    'comfyui-environment-delete': (_event, payload = {}) => env((manager) => { const request = environmentVersionPayload(payload, 'environmentDelete'); return manager.remove(request.environmentId, request.version) }, { operation: '删除 ComfyUI 环境' }),
    'comfyui-environment-get-paths': () => env((manager) => manager.getPaths(), { operation: '读取 ComfyUI 目录设置' }),
    'comfyui-model-migration-progress': () => env((manager) => manager.getModelMigrationProgress(), { operation: '读取工作流迁移进度' }),
    'comfyui-environment-set-paths': (_event, payload = {}) => env((manager) => { const request = exact(payload, ['environmentRoot', 'modelRoot'], 'setPaths'); return manager.setPaths(pathSetting(request.environmentRoot, 'environmentRoot'), pathSetting(request.modelRoot, 'modelRoot')) }, { operation: '保存 ComfyUI 目录设置' }),
    'comfyui-environment-runtime-action': (_event, payload = {}) => env((manager) => {
      const request = exact(payload, ['action', 'environmentId', 'version'], 'runtimeAction')
      const action = text(request.action, 'action').toLowerCase()
      if (!['start', 'stop', 'restart'].includes(action)) throw new ComfyUIEnvironmentError('VALIDATION', '不支持的 ComfyUI 运行操作')
      const target = request.environmentId !== undefined || request.version !== undefined
        ? environmentVersionPayload({ environmentId: request.environmentId, version: request.version }, 'runtimeAction') : {}
      return manager.runtimeAction(action, target)
    }, { operation: '执行 ComfyUI 运行操作' }),
    'comfyui-workflow-list': (_event, payload = {}) => invokeWorkflow((service) => {
      const request = exact(payload, ['refresh'], 'workflowList')
      if (request.refresh !== undefined && typeof request.refresh !== 'boolean') throw new ComfyUIEnvironmentError('VALIDATION', 'refresh 必须是布尔值')
      return request.refresh ? service.list({ refresh: true }) : service.list()
    }, { operation: '读取 ComfyUI 工作流列表' }),
    'comfyui-workflow-get': (_event, payload = {}) => invokeWorkflow((service) => { const request = workflowRequest(payload, 'workflowGet'); return service.get(request.workflowId, request.workflowVersion) }, { operation: '读取 ComfyUI 工作流' }),
    'comfyui-workflow-analyze-models': (_event, payload = {}) => invokeWorkflow((service) => service.analyzeModels(workflowAnalysisPayload(payload)), { operation: '分析 ComfyUI 工作流资源' }),
    'comfyui-workflow-check': (_event, payload = {}) => invokeWorkflow((service) => service.checkCompatibility(workflowRequest(payload, 'workflowCheck')), { operation: '检查 ComfyUI 工作流兼容性' }),
    'comfyui-workflow-install-models': (_event, payload = {}) => invokeWorkflow((service) => service.installModels(workflowModelInstallRequest(payload)), { operation: '下载 ComfyUI 工作流资源' }),
    'comfyui-workflow-uninstall': (_event, payload = {}) => invokeWorkflow((service) => {
      const request = exact(payload, ['workflowId', 'workflowVersion', 'modelRoot'], 'workflowUninstall')
      const identity = workflowRequest({ workflowId: request.workflowId, workflowVersion: request.workflowVersion }, 'workflowUninstall')
      return service.startUninstall({ ...identity, modelRoot: text(request.modelRoot, 'modelRoot') })
    }, { operation: '卸载 ComfyUI 工作流' }),
    'comfyui-workflow-uninstall-task': (_event, payload = {}) => invokeWorkflow((service) => service.getUninstallTask(text(exact(payload, ['taskId'], 'workflowUninstallTask').taskId, 'taskId')), { operation: '读取工作流卸载进度' }),
    'comfyui-workflow-parameter-options': (_event, payload = {}) => invokeWorkflow((service) => service.parameterOptions(workflowRequest(payload, 'workflowParameterOptions')), { operation: '读取 ComfyUI 工作流参数选项' }),
    'comfyui-workflow-run': (_event, payload = {}) => invokeWorkflow((service) => { const request = exact(payload, ['workflowId', 'workflowVersion', 'parameters'], 'workflowRun'); const identity = workflowRequest({ workflowId: request.workflowId, workflowVersion: request.workflowVersion }, 'workflowRun'); if (request.parameters !== undefined && (!request.parameters || typeof request.parameters !== 'object' || Array.isArray(request.parameters))) throw new ComfyUIEnvironmentError('VALIDATION', 'parameters 必须是对象'); return service.run({ ...identity, ...(request.parameters === undefined ? {} : { parameters: request.parameters }) }) }, { operation: '运行 ComfyUI 工作流' }),
    'comfyui-workflow-history': (_event, payload = {}) => invokeWorkflow((service) => service.history(text(exact(payload, ['promptId'], 'workflowHistory').promptId, 'promptId')), { operation: '读取 ComfyUI 工作流历史' }),
    'comfyui-workflow-output': (_event, payload = {}) => invokeWorkflow((service) => service.output(workflowOutputPayload(payload)), { operation: '下载 ComfyUI 工作流输出' }),
    'comfyui-workflow-queue': () => invokeWorkflow((service) => service.queue(), { operation: '读取 ComfyUI 工作流队列' }),
    'comfyui-workflow-cancel': (_event, payload = {}) => invokeWorkflow((service) => service.cancel({ promptId: text(exact(payload, ['promptId'], 'workflowCancel').promptId, 'promptId') }), { operation: '取消 ComfyUI 工作流' }),
    'comfyui-workflow-interrupt': (_event, payload = {}) => invokeWorkflow((service) => service.interrupt({ promptId: text(exact(payload, ['promptId'], 'workflowInterrupt').promptId, 'promptId') }), { operation: '中断 ComfyUI 工作流' }),
    attachProgressForwarding() {
      const forward = (payload) => {
        for (const win of (getWindows?.() || [])) {
          if (!win || win.isDestroyed()) continue
          win.webContents.send('task-progress', payload)
        }
      }
      const unbind = []
      const manager = getEnvironmentManager?.()
      const workflowService = getWorkflowService?.()
      if (manager?.onProgress) unbind.push(manager.onProgress(forward))
      if (manager?.onModelMigrationProgress) unbind.push(manager.onModelMigrationProgress((payload) => {
        for (const win of (getWindows?.() || [])) {
          if (!win || win.isDestroyed()) continue
          // A window can close after isDestroyed(); progress delivery must
          // never interrupt file migration or its post-commit cleanup.
          try { win.webContents.send('comfyui-model-migration-progress', payload) } catch {}
        }
      }))
      if (workflowService?.onExecutionEvent) {
        unbind.push(workflowService.onExecutionEvent((payload) => {
          for (const win of (getWindows?.() || [])) {
            if (!win || win.isDestroyed()) continue
            win.webContents.send('comfyui-workflow-event', payload)
          }
        }))
      }
      return () => unbind.forEach((dispose) => dispose?.())
    },
  }
  return handlers
}

module.exports = { createComfyUIResourceIpc }
