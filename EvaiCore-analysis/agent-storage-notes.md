# EvaiCore Agent、Computer Use 与 Canvas 存储静态分析补充

## 范围与证据边界

本补充聚焦 Codex Agent/app-server、Computer Use、Canvas 项目持久化和媒体请求存储。源文件来自主分析流程对 `C:\Program Files\EvaiCore\resources\app.asar` 的提取，位于本产物目录的 `sources\` 下；相对路径对应 ASAR 内路径。目标程序未启动、附加或调试。

可复用的 REA 证据：

- `ev_739f228c18e01485a08b574e30faa7405dacf6b2a666f05088d24a6db874af85`：选定 18 个 JavaScript 源文件的静态结构分析；共解析 18 个文件，未解析失败，567,912 字节、81,777 AST 节点。该次语义模式为 `structure-only`，因此它证明文件已纳入分析及其结构可解析，不单独证明下文人工梳理的调用语义。
- `ev_d9580a05062d2f1ba15a469d0953eec48ce7fc0f79791f7b12e7304bb2393786`：上述分析摘要。
- `ev_7da4993477c8a6ee98ed5eae4c0e6125c4c5792ff68126363992afa751a6ad03`：针对六个选定服务文件的 JavaScript facts 视图。事实视图仅返回部分属性，适合复核模块/候选端点，不覆盖完整方法调用语义。
- ASAR SHA-256：`f84f6e0f5d871acca702261f2eaec1337f86635f6a282239f8a52d6f446000a3`。

下文的具体函数关系是基于提取源码逐行静态复核，使用行号定位；它们不应被误读为 REA 自动生成的完整数据流追踪或运行时实测。18 文件选取范围覆盖 `electron/services/codexAgent/{ipc,service,appServerClient,providerConfig,configWriter,paths,indexStore,runtimeResolver,bundledMcp}.js`、`electron/services/computerUse/{service,dynamicToolBridge,windowsHelperClient,nativePipeHost}.js` 和 Canvas repository/store/worker 相关模块。该轮选择分析排除了盘点中的另 2,761 个文件，本轮重点样本没有覆盖所有业务代码。

## 架构和核心调用链

### Agent UI、IPC、Codex app-server

静态调用路径为：渲染端通过 preload/IPC 到主进程 handler → `electron/services/codexAgent/ipc.js` 路由到 Agent service → `electron/services/codexAgent/service.js` 管理线程、turn、动态工具和索引 → `electron/services/codexAgent/appServerClient.js` 启动本地 app-server 子进程并以 JSONL/stdin/stdout RPC 通信 → app-server 按 `providerConfig.js`、`configWriter.js` 生成的 provider 配置处理模型/MCP 请求 → 结果和事件经 service 回传 IPC。

- `ipc.js:103-138` 选择 `canvas` / `evai-x` workspace 并解析项目；`159-181` 将 service 事件通过 `codex-agent-event` 发送；`184-205` 统一包装成功/失败结果。`209-330` 注册线程、turn、设置、catalog、MCP、skills、媒体模型等处理器。Canvas 专用准备和工具 request/response 有 sender/mainFrame 校验，见 `212-218`、`48-56`、`89-97`；相关取消/超时 channel 见 `41-44,78`。
- `service.js:2286-2350` 通过 `writeCodexConfig` 写运行配置、构建 provider registry/runtime，并启动 app-server client、注册 skills 根目录。动态工具规格在 `2314-2328` 聚合 ComfyUI workflow、Canvas、图片/视频模型、MCP 和可用时的 `computer_use`。
- `appServerClient.js:190-218,244-294` 启动 runtime CLI（`app-server --stdio --strict-config`），解析 stdout JSONL、分发 response/request，向 stdin 写入 JSON 行。`33-45` 加入 code-mode/user-input feature 开关；此 stdio RPC 不是 HTTP URL。
- `service.js:4842-4892` 新建 thread 时先 upsert project、检查配置，再调用 `thread/start`，带 cwd/provider、`approvalPolicy: 'never'`、`sandbox: 'danger-full-access'` 及动态工具；之后保存本地索引并可设置名称。`4923-4992` 处理恢复及 turn/item history；`5371-5574` 发送用户 turn，活跃 turn 时 `turn/steer`，否则 `turn/start`。`6302-6368` 中断 turn；`6445-6501` rename/delete/archive。
- server event/request 回程处理见 `service.js:2493-2515`，线程/turn/generation 状态检查后更新索引和通知 UI；敏感用户回答在历史记录前做遮蔽处理。客户端请求和事件最终仍由 `ipc.js:159-205` 发送给渲染端。

### Agent 动态工具、技能和 MCP

- 动态工具调用入口为 `service.js:3458-3480`，执行后可能把大结果外置为 thread attachment。分派见 `3480-3580`：workflow 的 list/get/run、Canvas 的项目绑定/`import_assets`、Computer Use、图像/视频请求、动态 MCP 映射、bundled imagegen 或 app-server `mcpServer/tool/call`。此处是源码可确认的分派；具体远端模型实际是否被调用、是否成功需运行时观察。
- MCP 能力加载使用 `skills/list` 和 `mcpServerStatus/list`（`5753-5757`）；MCP 变更可写 `capabilities.json` 并触发 `config/mcpServer/reload`（`5919-5954`）。技能 enable 通过 `skills/config/write`，导入/读取/打开/卸载入口见 `6021-6129`。OAuth 登录调用 `mcpServer/oauth/login`，见 `6210-6216`。
- `configWriter.js:57-95,99-115` 把 HTTP MCP URL/认证环境变量引用或 stdio command/args/cwd/env 写入 TOML；`buildMcpEnvironment` 将 bearer token 值映射到生成的环境变量名。`capabilitiesStore.js`（本轮额外源文件静态阅读，未成功保留 REA 分析）保存版本化 JSON 配置，包含 HTTP `bearerToken`/`bearerTokenEnvVar` 字段，见 `51-52,139`。这是代码 schema，不代表用户机器当前配置内容。不得从报告泄露密钥。
- `bundledMcp.js:77-115,145-161` 从每个 bundle 子目录加载 `preset.json`，按 stdio 或 streamable HTTP 定义构造 preset；隐藏项/默认启用项由 preset 标记决定。可执行文件、必需文件及资源下载/教程/健康检查等元数据不是已经启动、下载或联网的证据。

### Computer Use

- 动态 tool bridge 的入口与动作 schema 见 `computerUse/dynamicToolBridge.js:18-24`；物理桌面操作以全局队列串行化（`32-54`），默认限制每次最多 20 步。每步返回窗口状态/截图并形成工具输出，见 `71-100`。
- `computerUse/service.js:85-130` 优先走 Windows helper，若无 helper 则启动内嵌 runtime Node REPL / Sky client。Windows helper 启动和 JSONL RPC 在 `windowsHelperClient.js:22-42,73-103`；请求携带方法/参数及可选的 approved-app 元数据（`94-98`）。另一条 Sky 路径由 `skyClient.js:73-107` 通过 JSON-RPC 调用 `tools/call` 的 `js` 工具执行生成的 Sky API 代码。
- 读操作策略/高风险操作分类可见 `computerUse/policy.js`；需要许可时 orchestrator 向 UI 请求审批，`orchestrator.js:31-43` 在 `always` 时写入按 appId 的授权。持久化授权由 `approvalsStore.js` 的版本化 JSON 和原子替换写入负责（`42` 附近）。服务入口会发送 `approval_pending` 事件（`service.js:65-73`），批准后继续调用。
- `service.js:187-245` 对有状态修改要求上次窗口状态令牌匹配，执行后令牌失效；截图错误时可退化为窗口文本状态（`210-223`）。这是静态代码行为，尚未验证操作系统策略、屏幕权限或目标应用中的实际结果。
- `nativePipeHost.js` 有 4 字节小端长度前缀的 JSON framing，但当前 service 启动路径引用 `WindowsHelperClient` 而非 `nativePipeHost`。不能将两种传输机制合并为一条已确认运行路径。

### Canvas 项目和材料存储

- Worker client `canvasRepositoryWorkerClient.js:6-16,72-90,165-194` 限定一组 repository 方法，通过 `worker_threads` 发送带 id 的请求并配对结果；worker 退出时避免并发恢复成多个 actor。`canvasRepositoryWorker.js:12-20` 按方法白名单串行访问 repository。
- `canvasProjectRepository.js:185-220` 默认根为 `<userDataDir>/canvas`（也可取传入绝对 storageRoot），并持有 projects/assets/global files/index/settings/runs 文件路径。项目 JSON 文件为 `projects/<projectId>/project.json`（`463-472`）。项目索引和资源索引采用版本化 JSON，见 `368-407`；设置是 JSON 值映射，见 `429-443`。源码未显示此 Canvas repository 使用 SQLite。
- `canvasProjectRepository.js:343-355` 用临时文件、fsync、rename 写入；`saveProject` 有 revision 校验（`712-770` 附近）。项目/资源的 schema 和事务日志是本地 JSON 文件。静态代码表明支持数据写入与恢复流程，不证明本机上数据目录已创建。
- `canvasProjectDocumentStore.js:5,38-58,73-193` 定义 256 KiB chunk、版本 2 `canvas-stream`；文件哈希命名并写入 `projects/<id>/documents/<hash>.json`，引用写入 `.refs` JSONL，文档元数据含 revision、时间、thumbnail 和 documentRef。`209` 起支持读流及旧内联文档迁移，因此只可说支持 v2 与旧格式升级，不能说现存项目全部是 v2。
- 用户材料位置可由 worker 查询：`canvasRepositoryWorker.js:27-35` 构造 `/api/settings/my_assets_dir_path`；未定义目录时 GET，设置目录时 POST，携带 `x-evai-local-token` 和 JSON/progress 头，响应需 `ok` 且 body `success` 并含绝对路径。此处是声明的请求构造，不代表请求本轮发生。
- `materialsStorage.js:8-10,26-44` 使用 `.evai-canvas-storage.json` marker 以及 `<userDataDir>/canvas-storage-location.json` locator；迁移会枚举、校验、分阶段复制和回滚，见 `61-260`，恢复 receipt 在 `272` 附近。应避免把用户任意目录写成应用管理目录；代码只对已识别的受管内容执行清理。
- `canvasMediaRequestStore.js:48-72,147-218` 把 request 和 recovery envelope 分别放在 `media-requests`、`recovery-envelopes` 子目录，内容按 hash 命名 JSON；有大小上限与 staging+rename，超大请求序列化内容外置并以 key 引用，长诊断信息也可外置。该文件为补充手工复核源码，因 REA 证据额度不足未进入成功保留的分析记录。

### Agent 本地配置与索引

- `providerConfig.js` 使用 TOML parser；配置候选为显式 path、`CONFIG_PATH`、`<userDataDir>/config.toml`、开发目录的 `server/user_data/config.toml`。支持自定义 `codex_coding_llm` URL/API key/enabled model，以及默认/standby URL；这描述配置读取代码，不是实测当前配置值。不得展示读取出的凭据。
- `configWriter.js:11,108-158,175-201` 写 `<home>/config.toml`：model/provider/base URL、`EVAI_CODEX_CUSTOM_API_KEY` 等环境变量引用、responses wire protocol、重试、禁用 telemetry/feedback、trusted project、skills 和 MCP 定义。源码写入 `approval_policy = never`、`sandbox_mode = danger-full-access`；这是安全意义较大的静态配置结论。
- `paths.js` 构造 `<userDataDir>/runtime/codex-agent` 下的 home、`projects.json`、attachments、diagnostics、`capabilities.json`、图/视频模型偏好、queued follow-ups、user skills 路径。bundled skills/MCP 目录依赖安装资源中是否存在。
- `indexStore.js:6,96-185` 索引 schema version 2，主文件出错可从 `.bak` 恢复；写入用唯一临时文件、fsync、有效旧索引备份和 rename。项目/线程 metadata、pin、provider/model、事件和时间信息保存在 JSON 索引中；timeline events 截断为最近 500 条（约 `90`）。默认项目路径 `<Documents>/Evai/默认项目`（`96-105`）。
- `service.js:876-913,1027+` 还会从 app-server home 的 `sessions` / `archived_sessions` 发现 JSONL session，并读取时间线元数据。`queuedFollowUps.js:81-87,133+` 保存带版本队列 JSON、最多 100 项/thread，并在启动时暂停非暂停队列，记录 `app_restarted`。

## 网络和进程声明

- `appServerClient.js:190` 静态确认 app-server 是本机子进程，通过 stdin/stdout stdio；调用的 `thread/start`、`turn/start`、`skills/list`、`mcpServer/...` 等均为 app-server RPC 方法名，不是网络地址。
- provider URL 从 TOML/provider registry 取得，可能经代理；其声明/构造和具体互联网请求发生与否要结合主报告网络部分。`providerConfig.js` 中官方 provider `networkPolicy:'direct'` 是配置策略声明。
- `appServerClient.js:8-12` 声明 pip mirror 候选 URL（阿里云、清华、腾讯镜像），并配 `PIP_REQUIRE_VIRTUALENV=1`、`PYTHONNOUSERSITE=1`；这不是已经下载包的证据。
- Canvas worker 的 settings 请求如上所述是代码中明确构造的本地 API 地址；不能据此报告实际访问时间/状态。
- 源码检查与 REA 静态分析未执行应用或服务，故没有网络会话、实际 endpoint 响应、磁盘上现有数据库/配置、子进程启动结果的运行时证据。

## 问题状态与后续运行时验证

**已回答（限代码静态事实）**：Agent 的线程/turn 控制调用链和 app-server RPC 通道；Computer Use 两类候选 runtime 传输及审批状态流；Canvas 项目/文档/媒体请求的 JSON/流式文件布局；配置、用户数据目录拼接和原子写入模式；在代码中声明的 provider/MCP/Canvas 请求接口。

**部分回答**：

- 实际安装的 codex/CUA runtime、bundled skills/MCP preset、helper 可执行文件是否齐全：代码具有探测和候选路径，但本补充没有把所有安装文件和 manifest 逐个对应起来。
- 最终可用模型和实际网络路径：配置支持 provider URL、proxy 和 MCP endpoint，静态代码无法确认用户现有配置、DNS/代理结果、认证有效性或请求成功。
- Computer Use 最终走 helper 还是 Sky REPL、批准后的桌面动作效果：源码存在两条支路，未启动应用。
- IPC/dynamic tool 的全量渲染端调用对应关系：当前样本能证明主进程 handler 与事件 channel；完整 preload/renderer 映射由主分析其他部分补足。

**未解决 / 需要动态证据**：

- 用户机器上哪些设置、项目、会话和 token 实际存在，哪些文件被读取或写入。
- app-server 启动后初始化、provider 登录、模型 HTTP 请求、流式响应、MCP/OAuth 实际结果。
- workflow、Canvas import_assets、图片/视频生成和 recovery attachment 在实际 UI 的调用顺序与错误恢复效果。
- Computer Use 当前 runtime 分支、窗口枚举、截图、每种审批策略、状态 token 的真实系统效果。
- Canvas 迁移、实际存储根、chunk 读写、旧文档升级和崩溃恢复是否触发。

**若获准进行受控运行时验证，建议操作及目的**（不属于本轮执行）：

1. 在隔离测试用户配置/项目下启动应用并观察 app-server 子进程及 JSONL RPC（目的：验证线程/turn RPC 的真实先后关系、事件返回和本地 session/index 文件变化；避免导出密钥值）。
2. 配置无敏感测试 provider 或 mock endpoint 后发送一次测试 turn（目的：区分配置读取与真正发出的网络请求，核对 URL、响应及错误/重试；采集请求时需遮蔽凭据）。
3. 使用无敏感数据的临时 Canvas 项目添加、保存、重启并读取文档（目的：确认实际 root、JSON/chunk 布局、revision 与迁移/恢复行为）。
4. 在专用测试桌面窗口上枚举/截图、执行一次低风险只读操作和一个明确审批动作（目的：辨别 helper/Sky 分支并验证 approval event、持久化授权和状态 token 生命周期；不向生产应用输入内容）。

## REA 限制记录

补充分析 8 个文件（Computer Use runtimeResolver/skyClient/orchestrator/policy/approvalsStore、Codex capabilitiesStore/queuedFollowUps、canvasMediaRequestStore）的单独 REA 记录失败于 `resource_constraint`：现有保留表示约 `983,869,412` bytes，新增估算约 `106,562,110` bytes，超过约 `1,090,431,404` bytes 限额。返回的未保留分析 ID `ev_848fa46fba9b885c82dadf9213c4bf8895e352775ab48ac4a1f90ccc8911a701` **不是可复用证据，不应引用为成功 REA 分析**。相关结论仅基于已提取源码人工复核。主线程可统一导出已保留的完整 REA 证据包；此子任务无需另行重复导出。
