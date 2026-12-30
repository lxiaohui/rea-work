# EvaiCore 3.2.6 静态逆向分析

分析日期：2026-12-03（Asia/Shanghai）。目标：`C:\Program Files\EvaiCore`。产物：`C:\Users\host\Desktop\rea-work\EvaiCore-analysis`。

本轮确认的总体架构是 **Electron 主进程 + 外置 React 构建产物 + 本地 PyInstaller Python API 服务**。Electron 同时编排 Codex app-server、ComfyUI 环境、Computer Use、Canvas 文件仓库及更新器。渲染页面同时使用 preload/IPC 和本地 HTTP API，并非所有业务都经过 IPC。

本报告仅依据安装包、提取源码、字节码结构和只读文件元数据。没有启动、附加、调试目标，没有运行提取代码，没有向代码中的服务发出请求，也没有读取现有用户配置、数据库或会话。文中的“调用”“写入”“请求”均指代码实现的路径，**不代表本轮实际发生**。关键结论用证据别名引用，完整 REA Evidence ID 见末尾；工具未覆盖的语义由已提取源码逐行复核，并明确说明来源。

## 1. 目标身份与安装结构

| 项目 | 静态观察 | 证据与边界 |
|---|---|---|
| 主程序 | `EvaiCore.exe`，201,245,280 bytes，x64 PE32+；Windows ProductName `Evai 算界`，ProductVersion `3.2.6.0`，FileVersion `3.2.6` | E-PE；版本字段来自只读 Windows VersionInfo，另存 `artifact-observations.json`，不是 REA 资源解码结果 |
| 启动器 | 根目录 `Evai.exe` 与 `resources/launcher/EvaiLauncher.exe` 均为 529,256 bytes，SHA-256 相同，VersionInfo 为 `0.1.0` | 文件元数据和哈希；结合更新交接代码识别其用途，没有反编译启动器内部逻辑 |
| 应用包 | 实际存在 `resources/app.asar`，44,686,224 bytes；`package.json` 位于 ASAR 内，`name=evai`、`version=3.2.6`、`main=electron/main.js` | E-ASAR、E-EXTRACT；清单描述为 `AI design agent local desktop app` |
| 解包伴随目录 | 实际存在 `resources/app.asar.unpacked`，71 个文件，31,354,601 bytes | 文件盘点；原生扩展清单及哈希见 `static-index.json` |
| UI | `resources/react/dist`，358 个文件，38,719,584 bytes | E-UI-INVENTORY；生产 UI 不在 ASAR 中 |
| 后端 | `resources/server/dist/main/main.exe`，17,550,856 bytes；所在 main 目录 225 个文件，85,632,574 bytes | E-PY；识别为 PyInstaller CArchive/PYZ、CPython 3.12，详见第 4 节 |
| 辅助运行时 | `resources/codex`、`agent-toolchain`、`cua-node`、`codex-mcp`、`codex-skills`、`common` | 安装目录盘点与路径解析代码；这些是随包资源，是否已在用户目录激活需另查 |
| 更新配置 | `resources/update-channel.json` 为 `schemaVersion:1, channel:production`；存在 `runtime-update-public.pem` 和 launcher | 实际配置 + E-FEATURE 的更新代码 |

可用于后续比对的 SHA-256：

| 文件 | SHA-256 |
|---|---|
| `EvaiCore.exe` | `138185943aa547178340b5fbe105e0a01cfd83e4b764a4f82872d03ec034686e` |
| `resources/app.asar` | `f84f6e0f5d871acca702261f2eaec1337f86635f6a282239f8a52d6f446000a3` |
| `resources/server/dist/main/main.exe` | `8cc21d271817cbd86baf55d26568a599abd9c470d22019890e43d67cca7d4a96` |
| `Evai.exe` / `EvaiLauncher.exe` | `5d77dfd1f663abd648b2acd8579f9c5518ee51ae7fb353237c6b07f8c1f124fb` |

ASAR 盘点得到 3,740 个 occurrence（3,160 文件、580 目录），无 symlink、无已报告完整性矛盾；**ASAR 中声明的分块完整性没有被验证**。选取并提取了 210 个应用源码、配置和必要资源到 `sources/`，保留原包相对路径。未把所有 `node_modules` 当成业务源码分析。〔E-ASAR、E-EXTRACT〕

业务代码主要在 `electron/main.js`、`preload.js`、`ipcHandlers.js`、`electron/services`、`comfyui`、`modelscope`、`pin`、`common`，以及外置 UI 和 Python 的 `routers/services/models/utils`。`node_modules`、Chromium/Electron 文件、Python 第三方包、Codex/CUA 可执行运行时构成依赖边界。ASAR 中的 `electron/dist/gemin_service.js`、`.map` 和历史命名文件不能仅凭存在就判定为当前主入口；实际入口由 `package.json` 和主进程 import/注册路径确认。

主要依赖的 **package.json 声明范围** 包括 `electron-updater ^6.6.2`、`electron-store ^10.0.0`、`got 11.8.6`、`playwright ^1.52.0`、`playwright-extra ^4.3.6`、`sharp ^0.34.5`、`@iarna/toml 2.2.5`、`@streamparser/json 0.0.26`、`cos-js-sdk-v5 ^1.10.1`、`7zip-min ^2.1.0`、`yauzl ^2.10.0`、`proxy-agent 6.5.0` 等。这些范围不是对所有实际安装包版本的锁定证明。精确 Electron 版本未在本轮建立。〔E-EXTRACT；`static-index.json.packageSummary`〕

`app.asar.unpacked` 中确认的原生文件为 x64/ia32 `7zip-bin/.../7za.exe`、`@img/sharp-win32-x64/lib/sharp-win32-x64.node`、`libvips-cpp-8.17.3.dll`、`libvips-42.dll`。它们分别服务于解压和图像处理；未深入反汇编第三方库。Python `_internal` 和 Codex/CUA 等还存在各自原生运行时，不能将上述 5 个文件当作整个安装目录的全部原生组件。

## 2. 进程架构、启动与桥接

```mermaid
flowchart TB
    launcher["Evai.exe / EvaiLauncher.exe"]
    main["Electron main\nelectron/main.js"]
    ui["React renderer\nresources/react/dist"]
    preload["preload.js\nelectronAPI / electron"]
    py["Python main.exe\nFastAPI + Socket.IO + uvicorn"]
    canvas["Canvas repository worker\nworker_threads"]
    agent["Codex Agent service"]
    codex["Codex app-server 子进程\nJSONL stdio RPC"]
    cua["Computer Use service\nWindows helper / Sky REPL"]
    comfy["ComfyUI manager + workflow service"]
    engine["可配置 ComfyUI 子进程\nHTTP + WebSocket"]
    model["ModelScope client"]
    update["App updater + managed runtime updater"]
    disk["用户数据 / 材料目录\nJSON · TOML · JSONL · SQLite"]
    remote["Evai / 模型 provider / MCP\nModelScope / COS / Pin / 发布站点"]
    launcher -. "启动及更新交接（代码支持）" .-> main
    main -->|spawn --port，环境变量| py
    py -->|静态页面| ui
    ui -->|本地 HTTP / Socket.IO| py
    ui --> preload
    preload -->|invoke / send| main
    main -->|IPC reply / event| preload
    main --> canvas
    main --> agent
    agent --> codex
    agent --> cua
    agent --> comfy
    main --> comfy
    comfy --> engine
    main --> model
    main --> update
    update -. "pending-update.json" .-> launcher
    canvas --> disk
    agent --> disk
    py --> disk
    comfy --> disk
    model --> disk
    py --> remote
    py -->|ComfyUI HTTP / WebSocket| engine
    ui -->|账号 / 案例 / 官方配置| remote
    codex --> remote
    model --> remote
    comfy --> remote
    update --> remote
```

图为静态关系；虚线强调交接代码或启动器用途关联，不表示本轮观察了进程创建。Computer Use 的 helper 与 REPL 是分支，ComfyUI 引擎的位置和安装状态取决于配置。

### 2.1 启动顺序

1. `electron/main.js` 初始化日志、端口、单实例锁及服务注册；`Object.entries(ipcHandlers)` 统一执行 `ipcMain.handle`（约 823 行）。Pin 另行注册命令（约 782 行）。日志重定向到 `%USERPROFILE%/evai-log.txt`，超过 5 MiB 时轮换为 `.1`。
2. `app.whenReady` 注册请求头 hook 与 `evai-asset` protocol，取得 device/machine ID，在 Windows 上迁移或修复托管运行时，设置 capture 与 direct proxy，然后启动 Python。主进程用 `resources/server/dist/main/main.exe --port <port>` 创建子进程（514 行附近）；生产端口从 `EVAI_DEV_API_PORT` 或 57988 起选择可用值。
3. 传递 `UI_DIST_DIR=resources/react/dist`、`USER_DATA_DIR=app.getPath('userData')`、`DEFAULT_PORT`、`IS_PACKAGED`、内容版本等环境变量；生产 `BASE_API_URL=https://evai.app`，开发为本地服务。生成每次启动的 32 字节随机 `EVAI_LOCAL_API_TOKEN`，允许来源为当前 loopback origin。
4. 通过 `/api/health` 等待本地服务就绪，然后生产窗口加载 `http://127.0.0.1:<port>`（340 行）；开发窗口使用 `localhost:5174`。服务失败有重试、恢复、错误对话框/退出路径。`EVAI_API_BASEURL` 在主进程中设为当前本地 URL，供 worker 等调用。
5. 退出或安装更新时统一协调 Python、Agent、ComfyUI、安装任务、Computer Use 和 Canvas worker；更新准备中止后有重新启动 Python 的恢复路径。

以上为 `main.js` 可读源码静态追踪；入口/模块结构由 E-MAIN 支持，完整调用时序没有运行时证据。

### 2.2 窗口与 preload

主窗口为 1600×1000、无边框，加载 `preload.js`；`contextIsolation:true`、`nodeIntegration:false`，同时显式设置 `webSecurity:false`、`allowRunningInsecureContent:true`（`main.js:171–186`）。HTTP(S) 外部导航创建题为 `Evai Preview` 的独立 BrowserWindow，没有同一 preload（285 行附近）。Pin cookie 初始化还有隐藏 BrowserWindow，故不能用选中样本图中的窗口节点数推断应用总窗口数。〔E-MAIN、E-EXTRACT〕

`preload.js:17` 暴露 `window.electronAPI`，包装窗口、文件、剪贴板、capture、Canvas、Agent、Computer Use、ComfyUI、ModelScope、更新等方法及事件订阅；`preload.js:406` 另外暴露 `window.electron.invoke(channel,payload)` 和 `.send(channel,payload)` 通用接口。后者不是固定 channel 白名单。实际权限仍取决于各主进程 handler 的校验，不能仅凭前者的窄包装认定整个桥接仅允许预定 channel。〔E-MAIN；提取源码复核〕

选定 7 个 JS 文件的结构分析解析成功，观察到 2 个 bridge API、255 次 API member 暴露观察、264 次 IPC 操作、248 个字面量 channel。它们是**本次选中范围和工具计数口径**，不等于全部业务接口数。绝大部分 handler 经对象合并和动态遍历注册；自动图的 unpaired channel 和一次 `comfyui-workflow-run` trace 未命中，不能证明 handler 缺失。另存的 `ipc-literal-index.json` 含 411 次字面量候选命中，仅用于导航，不是完备调用图。〔E-MAIN、E-TRACE〕

本地 token 由主进程 `onBeforeSendHeaders` 对匹配 loopback 主机和当前端口的 HTTP/WS 请求加入 `X-Evai-Local-Token`（104–132 行附近）；源码没有把原值作为 preload getter 返回。Python 的本地鉴权线索与此相互呼应，具体豁免规则和跨窗口实效仍需动态核对。不要将它与远端账号凭据混为一谈。〔E-MAIN、E-PY-AUTH〕

## 3. 核心功能路径

以下链路结合 REA 的模块结构与原始提取源码复核；每条均限定为实现路径。UI 的细分入口和 Python 的常量级证据分别见第 4、5 节及模块补充文件。

### 3.1 Agent 会话、工具、MCP 与技能

**入口 → preload/IPC → `codexAgent/ipc.js` → `service.js` → Codex app-server stdio → provider/MCP → 事件与索引。**

`codexAgent/ipc.js:209–330` 提供 thread/turn、设置、模型 catalog、MCP、skills 等 handler；preload 包装的 channel 包括 `codex-agent-start-thread`、`codex-agent-send-turn`、`codex-agent-steer-turn`、`codex-agent-interrupt-turn`。`ipc.js:159–205` 将结果和服务事件通过 `codex-agent-event` 传给渲染端。Canvas 场景解析 workspace/project，部分工具 request/response 有 sender/mainFrame 校验；其他 channel 可查本地 IPC 索引和 handler 对象键。〔E-AGENT、E-MAIN；`preload.js:203–226`〕

`service.js:2286–2350` 读取 provider、写 Codex 配置、聚合动态工具并启动 app-server；`appServerClient.js:190–218,244–294` 创建 `app-server --stdio --strict-config` 子进程，stdin/stdout 传 JSONL 请求、响应和事件。`service.js:4842–4892` 使用 `thread/start`；`5371–5574` 使用 `turn/start`，活跃 turn 时可 `turn/steer`；另有恢复、中断、rename/delete/archive。这些是本地 RPC 方法名，不是 HTTP endpoint。〔E-AGENT；函数及行号复核〕

动态工具分派在 `service.js:3458–3580`，包括 workflow list/get/run、Canvas import_assets、图片/视频生成、Computer Use、bundled imagegen、MCP 映射或 `mcpServer/tool/call`。技能/MCP 发现使用 `skills/list`、`mcpServerStatus/list`；配置变更可触发 `config/mcpServer/reload`，OAuth 入口调用 `mcpServer/oauth/login`。preset/教程/下载 URL 的存在不表示相关软件已经启动或授权。〔E-AGENT、E-EXTRACT〕

配置读取候选包含显式路径、`CONFIG_PATH`、`<userData>/config.toml` 和开发目录配置；生成运行配置位于 `<userData>/runtime/codex-agent/home/config.toml`，含 provider/base URL、model、responses wire protocol、MCP/skills 和凭据环境变量引用。源码明确写 `approval_policy="never"`、`sandbox_mode="danger-full-access"`，`thread/start` 也传对应策略；这是配置事实，不证明任何实际工具调用已获系统权限或已执行。官方 provider 可由 renderer 的运行时配置同步进来，并不是永远固定在安装包中的一个模型地址。〔E-AGENT；`configWriter.js:108–201`、`providerConfig.js`；E-FEATURE〕

索引 `projects.json` 是 schema version 2 的 JSON，原子写入并有 `.bak` 恢复；timeline 在索引内保留最近 500 条。app-server home 另有 `sessions` / `archived_sessions` JSONL。默认新项目候选路径为 `<Documents>/Evai/默认项目`。用户实际目录、session 内容及 provider 配置未读取。〔E-AGENT；`paths.js`、`indexStore.js:96–185`〕

### 3.2 Computer Use

**Agent 动态工具 → `dynamicToolBridge` → 串行队列/审批 → `computerUse/service` → Windows helper 或 Sky REPL → 状态/截图结果。**

`dynamicToolBridge.js:18–100` 定义动作 schema、全局串行队列、每次最多 20 步并返回窗口状态/截图。`service.js:85–130` 优先 Windows helper，缺少 helper 时使用内嵌 Node REPL/Sky；`windowsHelperClient.js:22–42,73–103` 通过 JSONL RPC 通信。Sky 支路用 JSON-RPC `tools/call` 的 `js` 工具执行生成的 API 代码。runtime resolver 支持安装资源与托管 cache 候选，Windows helper 候选为 `@oai/sky/bin/windows/codex-computer-use.exe`。〔E-AGENT、E-EXTRACT；补充源码复核〕

`orchestrator.js`/`policy.js` 根据动作和已有授权发审批事件；选择 always 可将 appId 授权保存至 `computer-use-approvals.json`。状态修改要求上一次窗口状态 token 匹配，操作后 token 失效（`service.js:187–245`）。`nativePipeHost.js` 虽实现四字节小端长度前缀 JSON framing，但当前服务启动引用的是 `WindowsHelperClient`；没有找到其为该启动路径实际 transport 的证据。两条传输不能合并描述。〔E-AGENT；`agent-storage-notes.md` 说明哪些补充模块仅人工复核〕

preload 另有直接控制入口，例如 `computer-use-list-windows`、`computer-use-get-window-state`、`computer-use-click`、`computer-use-type-text`、`computer-use-resolve-approval`，事件通过 `computer-use-event` 返回；它与 Agent 动态工具入口汇合到同一服务。〔E-MAIN、E-EXTRACT；`preload.js:172–196`〕

### 3.3 Canvas、素材与项目文档

**Canvas 页面 → Canvas IPC → `canvasRepositoryWorkerClient` → worker 白名单方法 → repository/document store → JSON/文档块/素材 → IPC 结果、`evai-asset` 读取。**

worker client 配对带 id 的请求/响应，`canvasRepositoryWorker.js:12–20` 按白名单串行访问 repository。`canvasProjectRepository.js:185–220` 默认根为 `<userData>/canvas`，可改为明确的绝对 storageRoot；项目文件是 `projects/<id>/project.json`（463 行附近），另有项目/资源索引、设置和 runs。写入采用临时文件、fsync、rename，保存有 revision 检查。〔E-AGENT；Canvas 源码〕

具体桥接包括 `canvas-project-list/create/read/save/rename/delete`；流式写入使用 `canvas-project-write-begin/append/commit/abort`，流式读取使用 `canvas-project-read-begin/chunk/end`，由 preload 对应方法 invoke 并等待结果。〔E-MAIN、E-EXTRACT；`preload.js:106–122`〕

`canvasProjectDocumentStore.js` 支持版本 2 `canvas-stream`、256 KiB chunk、按 hash 命名的 `projects/<id>/documents/<hash>.json` 及 `.refs` JSONL，含 revision、thumbnail、documentRef，并有旧内联文档迁移。不能因此断言用户已有项目全是 v2。此 repository 的持久化是文件结构，不能与 Python 的 SQLite 数据库合称一个数据库。〔E-AGENT〕

素材目录可通过本地 `/api/settings/my_assets_dir_path` GET/POST 获取或设置，worker 显式携带本地 token，检查 HTTP 成功和 JSON `success`/绝对路径。`materialsStorage.js` 使用 `.evai-canvas-storage.json` marker 与 `<userData>/canvas-storage-location.json` locator，并有分阶段复制、校验、回滚/恢复 receipt。`canvasMediaRequestStore.js` 把 request 和 recovery envelope 分别放在 `media-requests`、`recovery-envelopes` 下，按 hash 命名 JSON，可把大请求外置并引用。后两类补充结论由 E-EXTRACT 源码人工复核，不冒称已建立自动完整数据流图。〔E-AGENT、E-EXTRACT〕

### 3.4 ComfyUI 环境与工作流

**环境/工作流 UI 或 Agent 工具 → preload 的 `comfyui-*` IPC → `comfyui/ipc.js` → environment manager / workflow service → 环境仓库、本地 ComfyUI HTTP/WS → 状态和进度事件。**

环境 handler 包括 list/current/overview/install/update/task/cancel/verify/activate/delete/get/set paths/runtime-action；工作流 handler 包括 list/get/analyze/check/install-models/uninstall/parameters/run/history/output/queue/cancel/interrupt。payload 做键集合和类型校验。任务进度使用 `task-progress`，另有 `comfyui-model-migration-progress`、`comfyui-workflow-event`。〔E-FEATURE；`comfyui/ipc.js`〕

`comfyui-workflow-run` 把 workflowId/version/parameters 传给 `ComfyUIWorkflowService.run`（977–1023 行）：取得 release/API 文档 → 兼容性检查 → 确认 active environment 稳定 → 注入参数 → 建立 WS → POST `<baseUrl>/prompt`，JSON 为 `{prompt,client_id}`。验证 HTTP/官方 error/prompt_id 后返回 queued、promptId、number、workflowKey 等。后续查 `/history/<id>`、`/queue`；输出 `/view?filename&subfolder&type`，图片上传 `/upload/image` FormData；取消向 `/queue` 发送 delete id，打断向 `/interrupt` 发送 prompt_id。〔E-FEATURE；`comfyUIWorkflowService.js:977–1110,1383–1526`〕

WS URL 为 `/ws?clientId=...`；解析 JSON execution_start/executing/success/error/interrupted 等状态并发事件，忽略二进制 preview。默认候选 API `http://127.0.0.1:8188`，最终取 managed active runtime 信息；本轮没有证明该端口正在监听。队列为空也不会直接当作成功结束，代码会重读 history。〔E-FEATURE〕

环境状态放在 `<userData>/comfyui-environments/{registry.json,tasks.json,paths.json}`；另有 `disk-reservations.json`、进程 lease，环境目录有 `environment.json` marker。可配置 environmentRoot/modelRoot，默认空值不表示环境已安装。安装路径含下载、hash 验证、解压、staging/激活和任务恢复，启动由 supervisor 生成 spawn plan 后创建环境进程；Windows 停止/检查还用 taskkill、nvidia-smi 等。〔E-FEATURE、E-EXTRACT；`comfyUIEnvironmentManager.js:218–220,723`、`comfyUIManager.js:3485–3498`〕

工作流 catalog 默认 ModelScope `lmh2025/evai-workflows`，revision master；缓存 `workflow-catalog/last-verified.json`。按 `workflows.json`、`details/<id>/<version>/manifest.json`、`documents/<id>/<version>/{api,ui}.json` 取数据，文档按 catalog 提供的 SHA-256 检查并校验 schema，失败可读缓存并标 stale。环境 catalog 默认 `lmh2025/ComfyUI_0829` 的 `catalog.json`，另有环境缓存。这里的 verified 是相对于 catalog 的 hash/schema 校验，不能当作独立签名信任。〔E-FEATURE；catalog repositories〕

ComfyUI 联网配置由 `comfyUITunnelConfig.js` 从 COS 的 `comfyui-tunnel-config.json` 获取，10 秒超时、30 秒内存 cache，失败可使用 stale cache；里面定义 pip/HF/manager 镜像、bypass hosts、tunnel endpoint/whitelist。manager 可 spawn Windows `gost.exe` 并在 loopback 端口提供代理，再按域名路由。提取资源里存在含 userinfo 的 `tunnel.local.json`；在选取的 Electron 源码范围搜索不到对该文件名的引用，当前 resolver 实现是远端请求，故**不能把其中地址/凭据认定为当前有效代理配置**。报告不展示其 userinfo。〔E-EXTRACT；`comfyUITunnelConfig.js:99–203`、`comfyUIManager.js:306–343,2432–2519`〕

### 3.5 ModelScope 文件、模型与上传任务

**preload 的 ModelScope 方法 → `modelscope/ipc.js` → `modelScopeClient` → got / 下载流 / LFS → 本地文件和异步 job → 结果与 progress。**

默认 `https://www.modelscope.cn/api/v1`；登录检查 POST `/login`，JSON `AccessToken`；保存原始用户 token，网站 session 响应不替代原 token。受信 URL 请求带 Bearer、`m_session_id` cookie、`x-request-id`，有 30 秒超时、重试、API body 解包和错误清理。`safeStorage.encryptString/decryptString` 原子保存 `<userData>/modelscope/token.bin`；加密不可用则 memory-only，并返回 persisted=false。〔E-FEATURE；`modelScopeClient.js:376–423,545–585`；`ipcHandlers.js:253`〕

支持 repo/files/revisions/create/delete/tag/commit/LFS/resolve/download/upload。resolve URL 为 `/{models|datasets}/{repo}/resolve/{revision}/{file}`，分段编码；readFile 返回 UTF-8/size/hash，默认上限 5 MiB。上传校验允许路径根/原生选择文件、hash 与文件变更；大于 5 MiB 或模型/媒体等扩展走 `/api/v1/repos/.../info/lfs/objects/batch`，再按响应 transfer 地址上传和可选 commit；小文件可作 base64 commit。〔E-FEATURE；`modelScopeClient.js:741–743,1685` 等〕

异步 job 的 accepted 不等于 completed，可轮询和取消，通过 `modelscope-progress`/`task-progress` 返回进度；文件夹上传还使用 `.modelscope-folder-manifest.json`、`.modelscope-recovery.json`，可选 chunk manifest。没有进行真实登录、上传或远端校验。〔E-FEATURE〕

### 3.6 图库与内容发布

Pin 图库：`pin:*` IPC → `registerPinCommands.js` → 懒初始化 cookie → `pinStore.js` → `https://api.znztv.com` fetch → JSON 返回。命令包括 `pin:home-images`、`pin:search-images`、`pin:get-detail`、collection/recommend、cookie status/clear。初始化时隐藏窗口访问 `https://pin.znztv.com`，临时 partition `evai-pin-<UUID>`，等待页面条件、读取 session cookies 后销毁窗口。cookie/device 数据保存于 electron-store 名为 `pin-cookies` 的配置。〔E-EXTRACT；`pin/registerPinCommands.js:73–187`、`browserAutomation.js`、`pinStore.js:53,501–525`〕

可定位请求包括搜索 `/pcsearch/ins/result`、首页 `/pcsearch/ins/recommend/homeImage`、详情 `/ins/api/ins/detail`、相关 `/ins/api/ins/relatedCase`、collection `/ins/api/coll/content`；代码构造 cookie/origin/device 等请求头。上述实现由提取源码人工复核，未被选中结构图逐个覆盖；不能据此声称已取得图库内容或现有用户 cookie。

社媒发布：`publishPost` IPC（`ipcHandlers.js:554`）按 xiaohongshu/bilibili/youtube 分派；Playwright 使用 `<userData>/browser_data` 的 persistent Chrome context（702–710 行），`headless:false`。小红书分支进入 `https://creator.xiaohongshu.com/publish/publish`，填写文件/标题/tags 等；Bilibili 分支进入 `https://member.bilibili.com/platform/upload/video/frame` 并处理文件选择等；YouTube 分支只确认进入 `https://www.youtube.com/upload` 并等待，不能描述为已实现完整发布。没有启动浏览器或发布内容。〔E-MAIN、E-EXTRACT；`ipcHandlers.js:734–949`〕

### 3.7 应用与托管运行时更新

**更新 UI → `app-update-get-state/check/download/quit-and-install` → `appUpdateService` → generic electron-updater 与 runtime updater → 下载/验证/staging → 协调退出 → launcher 安装交接。**

安装配置选 production，优先读取 `resources/update-channel.json`，然后才取 option/env。COS 基础目录为 `https://eva-1313581156.cos.ap-nanjing.myqcloud.com/Eva%E7%9B%B8%E5%85%B3/client_2026`；production feed 是 `/app`，policy 是 `/latest.json`；test 对应 `/app_test` 与 `/latest_test.json`。〔E-FEATURE；`updateChannel.js`〕

Windows packaged 模式使用 generic updater，按需生成 `<userData>/evai-updater/app-update.yml`；设置 `autoDownload=false`、`autoInstallOnAppQuit=false`、`disableWebInstaller=true`。check 先探测 `latest.yml`，再调用 checkForUpdates；下载发 state/progress 事件。旧 IPC/contentUpdateCheck 保留兼容别名，不能据此断言旧的内容热更新路径仍在使用。〔E-FEATURE；`appUpdateService.js:123–162,459–502,630–725`〕

托管 runtime 更新先取得 `runtime-update.json` 与 `.sig`，对排序规范化 JSON 用随包公钥 `crypto.verify(null,...)` 验签，再检查 schemaVersion/appVersion、entry id/version/url/sha256/size，下载后校验大小/hash、7zip 解压至 staging、验证 runtime、提升为 active。托管 ID 为 codex、agent-toolchain、cua-node；状态根为 `%LOCALAPPDATA%/Evai/runtimes/active.json`。此签名过程与 ASAR integrity/fuse 是两件事。〔E-FEATURE；`runtimeUpdateManifest.js`、`managedRuntimeUpdater.js`、`managedRuntimeStore.js`〕

quit-and-install 检查已下载状态及 installer path，先协调停止服务；优先写 `%LOCALAPPDATA%/Evai/Launcher/pending-update.json`（installer/installDir/corePid/version），然后 detached spawn launcher `--apply-update <statePath>`；不可交接时退回 autoUpdater.quitAndInstall。静态已确认交接协议，安装器和 launcher 的内部行为没有验证。〔E-FEATURE；`launcherHandoff.js:55–90`、`appUpdateService.js:840–873`〕

## 4. Python 后端静态证据

### 4.1 服务入口与证据边界

后端 `main.exe` 是 PyInstaller CArchive/PYZ 交付物，含 CPython 3.12 代码；工具所称“PyInstaller 2.1”是容器格式识别，不能据此确定构建工具发行版本。已提取 103 个业务 pyc，复用 49 条成功保留的 `inspect_python_pyc` 记录；导航索引为 `backend-evidence-index.json`，完整说明为 `backend-notes.md`。〔E-PY、E-PY-EXTRACT〕

**本节只有代码对象、符号、常量与字节码长度/hash，没有反编译源码或指令控制流。** 下文函数和请求路径的对应是同一代码对象及模块内的静态关联；`:行号` 为 pyc `firstlineno` 元数据，不是恢复源码的语句行。不能仅凭名称排列断言调用顺序、条件覆盖或运行成功。长 SQL 常量的截断部分不补写。

`backend-pyc/main` 的 `main.py` 模块包含 FastAPI、LocalAuthMiddleware、socketio.ASGIApp、uvicorn.run、include_router，及 `127.0.0.1`、`--port`、57988。`initialize:65` 关联配置初始化和 broadcast_init_done；`lifespan:73` 关联工作流/媒体模型种子、媒体任务 resume_pending/suspend。`serve_react_app:131`、`serve_react_static_or_spa:156` 关联 index.html、FileResponse 和路径 resolve/parents 检查；模块声明 `/assets`、`/{path:path}`、`UI_DIST_DIR`。`health_check:140` 说明为 Electron readiness 检查，引用 PID、CONTENT_SERVER_VERSION、UI_DIST_DIR、USER_DATA_DIR、IS_PACKAGED。上述与第 2 节 Electron 启动代码吻合；实际监听与初始化次序仍未知。〔E-PY-MAIN〕

`services/local_auth.pyc` 声明 `x-evai-local-token`、`EVAI_LOCAL_API_TOKEN`、`EVAI_ALLOWED_ORIGINS`；`allowed_origins:15` 含 loopback 和开发 origin，`is_authorized:32` 引用 hmac.compare_digest、token header、origin 集合，`LocalAuthMiddleware.__call__:58` 处理 HTTP scope/headers。Socket.IO connect 也引用同一鉴权函数。可确认存在本地鉴权组件，无法由符号表确认所有请求均覆盖或已拒绝。〔E-PY-AUTH、E-PY-WS〕

### 4.2 LLM 与配置通路

结合第 5 节 renderer，可建立如下**静态对应**：提示词/图片工具 → 本地 `POST /api/llm/chat` → `routers/llm_router.pyc:simple_llm_chat:132` → 模型配置/模型工厂/SDK → 内容归一化 → renderer 取 `.content`。后端不经过 preload；请求鉴权依赖本地 HTTP 通路。

`SimpleLLMChatRequest:30` 声明 text_model、prompt、system_prompt、input_images、temperature；`simple_llm_chat` 同时引用 require_text_model_config、create_text_model、SystemMessage/HumanMessage、ainvoke/invoke、_normalize_ai_content，以及连接/超时/HTTP 异常和 `LLM request failed`。`_read_image_as_data_url:43` 关联已有 data URL、本地 `/api/file/`/asset、HttpClient.get 远程图片及 base64 组装。Anthropic/Google 工厂分支和 reasoning 参数适配存在，但没有导入成功或供应商请求发生的证据。〔E-PY-LLM；工厂和 reasoning 的具体 ID 见 backend 索引〕

`routers/config_router.pyc` 声明 `/api/config`、`/exists`、`/evai-official`、`/evai-official/route`、`/test`、`/models/discover`、`/test-model`。`update_config:193` 关联 Request.json、模型校验、config_service.update_config、tool_service.initialize；`update_evai_official_config:165` 关联官方配置与路由初始化；`select_evai_official_route:181` 读取 baseUrl。配置测试说明明确预定发最小推理请求，模型发现/测试也关联 probe/validate 函数，**本轮没有调用这些接口**。〔E-PY-CONFIG-API〕

`services/config_service.pyc` 声明 CONFIG_PATH、config.toml、USER_DATA_DIR、user_data/files，初始化/更新关联 TOML loads/dump 和文件读写。ProviderConfig 含 url/api_key/max_tokens/models/provider_type/enabled，ModelConfig 含工具、视觉、embedding、reasoning、web_search 及媒体协议能力字段。可确认配置结构中有凭据字段；真实值、选中的 provider、落盘加密均未确定。〔E-PY-CONFIG〕

### 4.3 媒体生成与 ComfyUI 的另一条入口

`routers/media_generation.pyc` 声明 `/api/media` 下 upload-cos、upload、generate、tasks 和 `/tasks/{task_id}`。MediaGenerateRequest 含 task_id/canvas_id/model/prompt、比例/分辨率/数量/时长及图片、视频、音频输入。`generate_media:167` 关联 task store 的 get/create/resume_pending，嵌套 job 分别关联 cloud workflow、ComfyUI workflow、model tool；这是统一 API 分流设计的证据，不能从符号表还原准确分支条件。上传函数关联 COS 或本地 save_assets_bytes、`/api/file/` 返回路径。〔E-PY-MEDIA〕

`services/media_generation/service.pyc:generate_media_with_model_tool:120` 关联模型配置、provider key 轮换、official route、协议候选、输入上传、MediaRuntime、adapter.generate、normalize_media_assets 与 checkpoint。`tasks.pyc` 声明 localmanus.db、sqlite3、media_generation_tasks，`_persist:109` 常量为 `INSERT OR REPLACE INTO media_generation_tasks (task_id, payload) VALUES (?, ?)`，payload 关联 json.dumps/loads。字段含 status/assets/error/created_at/updated_at/upstream/descriptor；状态含 pending/running/completed/failed/cancelled。恢复函数及“不自动重新生成”文案存在，实际恢复、取消和协议回退触发条件需验证。〔E-PY-MEDIA-SERVICE、E-PY-TASKS〕

Python ComfyUI 路径与 Electron workflow service 并存：`routers/evai_render.pyc` 声明 `/api/evai_render/comfyui/{status,media-model/run,run}` 与 `/api/evai_render/start`；`_run_render_job:631` 关联 DB workflow、run_registered_comfy_workflow、asset、PNG metadata、broadcast_session_update，事件名 `evai_render_result`。`routers/comfyui_execution.pyc` 保留以下请求/响应关联：

| 函数定位 | 常量与名称支持的行为 |
|---|---|
| check_comfy_server_running:46 | HttpClient.get，`/api/prompt` |
| WorkflowExecution.connect:256 / queue:271 | websockets.connect，`/ws?clientId=`；HttpClient.post，`/prompt`，prompt_id/node_errors |
| watch_execution:311 / on_message:362 | WebSocket JSON、prompt_id、`/history/`；status/executing/execution_cached/progress/executed/execution_error |
| on_status/on_executing/on_progress/on_executed | send_context_event、tool_call_progress、images/gifs 输出 |
| format_image_path:358 / upload_image:487 | `/view?` + urlencode；`/upload/image`、大小限制和响应 name |

此表是协议实现材料，不证明请求已发出或完整执行顺序。环境模块声明默认 `http://127.0.0.1:8188`、registry.json、active_environment、active_comfyui_api_url；当前环境未读取。〔E-PY-RENDER、E-PY-COMFY；环境 ID 见 backend 索引〕

### 4.4 返回事件与数据库边界

`routers/websocket_router.pyc:connect:13` 关联 headers/origin、is_authorized、add_connection、sio.emit 与 `connected`。`subscribe_session:32` 关联 session_id 校验、enter_room、get_recent_session_events 及 session_subscribed/session_update/session_subscription_error；有 invalid_session_id、subscription_limit_reached 文案，另有 unsubscribe_session/leave_room、ping/pong。服务层保留 event_id、recent session events、broadcast_session_update/broadcast_init_done。它支持“本地业务操作 → session 事件 → 页面”的设计关联；房间隔离、重连补发和上限未动态验证。〔E-PY-WS、E-PY-WS-SERVICE〕

`services/db_service.pyc` 含 sqlite3/aiosqlite、localmanus.db、WAL、synchronous=NORMAL、busy_timeout=10000、foreign_keys=ON、db_version/MigrationManager。可定位 save_canvas_data/get_canvas_data、comfy_workflows/comfy_media_models、image context cache；迁移代码含 chat_sessions.canvas_id → canvases(id) 和 workflow_key。部分长建表 SQL 被工具截断，**不能交付完整 DDL，也不能认定当前数据库已应用这些迁移**。Electron Canvas 文件仓库与这些后端/旧 Canvas 表需分别跟踪。settings 服务声明 settings.json/JSON，写入关联 Lock、临时文件、flush/fsync、os.replace；asset 服务含目录迁移、复制、bytes 保存/cleanup。〔E-PY-DB、E-PY-SETTINGS；model/migration/asset 细项见 backend 索引〕

## 5. React 入口、页面与前端数据流

`resources/react/dist/index.html` 的标题为 Evai算界，入口模块是 `assets/index-DQVIfDpa.js`，mount 为 `#root`。HTML 声明 `https://cloud.umami.is/script.js`；加载成功与实际 telemetry 未观察。Vite 构建内混有 React、Axios、TanStack Router/Query、状态 store、i18next 和组件库。`config.js` 只是空 `window.__RUNTIME_CONFIG__` 默认初始化，不能单凭注释推断桌面使用 Docker。〔E-UI-INVENTORY、E-UI、E-UI-MAIN〕

页面导航包含 Evai X `/codex`、无界画布 `/infinite-canvas`、图库 `/pin`、案例 `/case`、历史 `/assets`；route tree 另声明 `/tool`、`/realtime`、`/pro`、`/login`、`/favorites`、`/agent_studio`、`/comfyui-workflow-publisher` 等。无界画布有 projectId 子路由。REA 空 routes 投影不是“无路由”证据。主 bundle 3.84 MB 触发 alias state 限制，以下细节来自指向明确的脱敏源码切片，UTF-16 字符偏移保存在 `renderer-source-excerpts.json`。〔E-UI、E-UI-MAIN；`renderer-notes.md`〕

### 5.1 登录、账号与签名 API

**登录页 → renderer Axios → `https://www.openevai.com/api`**，此链路不是主进程 IPC 代理：短信 `/user/p1/sms/send`、`/user/p1/sms/login?source=2`，账号密码 `/user/p1/accont/login`，微信扫码 `/wx/getQRCode`、轮询 `/wx/cheakScan?source=2`，以及 userInfo/VIP/logout。代码在成功响应后设置 token、刷新账号并跳转。Axios 设置 30 秒、`withCredentials:true`，附 `satoken` 与 `X-Evai-Machine-Id`；localStorage key `evai_auth_token` 持久化 renderer token。HTTP 401 清理 token。所有这些只是构造/处理路径，未提交登录。〔E-UI-MAIN；`login-*.js` 和主 bundle 的 auth/http wrappers〕

renderer 还有订单、额度、兑换码、案例检索 client；案例 API 基址 `https://case-api.openevai.com/api`，使用 credentials、`satoken`、machine ID 与 `X-Evai-Source:client`。这些不能与本地 API 混淆。源码另有 HMAC-SHA256 签名 client，按 timestamp/nonce/method/path/body hash 生成请求头；所需硬编码 secret 未在报告或切片中显示，不能由其存在推定服务端授权或接口已调用。〔E-UI-MAIN〕

### 5.2 Canvas 页面、收藏和 Agent Studio

页面 store 把编辑 project/document 以约 400 ms debounce 送入 `electronAPI.canvasProject*`，读取 revision，遇 CONFLICT 重读并只重试一次；repository 协议支持 list/create/read/save/rename/delete 和 Begin/Chunk/End 流式文档传输。落盘布局由主进程 Canvas repository 进一步确定，见 3.3。〔E-UI-MAIN、E-UI、E-AGENT〕

收藏 service 将图库/案例/本地素材标准化去重，走 asset store 的 collect/cancel 接口；媒体读取有 25 MiB 级限额和本地 blob 包装入口，底层磁盘路径需结合主进程核对。Agent Studio 的 ReactFlow 图 JSON 用 localStorage `agent-studio-graph` 存取，默认图和 system prompt/knowledge/tools/handoffs 编辑 UI 可见；未发现足以确认图执行 backend 的链路，不能由页面名认定存在多 Agent 执行引擎。〔E-UI〕

### 5.3 官方模型设置、提示词、屏幕和工作流预处理

设置页可 fetch 远端官方模型配置 JSON：`https://eva-1313581156.cos.ap-nanjing.myqcloud.com/Eva%E7%9B%B8%E5%85%B3/js/evaiOfficialLlm_1.json`，归一化 provider/model/image/video/media base URL 后同步到本地 `POST /api/config/evai-official` 与 `electronAPI.setEvaiOfficialLlmConfig` 两处。真实远端内容和当前账号配置未读取。默认 OpenAI/Gemini URL 属于可选配置值，不是实际选中的端点。〔E-UI-MAIN、E-FEATURE〕

图片编辑/实时提示词工具读取 `GET /api/list_models` 并以 `POST /api/llm/chat` 发送 `{text_model,prompt,system_prompt,input_images,temperature:0}`；取 `.content`，失败回退提示词。实时屏幕输入优先通过 `getDesktopSources()` 选择窗口/屏幕，再 `getUserMedia` 捕获 Electron desktop source；browser fallback 调用 `getDisplayMedia`。选定区域截图编码为 PNG data URL 并传给图像编辑/ComfyUI Workflow 输入；localStorage `_mixlab_share_screen` 保存的是选区矩形 JSON，不能由此声称屏幕录像被持久保存。工作流 preprocessing 对 data URL POST `/api/comfyui-workflow/preprocessing-images`，返回资源 URL；普通 HTTP(S) URL 可原样通过。未请求屏幕权限、未采集图像或发起生成。〔E-UI-MAIN、E-UI〕

renderer 声明的主要本地 storage key 还有 IndexedDB `react-query-db`/`cache`、`evai_canvas_settings_modes`、`text_model`、`preferred_media_models_v1`、`disabled_tool_ids`、`known_tool_ids`、`reasoning_effort`、`vite-ui-theme` 与 workflow publisher 偏好。存储键仅说明代码设计，不提供用户当前值。〔E-UI-MAIN〕

### 5.4 主 bundle 与 route 覆盖边界

独立 chunk 包含 login、project canvas、tool、realtime、agent_studio、收藏、ImageManager 和 workflow gallery 等页面。第三方 SDK 中的域名字符串不视为 Evai 当前配置。主 UI bundle alias 分析不完整，REA 未找到的 route 或调用不能证明不存在；renderer 补充细节和 57 个脱敏切片见 `renderer-notes.md`、`renderer-source-excerpts.json`。〔E-UI-INVENTORY、E-UI、E-UI-MAIN〕

## 6. 网络边界与请求地址

本节所有条目均是**代码声明或请求构造**。没有流量、DNS/TLS 记录、响应体或访问成功证据；本轮也没有主动访问这些 URL。动态配置返回地址、LFS transfer 地址、MCP/provider 自定义 URL 不能由安装包枚举穷尽。

| 地址/类型 | 代码中的用途与构造 | 静态证据/限制 |
|---|---|---|
| `http://127.0.0.1:<可用端口>`，起点 57988 | Python 本地页面/API，health、settings、LLM/media、Socket.IO；主进程和 worker 增加本地 token | E-MAIN、E-PY、E-PY-AUTH；不等于本轮观察的监听 |
| `https://www.openevai.com/api` / `https://case-api.openevai.com/api` | renderer auth/account/order 和案例 API | E-UI-MAIN；无请求观察 |
| `https://evai.app` | packaged Python spawn 的 BASE_API_URL 环境值 | E-MAIN；`main.js:465–468`；实际使用该值的请求未知 |
| renderer relative `/evai-api` 与 `https://www.openevai.com/evai-api` | 签名业务 client 的基址分支/服务端地址声明 | E-UI-MAIN、`renderer-notes.md`；实际代理路由和请求未知 |
| `119.45.176.96` | `common/evaiClientHeader` 的 host 匹配规则；Electron hook 对该主机附 `X-Evai-Client`，值隐藏 | E-EXTRACT、E-MAIN；单独的 host 声明不能证明某功能实际访问它 |
| COS `.../client_2026/app`、`latest.json` | electron-updater feed / 版本策略；test 分支另行选择 | E-FEATURE；`updateChannel.js` |
| COS `.../client_2026/comfyui-tunnel-config.json` | ComfyUI remote JSON 配置；随后决定镜像/隧道地址 | E-EXTRACT；源文件有明确 GET 构造，远端返回值未获取 |
| COS `.../js/evaiOfficialLlm_1.json` | renderer fetch 官方模型 JSON，归一化后同步到 Python API 与主进程 runtime config | E-UI-MAIN；未获取响应 |
| `https://www.modelscope.cn` | API `/api/v1`、repo resolve、catalog、LFS；返回的 transfer URL 可指向其他主机 | E-FEATURE；限制凭据头到受信 URL |
| `http://127.0.0.1:8188` 或 active environment URL | ComfyUI prompt/history/view/upload/queue/interrupt/object_info/system_stats 和 WS | E-FEATURE；由 runtime 决定最终 URL |
| `https://api.znztv.com` / `https://pin.znztv.com` | Pin API / cookie 初始化页面 | E-EXTRACT；源码复核 |
| 小红书、Bilibili、YouTube 上述 creator/upload 页面 | Playwright UI 自动化 | E-MAIN、E-EXTRACT；无发布观察 |
| provider/MCP URL | TOML、运行时 official config、capabilities/preset 或服务响应提供；Codex stdio 请求再触发外部工具/模型路径 | E-AGENT、E-UI-MAIN、E-PY；不能锁定当前配置 |
| `https://dashscope.aliyuncs.com/compatible-mode/v1/`；`http://localhost:11434` | Python 默认配置与 Ollama `/tags` 发现分支 | E-PY-CONFIG；root_router 具体 ID 见 backend 索引；默认值不代表实际选择 |
| provider 派生 `/images/generations`、`/videos`、`/content`、`/responses`、`/tasks/` | Python OpenAI/DashScope/Volcengine 媒体适配器的请求与轮询片段 | `backend-notes.md`、backend 索引内各 adapter ID；不补全缺失的完整 endpoint |
| PyPI/Hugging Face/GitHub、pip 镜像 | 环境安装、manager metadata、依赖工具链候选；例如 `raw.githubusercontent.com/ltdrdata/ComfyUI-Manager/main/model-list.json` | E-FEATURE、E-EXTRACT；不能把声明当作下载事实 |

代码中的 `https://example.com/evai.git` 是 package repository placeholder，schema/example 中的 example 域名也不作为服务端点。随包 `tunnel.local.json` 的 userinfo、manifest 中的敏感字段和 client-header 原值没有放入本报告；它们存在于原始提取资源或完整证据中，不能据其存在推定有效性。

代理策略存在分层：主 Electron session 设 direct，Python spawn 环境剥除 proxy 并配 `NO_PROXY=*`；ComfyUI 有自己的 domain routing/tunnel 配置；Agent provider 还有 direct/custom 网络策略。不能用主窗口 direct 设置推断全部子进程流量都无代理。〔E-MAIN、E-FEATURE、E-AGENT〕

## 7. 本地存储与格式

`<userData>` 指代码调用 `app.getPath('userData')` 的结果，未把当前机器某个猜测的 AppData 目录当作已观察路径。下表描述代码支持的布局，不表示文件已经存在。没有打开生产用户数据库/WAL。

| 根/文件 | 格式与内容 | 读写路径/证据 |
|---|---|---|
| `%USERPROFILE%/evai-log.txt`、`.1` | 文本日志，5 MiB 轮换 | `main.js` 初始化；E-MAIN |
| `<userData>/config.toml`、`settings.json` | 模型/provider 与应用配置候选；Python config/settings 服务 | E-AGENT、E-PY；字段与实际位置有配置分支 |
| `localmanus.db` | SQLite（sqlite3/aiosqlite）及 migration；Canvas/ComfyUI/cache 等表引用 | E-PY-DB；长 DDL 不完整，实际 schema/现存记录未读取 |
| SQLite `media_generation_tasks` | task_id 主键、JSON payload、状态/资产/checkpoint；INSERT OR REPLACE | E-PY-TASKS；实际恢复行为未验证 |
| settings.json | JSON；proxy/enabled_knowledge 等键，临时文件原子替换相关名称 | E-PY-SETTINGS；实际配置及路径分支未读取 |
| renderer localStorage / IndexedDB | evai_auth_token、agent-studio-graph、模型/主题/工作流偏好；react-query-db/cache | E-UI、E-UI-MAIN；当前值未读取 |
| `<userData>/canvas` 或材料配置目录 | JSON 索引/settings/project、v2 document chunks、`.refs` JSONL、assets、runs | E-AGENT；Canvas repository/doc store |
| `.evai-canvas-storage.json`、`canvas-storage-location.json` | 素材仓库 marker、locator 与迁移状态 | E-EXTRACT 源码复核 |
| Canvas `media-requests` / `recovery-envelopes` | hash 命名 JSON，请求外置引用和恢复数据 | E-EXTRACT 源码复核 |
| `<userData>/runtime/codex-agent` | `projects.json` v2 + `.bak`、attachments、diagnostics、capabilities/model preferences/queue JSON | E-AGENT；token/schema 字段不等于当前秘密值 |
| `.../home/config.toml`、`sessions`、`archived_sessions` | 生成的 Codex TOML 与会话 JSONL | E-AGENT |
| `computer-use-approvals.json` | 版本化 appId 授权 JSON，原子写入 | E-EXTRACT 源码复核 |
| `<userData>/comfyui-environments` | registry/tasks/paths/disk-reservations/process lease、catalog JSON cache | E-FEATURE |
| 外置 environmentRoot/modelRoot | 环境与模型目录、`environment.json` marker | E-FEATURE；用户选址未知 |
| `<userData>/modelscope/token.bin` | Electron safeStorage 加密 bytes；不可用时仅内存 | E-FEATURE；未读取 token |
| `.modelscope-folder-manifest.json`、`.modelscope-recovery.json` | 文件夹传输/恢复 JSON，另支持 chunk manifest | E-FEATURE |
| electron-store `pin-cookies` | cookies/deviceId/deviceData/addressData 配置 | E-EXTRACT 源码复核；未实测最终文件扩展名或加密状态 |
| `<userData>/browser_data` | Playwright persistent Chrome profile | E-MAIN、E-EXTRACT；profile 内部内容未读取 |
| `<userData>/evai-updater/app-update.yml` | 生成的 electron-updater YAML | E-FEATURE |
| `%LOCALAPPDATA%/Evai/runtimes/active.json` | `schemaVersion:1,entries:{id:{version,root,updatedAt}}` | E-FEATURE |
| `%LOCALAPPDATA%/Evai/Launcher/pending-update.json` | installer/installDir/corePid/version 交接 JSON | E-FEATURE |

## 8. 关键结论与证据强度

| 结论 | 强度与定位 | REA 证据 |
|---|---|---|
| 版本 3.2.6 的 Electron 应用，主入口 `electron/main.js`，React/Python 外置 | 已观察 manifest/PE/目录；源代码确定生产加载/启动路径 | E-ASAR、E-EXTRACT、E-PE、E-MAIN |
| 页面存在 IPC 与直接本地 HTTP 两套业务通路 | preload、UI fetch、Python 路由线索可相互对应；未运行 | E-MAIN、E-UI-MAIN、E-PY |
| 主进程按启动生成本地 token，并为匹配 loopback 请求加头 | 可读源码明确；Python auth 模块常量/符号支持，实际拒绝/豁免规则仍待核实 | E-MAIN、E-PY-AUTH |
| Agent 是独立 Codex app-server 的 JSONL stdio client | `appServerClient` spawn/write/parse、service thread/turn RPC 明确 | E-AGENT |
| Python 有 LLM/统一媒体 API、SQLite 任务与 Socket.IO session 返回设计 | code object/符号/常量关联；缺精确控制流和运行行为 | E-PY-LLM、E-PY-MEDIA、E-PY-TASKS、E-PY-WS |
| Canvas 是独立 worker 管理的文件仓库，有 v2 文档块及旧格式迁移 | repository/document store 可读；不等于本机数据已经迁移 | E-AGENT、E-EXTRACT |
| ComfyUI 提供环境管理和 workflow 全链路，可发本地 prompt 并跟踪 WS/history | IPC/run/HTTP/WS 代码明确；catalog、引擎安装和任务成功未验证 | E-FEATURE |
| ModelScope 涵盖仓库、普通上传、LFS 与恢复任务；token 支持 safeStorage | client/read/write/upload 代码明确；实际加密能力和认证未知 | E-FEATURE |
| 整包更新和托管 runtime 更新分离，runtime manifest 有公钥验签与包 hash 验证 | 更新代码明确；未下载、安装、验签真实服务器 manifest | E-FEATURE |
| Computer Use 有 helper 与 REPL 分支，审批与状态 token 由本地服务管理 | 源码路径明确；最终 runtime 分支和 OS 效果未知 | E-AGENT、E-EXTRACT |
| 大包图覆盖不完整，不能用未命中证明功能不存在 | alias/retention/bytecode 工具限制已记录 | E-UI-MAIN、E-TRACE、各补充说明 |

Electron fuses 静态表：RunAsNode、NodeOptions 环境变量、Node CLI inspect 参数、GrantFileProtocolExtraPrivileges 启用；CookieEncryption、EmbeddedAsarIntegrityValidation、OnlyLoadAppFromAsar、BrowserProcessV8Snapshot 禁用。它们是该二进制的开关观察，不证明运行中有 inspector listener，也不是完整安全评估。后续若授权 main inspector 观察，可以据 CLI inspect fuse 选择可行启动方式。〔E-FUSES〕

## 9. 问题状态

| 原问题/调查项 | 状态 | 已知答案或缺口 |
|---|---|---|
| 安装目标、类型、版本、主程序、ASAR/unpacked/package 是否存在 | 已回答 | 按实际目录确认，版本线索一致；启动器另有 0.1.0 版本 |
| 主入口、preload、窗口建立、生产页面位置 | 已回答 | main.js → Python health → loopback UI，两个 bridge，外部 preview/Pin 隐藏窗口 |
| 页面路由、主要业务与接口 | 部分回答 | 构建 bundle 可定位主要页面和直接调用；完整 alias/动态分支图未建立 |
| Agent、Canvas、ComfyUI、ModelScope、更新主要数据流 | 已回答（静态范围） | handler/service/进程或请求/存储/结果通路均可定位 |
| Python 路由、LLM/media、数据库行为 | 部分回答 | pyc 名称/常量/嵌套函数支持；无完整源码、指令控制流或实际 schema |
| 全量 IPC 和动态工具的调用对应关系 | 部分回答 | 保留字面量导航索引和对象注册逻辑；动态 channel/别名/外部依赖未穷尽 |
| 原生扩展与第三方边界 | 部分回答 | 安装、依赖、原生清单可见；launcher、Codex/CUA、native 库内部未深入反编译 |
| 网络地址、请求构造和响应处理 | 部分回答 | 主要源码地址/请求体/JSON/WS处理已确认；配置派生目标与真实流量未知 |
| 本机真实 provider、token、MCP、模型环境、数据内容 | 未解决 | 未读取用户 profile，也未运行；不能从默认值代替实际配置 |
| runtime 激活版本、当前 port、helper 分支、ComfyUI 是否已安装 | 未解决 | 仅有 resolver 和 bundled manifest/文件证据 |
| 登录、生成、发布、更新、迁移/恢复能否成功 | 未解决 | 需要受控运行时观察；没有静态成功结论 |

“静态范围已回答”指实现链路已说明，不表示对应功能实测成功；部分/未知项保留给下一轮调查。

## 10. 后续运行时验证建议（本轮均未执行）

| 所需操作 | 验证目的与应留证据 |
|---|---|
| 在独立测试用户/配置下启动一次，观察进程树、命令行和监听端口 | 核对 launcher → Electron → Python 顺序、真实 port、UI 服务根、bundled/managed runtime 选择；记录 PID/路径/hash，不采集原始秘密环境变量 |
| 检查 health 和本地请求，对无 token/错误 token/正确受控 token 分别请求测试接口 | 确认本地鉴权、origin/路径豁免、HTTP/WS 行为；不从静态逻辑直接推定保护效果 |
| 经 UI 打开主要页面并捕获限定 origin 的 HTTP/Socket.IO/IPC 事件 | 绑定 route → UI 操作 → handler/HTTP → 结果；核对 renderer alias、错误与重试分支 |
| 配 mock provider 或无敏感测试账号，发一次 chat 和一次媒体生成 | 确认最终 provider URL、请求 schema、stream/polling、taskId/status、返回资产和错误恢复；请求头/认证字段脱敏 |
| 对临时媒体任务取消、正常重启及中断恢复；Socket.IO 订阅/退订和断线重连 | 验证 SQLite JSON payload/checkpoint、远端 task ID 复用及不自动重生成条件；核对 session room 隔离、recent events 补发与订阅上限 |
| 创建临时 Agent project，发送/中断/恢复一轮 turn，记录 stdio RPC 与目录差异 | 验证 initialize/thread/turn 的真实顺序、事件返回、JSONL session 和索引的对应关系 |
| 使用临时 Canvas 添加素材、保存/重开，并对测试副本触发迁移/恢复 | 核实实际存储 root、revision、chunk/hash 引用和 locator/receipt 行为 |
| 安装或选用专门测试 ComfyUI 环境，执行一个小 workflow，取消一次 | 核对环境 root、引擎 spawn、prompt/WS/history/queue、模型路径及失败/取消状态 |
| ModelScope 测试仓库小文件与 LFS 上传、取消/恢复，再退出重开 | 验证 token 持久化分支、job/progress/recovery manifest、受信域请求头和 transfer URL 行为 |
| 在专用测试窗口先枚举/截图，再执行一次明确批准的动作 | 确认 Windows helper/Sky 分支、approval 事件/授权文件、状态 token 失效逻辑和截图结果 |
| 用受控更新 feed/测试虚拟机触发 check/download，使用无效签名/hash 及安装中止 | 验证 feed/manifest/包校验、失败清理、runtime 激活原子性、Python 恢复和 launcher handoff；整包安装需单独授权 |
| 对静止的测试 SQLite 文件做快照后只读 schema/迁移分析 | 获得真实表/索引/外键与数据布局，避免直接解析 live DB/WAL 得出不一致结论 |

社媒真实发布和对生产桌面应用的修改不应为了验证而直接执行；本轮只确定实现边界，后续可先在测试账号停留在提交前核对表单动作。

## 11. 覆盖、工具限制与复用

- 使用 `reverse-engineer-anything` 技能和当前 REA 工具，先 ASAR/目录/PyInstaller 摘要盘点，再按 source_paths 选主进程、特性模块、Agent/Canvas 与 renderer。大型结果用 retained evidence 分页/facts 复用，最终导出证据。
- 主进程/特性/Agent 的选中 JS 均能解析；结构模式不是全量语义执行分析。调用链中的具体参数、条件与写入逻辑经提取源码核对。E-EXTRACT 提供提取来源，`static-index.json` 提供每个选中源码文件的 hash。
- renderer 主 bundle 触发 member-mutation alias 上限 524,288，图为 partial；后续用模块页、bounded 字符片段和小 chunk 聚焦，未重跑同一完整图。
- 追加 8 个 support files 的 REA 分析因 retained representation allowance 超限未成功保留；未保留 observation ID 不作为证据。其源码仍在 E-EXTRACT 所提取文件中，结论明确标为人工复核。没有为规避限制运行目标或安装新的 provider。
- Python 识别并提取 103 个业务 pyc，重点分析其子集；provider 返回 marshal code 对象名称、常量、嵌套对象和字节码摘要，**没有反编译源码或逐指令控制流**。路由/函数并置只做静态候选关联，不声称实际执行顺序。
- Ghidra/IDA/Kuna 深层 native provider 未配置，Windows 上 Wakaru source recovery 不受支持。保留 native/hash/import 边界，未把 bootloader 反汇编替代业务 Python 分析。
- 最初完整 ASAR 提取遇到 IO 限制，改为按 occurrence 选取应用文件；排除 inventory 根 `.` 后成功。未重复无变化的失败操作。PE resource budget 从小值调整为足够值后成功，RT_VERSION opaque 字节不当作已解码版本字段。
- 本轮没有运行时证据，也没有检查既有用户数据；随包日志/样例只视为包内资源，不充当本机本轮行为证明。
- 最终保存 208 条 REA Evidence，144 条直接引用链接无缺失；工具内 Unknown revision 为 0，不等于本报告未解决问题为 0。已关闭活动目标，并在 checkpoint 后清理会话；下一轮从最终 bundle 导入，保留同一 ID。

主要产物：

| 文件/目录 | 用途 |
|---|---|
| `analysis.md` | 本报告、架构图、证据边界和后续问题 |
| `sources/`、`asar-manifest/` | 选定 ASAR 成员的原始提取副本 |
| `backend-pyc/` | 选定 Python 业务字节码副本 |
| `static-index.json`、`ipc-literal-index.json` | 源码/hash/原生依赖与字面量 IPC 导航索引 |
| `artifact-observations.json` | 安装结构、Windows VersionInfo、二进制 SHA-256、更新 channel 的补充只读观察 |
| `agent-storage-notes.md`、`renderer-notes.md`、`backend-notes.md` | 分模块详细定位与边界 |
| `backend-evidence-index.json` | Python Evidence ID 与函数/常量定位索引；不是可导入的 REA bundle |
| `architecture.mmd` | 与本报告一致的独立 Mermaid 图源 |
| `evidence-reuse.md` | 导入/按 ID 查询方法、覆盖边界与产物说明 |
| `rea-evidence.json` | 本次共享 REA session 的最终可复用证据包 |
| `evidence-index.json` | 报告用 Evidence 索引，便于查找完整记录 |
| `report-validation.json`、`artifact-manifest.json` | 引用/文件/已知敏感值检查结果，以及最终交付物的大小与 SHA-256；非应用行为测试 |
| `agent-storage-evidence.json` | 较早阶段中间 checkpoint；最终以 `rea-evidence.json` 为准 |

原始提取副本和完整 REA 包保留证据原样，可能含随包敏感字段；本报告、导航索引和后续分享的摘录应保持脱敏。本报告没有复现完整 token、密码或 client-header 值。

## 12. REA Evidence ID 对照

后续查询图/模块/facts 时应使用下列 parent ID，不要用摘要页 ID 代替完整来源。所有 ID 都是本轮实际成功保留的记录；最终 bundle 还包含分页视图和 pyc 记录。补充文件元数据和源码人工复核不是伪造的 REA runtime 证据。

| 别名 | REA Evidence ID | 内容 |
|---|---|---|
| E-ASAR | `ev_acdaeb930046ee1c10ba3ef59bceaf235da56efd279009f035c77d97fd86f263` | app.asar 图与盘点摘要来源 |
| E-EXTRACT | `ev_f70bbb7006ff4e3e0d7cd66f86a496a555b7844892ee245c0cc639fe462cf70b` | 210 个选中 ASAR 成员提取来源 |
| E-MANIFEST | `ev_724a07657c262d7d4e58f6ff2ddaf4aff9c95e52e16fd75dd766b6adac68c03a` | package.json 单独提取 |
| E-MAIN | `ev_faa8b81949c1c788b142e6ef42b3f2515dea80b8a5f37a9b5f650854e4337133` | main/preload/ipcHandlers/启动路径的选定结构分析 |
| E-FEATURE | `ev_f479b3b17e93d334607b0a3f2776e9df5f46ea2556daef1330b31f2d656d4cbe` | 17 个 ComfyUI/ModelScope/更新/配置特性源文件结构 |
| E-AGENT | `ev_739f228c18e01485a08b574e30faa7405dacf6b2a666f05088d24a6db874af85` | 18 个 Agent/Computer Use/Canvas 文件结构 |
| E-TRACE | `ev_8642308e1511773242f13bb840c6f17791283692d671015e2e1b54c1150daa2f` | comfyui-workflow-run 的未命中 trace；仅证明该图追踪限制 |
| E-UI-INVENTORY | `ev_b48cd02b07157e4ed185eb85c3fca4df8ad1f06127a20f49c0a097fd53276471` | 外置 react/dist 盘点 |
| E-UI | `ev_7092f269249a80b297066fd08df6355992c33498ce355047c5d892af3fb528cd` | 选定小 UI chunks 分析 |
| E-UI-MAIN | `ev_b0646dc85e6bfabbbc0cc6109cb2af671d1620788caf9b9cc179d2de938c21b1` | 主 UI bundle 的 partial 分析 |
| E-PY | `ev_e07384dcb61dd4babd81ab1fe3fc0117af756fdbe2a375b7bb7168b6b6d0a7c6` | Python main.exe PyInstaller 盘点 |
| E-PY-EXTRACT | `ev_d75a729c991af17071d446db0df20715ae282ef46c1db1def4b82217931d7a3a` | 103 个业务 pyc 提取 |
| E-PY-MAIN | `ev_baf4e602f917d70fcd7dbfc114df2d681200eb10aefea7ce3ebf45c059d50cbe` | Python main 脚本 code 对象/常量 |
| E-PY-AUTH | `ev_eb73f89d150542db77b6e16c8fdda01c4352cc49833a11b0194b3a6779faf479` | services/local_auth.pyc |
| E-PY-DB | `ev_c7b1c3938179000155e0d434be2bba7f8c2fc4c3c36eb3c21fb57118f2086fd7` | services/db_service.pyc |
| E-PY-MEDIA | `ev_4f5929ffcd87c93469c458990d92440946e659c9915273e9c6e634865732e0be` | routers/media_generation.pyc |
| E-PY-LLM | `ev_87a9d6f54503073ac4410252f79341288291bff9469fb779e3dbe907c9999b74` | routers/llm_router.pyc |
| E-PY-CONFIG-API | `ev_39cb532c6c48a73f5ab6dd4f9c087ad2090e15f922eccc488ce893b47ea9fa8e` | routers/config_router.pyc |
| E-PY-CONFIG | `ev_f376bf3b84d7b49859b4d25cae7f81ba53d100c7b078172192e02169489f2e29` | services/config_service.pyc |
| E-PY-MEDIA-SERVICE | `ev_17b6e1c6b2d22f318e5cee051d5416e93894818ac57b8872c3453ccd45e5ef6a` | services/media_generation/service.pyc |
| E-PY-TASKS | `ev_f767821e4598e6f6d2278251d8435a698951e61e4b8c4ae350c8c59e22c46dea` | services/media_generation/tasks.pyc |
| E-PY-RENDER | `ev_2998e0eafa974d33c5caf871fd065e01e6d52448b91e5301706950017e4b0fa1` | routers/evai_render.pyc |
| E-PY-COMFY | `ev_ce353f1ccfe73fad4a4a26200a50eb486fd1b9b7e88573a27aabfc2bd04bc2ef` | routers/comfyui_execution.pyc |
| E-PY-WS | `ev_0e8d4a2c82b889a0d1057297fad38eb2444fdcef09f18dd916d7a395cf6c0a54` | routers/websocket_router.pyc |
| E-PY-WS-SERVICE | `ev_7ae68ebf1d7080703419313952395fc7bb176c6eed2235053946c009c11b64af` | services/websocket_service.pyc |
| E-PY-SETTINGS | `ev_4da289e2a419910ad4c9aa59a469162595cc7694a51306ac439e4c20185e2722` | services/settings_service.pyc |
| E-PE | `ev_ec99300fd6d0369739218488764397b00bd95de5b16f225e61d4309bef8b3124` | EvaiCore.exe PE32+ / resources |
| E-FUSES | `ev_ebad90aff70a13fd8dcf68689db80886a3f1802a8674fc3d2716c5743306064c` | Electron fuses |

具体 pyc 路由、provider、model/migration 的 Evidence ID 见 `backend-evidence-index.json` 与 `backend-notes.md`；renderer 的 chunk 路径、字符偏移及 facts 页见 `renderer-notes.md`。结构图没有匹配的源码细节均以 E-EXTRACT 的副本和行号作为复核依据，不把它升级为自动追踪或运行时事实。
