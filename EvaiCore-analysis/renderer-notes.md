# EvaiCore 渲染端静态分析补充

范围：`C:\Program Files\EvaiCore\resources\react\dist`。本文件供总报告整合；没有启动、附加、调试应用，没有执行发现的接口请求，没有读取用户令牌。文中函数和请求均描述交付代码中的路径，不表示实际运行成功。

## 证据与定位约定

- **R-INV**：REA inventory parent `ev_b48cd02b07157e4ed185eb85c3fca4df8ad1f06127a20f49c0a097fd53276471`；summary `ev_214c88bf8f3bbdbaa973b9009109478c7881eed5978118beb97097f0f25e5fdf`；inventory `ev_402a789b574d91cb83d18e3e3b7715b2dcfef95af5d15bd4c5e596daca342c59`。目录摘要 digest 为 `238df4b9d2a0334ab4bbb256925e320a45c5772b0e7466f86e23b62df83b3674`，358 个文件、10 个目录。
- **R-SMALL**：选定小型业务 chunk 的结构分析 `ev_7092f269249a80b297066fd08df6355992c33498ce355047c5d892af3fb528cd`；summary `ev_1cd7f859e2d70ca1adff1e32f6607bf1271381e99bdced04f49131aec986a67e`。7 个 JS 文件，244394 文本字节，74699 AST nodes，71 findings，0 parse failures，另有 60 个未选中 sources。
- **R-MAIN**：主 bundle 部分结构分析 `ev_b0646dc85e6bfabbbc0cc6109cb2af671d1620788caf9b9cc179d2de938c21b1`；summary `ev_04f88acfbe59d279a0e095eb8b2a1cb2a7a219aa480b0a06d68684ca4fe5752a`。
- 下文 `MAIN@数字` 是 `assets/index-DQVIfDpa.js` 的 **从 0 开始的 UTF-16 字符偏移**，不是行号或字节偏移。其他 chunk 同理。混淆代码为长单行，字符偏移比行号更有用。
- 具体业务结论来自对上述被清点文件的静态源码切片阅读。REA parent ID 证明分析目标、来源和工具处理，不能把未被图工具提取的手工结论冒充为图中的事实。`renderer-source-excerpts.json` 保存 10 个文件的 SHA-256 与 57 个脱敏切片，`renderer-evidence-index.json` 保存 REA ID。
- 工具限制：3.84 MB 主 bundle 的 member-mutation alias 分析超过 **524288 states**，保留结果不完整。空 routes view `ev_6f78d296f8ff9bde8623a01e1c935341cfca9ae8780ea749d46c4d870a494413` **不表示没有路由**。一个后续语义分析请求未取得可用 retained 结果，不宣称完成。没有重复相同大图。

## 入口、框架和业务分块

`index.html` 的标题为 `Evai算界`，React mount 为 `#root`，module 入口为 `/assets/index-DQVIfDpa.js`，CSS 为 `/assets/index-D6-fOXmi.css`。HTML 还声明加载 `https://cloud.umami.is/script.js`。`config.js` 只有空对象初始化 `window.__RUNTIME_CONFIG__ = window.__RUNTIME_CONFIG__ || {}`；其注释提到 Docker 注入，但 HTML 没有显式引用该文件，不能据此认为桌面端使用 Docker。证据：R-INV、R-MAIN；源文件 `index.html`、`config.js`。

主 bundle 同时混入 React、Axios、TanStack Router/Query、Zustand 风格 store、i18next、Ant Design/Radix 组件、媒体工具与业务代码。`agent_studio` chunk 前部多数是 ReactFlow/d3 等库，末尾才是 Agent Studio 页面。`index-Df_yNaEU.js` 很多内容是图片/COS 资源目录。搜索命中第三方 SDK 的 URL 不能直接视为应用已配置服务。证据：R-INV、R-SMALL、R-MAIN，以下业务定位来自源码阅读。

有价值的业务入口：

| 文件（相对 dist） | 静态作用 |
|---|---|
| `assets/login-BhfokxS7.js` | 微信扫码、短信、账号密码登录 UI |
| `assets/use-canvas-store-B7KQOhPa.js` | 画布项目 hydration、编辑、自动保存和 revision 重试 |
| `assets/_projectId-BbdQwwlr.js` | 具体项目画布页面的大型业务 chunk |
| `assets/collection-service-C-0fIkoc.js` | 图库/案例/本地资源收藏规范化与去重 |
| `assets/tool-Dlxlw6uJ.js` | 图片编辑/提示词生成工具，包含第三方图像处理代码 |
| `assets/realtime-cjOij0_2.js` | 屏幕连接、选区、图片提示词生成与工作流输入 |
| `assets/agent_studio-B-WZsghV.js` | ReactFlow Agent 图编辑页面 |
| `assets/route-CumbZCWk.js` | 页面框架和条件 analytics 初始化 |
| `assets/ImageManagerPage-CGkXuK1F.js` | 图片/模型来源编辑相关 UI，ModelScope URL 构造 |
| `assets/workflow-gallery-dialog-DuFk8gLX.js` | 工作流库对话框 |
| `assets/canvas-export-zKzYYc-F.js` | 画布导出 |

## 页面路由

MAIN@3566852–3570000 有手工生成的 TanStack route tree，MAIN@3592497 调用 `createRouter({routeTree})`。主导航 MAIN@2854161 对应 `Evai X` → `/codex`，`无界画布` → `/infinite-canvas`，`全球图库` → `/pin`，`灵感案例` → `/case`，`历史记录` → `/assets`。路由通过 Vite `__vitePreload` 动态加载页面 chunk。证据：R-MAIN + 对上述位置静态读取。

已声明根路径：`/`、`/tool`、`/realtime`、`/pro`、`/login`、`/invite`、`/favorites`、`/evai_result`、`/comfyui-workflow-publisher`、`/codex`、`/assets`、`/agent_studio`、`/infinite-canvas`、`/pin/`、`/case/`、`/pin/search`、`/pin/collection`、`/pin/case`、`/case/search`、`/case/detail`、`/case/collect`。

`/infinite-canvas` 下的相对 children 为 `/`、`/canvas`、`/assets`、`/canvas/`、`/canvas/$projectId`。这些是 route tree 声明，未运行验证每一条路由可达性或权限分支。

## 核心功能路径

### 1. 登录与账号服务

UI 位于 `login-BhfokxS7.js`：char 3525 附近短信发送 `{phone,usage:"login"}`，短信登录 `{phone,verifyCode,invitationCode?}`；char 9036 附近账号密码发送 `{source:2,accountNo:trimmed,password,invitationCode?}`。char 14431 附近提供扫码/短信/账号三类 UI。登录成功检查 `error.errorCode == 0` 及 `data.userId`，用 `setToken(data.token)` 保存，然后刷新用户并跳转 redirect。还读取剪贴板中的 `#EVAI_INVITE_CODE:(\S+)` 标记。证据：R-SMALL；上述文件与字符位置。

导入映射可从 main 的 export 对照确认：`at` → `useAuthStore`，`b4` → `smsLogin`，`b5` → `smsSend`，`b6` → `getQRCode`，`b7` → `wechatCheckScan`，`b8` → `accountPasswordLogin`。MAIN@301256 的业务 HTTP wrappers 调用：

- POST `/user/p1/sms/send`、`/user/p1/sms/login?source=2`、`/user/p1/accont/login`（交付代码确有 `accont` 拼写，`source` 作为参数）。
- GET `/wx/getQRCode`（`source:2`）、`/wx/cheakScan?source=2`（交付代码确有 `cheakScan` 拼写）。
- GET `/user/userInfo`、`/user/getVipInfo`、`/user/logout`。

MAIN@288055 的 `evaiRequest` Axios client 设置 `baseURL=https://www.openevai.com/api`、30 秒 timeout、`withCredentials:true` 和 JSON Content-Type；请求注入内存 auth token 为 `satoken`，并通过 `electronAPI.getDeviceId()` 取得 `X-Evai-Machine-Id`。响应尝试取 `data.data.token ?? data.token`，返回 `response.data`；HTTP 401 清除内存 token。MAIN@333636 的 auth store 用 localStorage `evai_auth_token` 持久化，并让 `setToken` 同时更新内存 header。**登录 API 由 renderer HTTP client 发起，preload 在这条链中提供设备标识；不能把登录网络调用归到主进程。**证据：R-MAIN + MAIN 指定位置。

同一服务还有订单创建、支付宝订单、查单 `/order/createOrder`、`/order/createAliPayOrder`、`/order/checkOrder`，账号额度 `/user/v1/newApi/quota`、额度记录 `/user/v1/newApi/quota-log`、兑换码 POST `/cdk/redeem`。这里只确认 wrapper 的存在，没有确认付款或兑换结果。

### 2. 无界画布项目与自动保存

链路：画布 UI 编辑 → `use-canvas-store` 更新 project/document → 400 ms debounce → `canvasProjectRepository` → `window.electronAPI.canvasProject*` → 主进程存储处理 → `{ok,...}` / 失败错误 → store 显示 `storageError`。主进程处理和文件位置由总报告对应 IPC 证据补齐。

MAIN@115649 的 repository 要求桥接同时存在 `canvasProjectList/Read/Save`，不满足时抛 `DESKTOP_CANVAS_STORAGE_UNAVAILABLE`。MAIN@117239–119014 可定位 list/create/read/save；还支持 rename/delete，读取的 Begin/Chunk/End 流式协议以及桥可用时的流式写入。传输 document 前调用 `prepareDocumentForStorage`；响应必须 `.ok`，否则转换 `CanvasRepositoryClientError(code,error,details)`。证据：R-MAIN + 对上述函数静态读取。

`use-canvas-store-B7KQOhPa.js` char 9033 附近 `Qe` 排队 400 ms 保存；char 7882 保存附 revision，遇 `CONFLICT` 读取当前 revision 后只重试一次；char 9850 create、char 10256 初始化 list/hydration。文档包括 `id,title,createdAt,updatedAt,nodes,connections,chatSessions,activeChatId,backgroundMode,showImageInfo,viewport`。该分层与序列化保存队列支持「项目文档」持久化结论，尚不能仅凭 renderer 断定磁盘格式。证据：R-SMALL + 源码位置。

### 3. Evai X / Codex Agent 会话

链路：`/codex` UI → renderer service → `electronAPI.codexAgent*` → 主进程 Agent/子进程服务 → `onCodexAgentEvent` → workspace 运行状态 store/UI。

MAIN@1685453 `api$1()` 获取 `window.electronAPI`，不存在即抛错，`assertOk` 检查 `.ok`。服务包装了 `codexAgentStartThread`、`codexAgentSendTurn`，以及 resume/list turns/items、compact/retry/interrupt、respond server request、archive、project/skill/MCP/resource/file search 等桥方法。MAIN@1686919 对新 thread event 按 `submissionId` 与 `workspaceId` 匹配，短期快照上限 20 条/60 秒；MAIN@1692967 注册 `onCodexAgentEvent`；MAIN@1734612 `CodexEventBatchQueue` 按 workspace 聚合事件，traffic metrics 每秒经 `codexAgentReportTraffic` 上报。证据：R-MAIN + 指定代码位置。

renderer 可确认会话命令与事件回流设计；进程可执行文件、启动参数、RPC 协议、实际模型调用要结合主进程或运行时证据。桥方法名本身不证明 Agent 已经执行任何任务。

### 4. LLM 与图像/视频配置、工具提示词

MAIN@312204 声明官方模型配置 URL `https://eva-1313581156.cos.ap-nanjing.myqcloud.com/Eva%E7%9B%B8%E5%85%B3/js/evaiOfficialLlm_1.json`。MAIN@318495 `fetchOfficialLlmConfig()` 用 `fetch(...,{cache:"no-store"})` 拉 JSON，非 HTTP success 抛错。MAIN@317266 `normalizeOfficialLlmConfig` 要求 `providerKey,displayName,baseUrl,models`，并规范化 `imageBaseUrl,mediaBaseUrl,videoBaseUrl`、备用 URL、context window、图像模型、视频模型、输入数量/时长/分辨率/比例/价格等。MAIN@330693 附近 `fetchOfficialAccount` 从账号额度响应取 `apiKey/quota/usedQuota`；未读取或展示真实账号数据。证据：R-MAIN + 对函数静态读取。

MAIN@318713 将规范化配置 JSON POST `/api/config/evai-official`，要求响应 `status:"success"`；MAIN@331443 `syncRuntimeConfigNow` 并行调用该本地 backend 接口和 `electronAPI.setEvaiOfficialLlmConfig(config)`，桥结果必须 `.ok`。因此存在「远端 JSON/账号配置 → renderer normalize/store → 本地 HTTP backend 与 Electron 主进程」双向同步设计。没有获取远端 JSON，无法断言当前发放的 provider/model/API endpoint。

MAIN@536609 的设置逻辑识别 OpenAI、Gemini、Ollama（含 localhost:11434），否则标为 openai-compatible。默认常量有 Gemini `https://generativelanguage.googleapis.com/v1beta` / `gemini-3-pro-image` 与 OpenAI `https://api.openai.com/v1` / `gpt-image-2`；这些是**可选配置默认值，不是已发生的网络目的地**。`evai_canvas_settings_modes` JSON 记录 codex/llm/banana/gptImage 的 official/custom 模式与 flux local/cloud 模式。

`tool-Dlxlw6uJ.js` char 190015 GET `/api/list_models`，选择 `type:"model"` 且 provider/model/url 完整的配置；char 184215 和 191063 POST `/api/llm/chat`，请求体 `{text_model,prompt,system_prompt,input_images,temperature:0}`，读取 `.content`，失败时提示并回退默认提示词。可确认的是图像工具用 LLM 生成提示词；具体图片生成参数和 provider HTTP 调用应由 backend/工作流代码继续追踪，不能仅按 UI 文案认定支持所有生成模型。

### 5. 工作流预处理与实时屏幕输入

MAIN@3779068 的 `workflowPreprocessingImageUrl`：输入已有 HTTP(S) URL 直接返回；其他资源先转 `data:image/`，通过 `electronAPI.getLocalApiBaseUrl()` 获取本地 API 基址，POST `/api/comfyui-workflow/preprocessing-images`，body `{images:[dataUrl]}`，返回需要 `.urls[0]` 为 HTTP(S)。该逻辑支持 AbortSignal，响应使用 bounded reader。MAIN@3780922 工作流预处理事件按 requestId 去重，每项关联 AbortController，再回传参数或错误。证据：R-MAIN + 函数位置。

`realtime-cjOij0_2.js` char 1517 点击屏幕连接时优先 `getDesktopSources()`，在 Electron 列表选择 source 后 char 15390 用 `navigator.mediaDevices.getUserMedia({audio:false,video:{mandatory:{chromeMediaSource:"desktop",chromeMediaSourceId:id}}})`；无桥时尝试 `getDisplayMedia({video:true,audio:false})`。char 2145 一带通过 canvas 截取选定区域为 PNG data URL，char 7455 将矩形区域写入 `_mixlab_share_screen` JSON；这不是屏幕录像持久化证据。char 2845 GET `/api/list_models`，char 3718 POST `/api/llm/chat` 生成提示词，失败回退默认提示词。输入构造分别含 `workflowName:"双图编辑"` 或 `"单图编辑"` 和对应命名 inputs。这里只确认图像输入和提示词阶段，没有运行屏幕权限流程或工作流执行。

### 6. 图库、案例与收藏

`collection-service-C-0fIkoc.js` 按 kind + storageKey/content/dataUrl/url 生成去重 key，规范化 local/gallery/case/case-image 来源，经 asset store `collectAssetAsync/cancelCollectionAsync` 处理，已收藏资源的 storageKey 由 `resolveDesktopBlobUrl` 转为可显示 URL；支持 text/image/video/audio 资源类型。案例收藏要打开详情并选择图片。证据：R-SMALL + 该业务 chunk。

MAIN@299543 案例 Axios client 为 `https://case-api.openevai.com/api`，30 秒 timeout、credentials JSON，header 增加 `X-Evai-Source:client`、`satoken`、`X-Evai-Machine-Id`，响应有 token 更新/401 清理。wrapper 包括 POST `/p1/case/search/pull`、`/p1/case/home/recommend`，GET `/p1/case/similar`、`/recommend`、`/detail/${id}`、`/classifies`、`/tags`。这是请求构造证据，不是访问日志。

### 7. Agent Studio 的证据范围

`agent_studio-B-WZsghV.js` char 177279 的 `Ji="agent-studio-graph"` 从 localStorage 读取 `{nodes,edges}`，默认创建两个 Agent nodes，ReactFlow 图编辑约 500 ms debounce 写回 JSON。面板显示 Agent 名称/描述/system prompt、Knowledge/Tools/Handoffs。已确认的是图编辑与图持久化；未找到足以确认这些面板字段落盘或图执行 backend 的链路，不能报告其为可运行多 Agent 编排引擎。证据：R-SMALL + 上述位置。

## 网络补充和边界

| 声明/调用 | 可确认的静态用途 | 不能由静态材料确认 |
|---|---|---|
| `https://www.openevai.com/api` | renderer auth/account/order Axios baseURL | 请求是否实际发出、有效账号/会话 |
| `https://case-api.openevai.com/api` | 案例检索和详情 Axios baseURL | 返回结构样本、访问成功 |
| renderer relative `/evai-api` 与 server `https://www.openevai.com/evai-api` | 签名业务 client、工作流预处理相关 request | 实际代理路由、远端响应 |
| 官方模型 COS JSON | `fetchOfficialLlmConfig` 显式 fetch、JSON normalize | 当前远端内容与可用模型 |
| `/api/config/evai-official`、`/api/list_models`、`/api/llm/chat` | 同源 backend 配置与 LLM 请求 | 运行时实际 origin、backend 是否启动 |
| `/api/comfyui-workflow/preprocessing-images` | 本地 API 接收图片 data URL 并返回 URL | 生成 URL 的服务和可访问性 |
| `https://cloud.umami.is/script.js` | index.html 声明加载的 analytics script | 是否加载成功、发出的 telemetry 内容 |
| GA4/Baidu | `route-CumbZCWk.js` char 21414 起只在 `ANALYTICS_GA4_ID` / `ANALYTICS_BAIDU_ID` 非空时注入脚本并 page_view | 默认空 runtime config 下是否实际启用 |
| `https://docs.canvas.best`、jsDelivr official-plugins.json | `env-DnIkjtRY.js` 中 docs/plugin catalog 常量 | 点击/下载是否发生 |
| Gemini、OpenAI、ComfyUI `127.0.0.1:8188` | 默认/可配置 provider 或本地服务地址 | 当前选中配置和可用服务 |

MAIN@295445–298000 的 `evaiInstance` 对 POST body SHA-256 摘要，canonical string 为 `timestamp\nnonce\nMETHOD\npathWithQuery\nbodyHash`，HMAC-SHA256；header 为 `X-EVAI-Timestamp`、`X-EVAI-Nonce`、`X-EVAI-Signature`、`X-EVAI-Signature-Format:hex`。交付 JS 含一个硬编码签名 secret，本报告和切片已脱敏。该存在性不等同于已经利用或能获得服务端权限。读取 legacy localStorage `satoken` 或 `mangeUserInfo`，还加入 machine ID。工作流 preprocessing wrapper 使用 fetch streaming，JSON body 上限 50 MiB，响应 8 MiB bounded/projected，path 必须以单 `/` 起始且不含反斜杠。证据：R-MAIN + `evaiInstance/getEvaiSigningSecret/evaiWorkflowPreprocessingRequest` 源码位置。

MAIN@58356 的 `resolveWindowLocalBackendOrigin` 优先桥 `getLocalApiBaseUrl`，browser fallback 为 window.location.origin，SSR fallback 是 `http://127.0.0.1:57988`。另一个 `http://127.0.0.1:17371` 仅发现为外部本地 Agent 连接 UI placeholder，不能列为当前监听端口。vendor PostHog SDK 内的 `us.i.posthog.com/us.posthog.com` 字符串不应列成已启用遥测服务。

## 渲染端持久化补充

| 介质/key | 内容/用途 | 定位 |
|---|---|---|
| localStorage `evai_auth_token` | 登录 token，正文不展示值 | MAIN@333636 |
| legacy `satoken`、`mangeUserInfo` | 签名 client 尝试读取旧会话 | MAIN@295445–298000 |
| IndexedDB `react-query-db` v1，store `cache` | 查询缓存，key `react-query-cache` | MAIN@3592595 |
| localStorage `agent-studio-graph` | ReactFlow nodes/edges JSON | agent_studio@177279 |
| localStorage `_mixlab_share_screen` | 屏幕选区 JSON | realtime@7455 |
| `evai_canvas_settings_modes` | official/custom、flux local/cloud 模式 JSON | MAIN@537478 |
| `text_model`、`preferred_media_models_v1` | 选中模型与 image/video key JSON | MAIN@548946 |
| `disabled_tool_ids`、`known_tool_ids`、`reasoning_effort` | 工具选择和推理设置 | MAIN@548946 |
| `codex_agent_reasoning_effort` | low/medium/high/xhigh，默认 medium | MAIN@303705 |
| `vite-ui-theme` | theme preference | MAIN@3592595 附近 |
| `comfyui-publisher-repo/revision/model-repo/model-revision` | workflow publisher 来源选择 | 主 bundle 业务设置 |
| `canvas-side-panel-width`、`comfyui-sidebar-width` | 布局偏好 | 主 bundle 业务设置 |
| ImageManager sessionStorage | sourceDraft/editor 与 snapshot JSON | ImageManagerPage chunk |

查询缓存默认 staleTime 5 分钟、gcTime 10 分钟。媒体封装在 MAIN@225786 `imageStorage` 和 MAIN@228912 `fileStorage`，支持 upload/get/delete/resolve，后者最大输入 25 MiB，底层调用 `writeDesktopBlob`；实际 Electron 磁盘目录、blob 元数据文件格式和删除语义需与主进程证据对齐。

## 问题状态和后续最小验证

已回答：renderer HTML/module 入口、顶层导航与 route tree、登录请求构造及设备桥调用、画布自动保存与冲突处理、Codex 命令/event 桥、官方模型配置同步、提示词请求、屏幕选区与截图输入、Agent Studio 图存储、案例 API client、主要 browser storage keys。

部分回答：完整画布节点生成链、ComfyUI 执行/取消/回流；真实媒体对象存储链；Codex backend/子进程；本地 API origin 与路由；已通过 renderer 找到入口，需主进程/backend 补齐。主 bundle 图提取受 alias state limit 限制，源码切片支持上述窄结论但不能给出全局静态覆盖率。

未解决：远端官方配置当前内容、用户当前 provider/API key、真实响应 schema 样本、实际 analytics 启用情况、当前监听端口、功能可达性/权限限制、Agent Studio 图是否存在未发现的执行引擎。这些没有作为事实推断。

后续运行时操作（本轮没有执行）：

1. 在另行授权的测试账号中打开登录并观察过滤后的请求元数据，核对 renderer origin、机器标识 header、401/token 更新；不要保存明文密码/token。
2. 创建/编辑一次测试画布，观察 Begin/Chunk/End 与保存 revision 事件，再重启确认恢复；验证 debounce、冲突重试和媒体引用是否一致。
3. 使用小型文本任务启动/打断 Agent，会话按 submissionId/workspaceId 对照 IPC 和事件；验证子进程生命周期、请求确认与 UI 回流。
4. 打开设置并加载官方模型，观察 COS JSON、本地 `/api/config/evai-official` 与主进程同步；验证当前生效 provider，不把默认 URL 当实际地址。
5. 选择一个测试窗口进行屏幕连接，截取非敏感小区域运行单图编辑；观察截图/提示词/工作流执行链和退出后媒体轨道释放。
6. 以测试资源收藏一次图片并删除，核对 JSON 元数据和 blob 生命周期；验证存储配额与去重分支。
7. 打开 Agent Studio，修改图与侧栏字段、刷新重开；确定哪些字段真正持久化，再寻找执行按钮或网络调用，避免用页面名称推断执行能力。
