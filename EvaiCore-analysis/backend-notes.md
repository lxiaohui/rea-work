# Python 后端静态补充分析

本笔记供主报告整合。对象为安装目录中的 `resources\\server\\dist\\main\\main.exe`，以及从该 PyInstaller 容器提取至本分析目录 `backend-pyc` 的业务模块。仅解析交付物，未启动、附加或调试目标，未读取用户实际配置或数据库。

## 证据与边界

- PyInstaller 容器完整清单：`ev_e07384dcb61dd4babd81ab1fe3fc0117af756fdbe2a375b7bb7168b6b6d0a7c6`；摘要：`ev_622b11f541c13108cb489f8b0327118849ce83c8be0992422be7d10899c7541c`。容器识别为 PyInstaller 2.1 格式，并含 CPython 3.12 业务代码；这不是 PyInstaller 构建工具发行版本证明。
- 容器 SHA-256：`8cc21d271817cbd86baf55d26568a599abd9c470d22019890e43d67cca7d4a96`。
- 已提取 103 个业务 pyc 文件；复用会话中 49 条 `inspect_python_pyc` 记录。完整导航索引在 `backend-evidence-index.json`。Python 主模块位于 `backend-pyc/main`，其他模块在 `backend-pyc/PYZ.pyz/`。
- REA pyc 工具仅保留代码对象、符号名称、常量及字节码长度/哈希，**没有反汇编、反编译或执行 Python**。下述函数“关联”来自同一代码对象中的名称与常量，不等于完整控制流；函数起始行是 pyc 的 `firstlineno` 元数据，不是已恢复源码的精确语句行。部分长 SQL/说明常量只返回截断预览，不补写缺失部分。
- `_internal` 目录静态摘要：272 个节点、286 个 occurrences；存在 Python 3.12 DLL、SQLite 等依赖资源。摘要 `ev_70459c7bca17133260d7bf8f4627d88f8b0b962e5919388f85f05f1f3e70833b`；分页清单 `ev_1e9f55e6580bcbc99ca5e9e4fc6f7902fa748120d7f5105e1faeb3e8d075c1d2`。

## 主服务、启动约定与本地认证

`main.py` 模块包含 `FastAPI`、`LocalAuthMiddleware`、`socketio.ASGIApp`、`uvicorn.run`、`include_router` 等名称，以及 `127.0.0.1`、`--port` 和默认端口整数 `57988`。这支持“桌面包装层旁的本地 Python HTTP/Socket.IO 服务”架构；实际监听地址和端口须运行时观察。证据：`ev_baf4e602f917d70fcd7dbfc114df2d681200eb10aefea7ce3ebf45c059d50cbe`。

| 定位 | 静态内容及用途 |
|---|---|
| `main.py:65 initialize` | `config_service.initialize`、`broadcast_init_done` 名称；初始化配置并通知连接端的关联。 |
| `main.py:73 lifespan` | `initialize`、`seed_default_comfy_workflows`、`seed_default_comfy_media_models`、`media_generation_tasks.resume_pending`、`suspend`；支持启动/退出阶段的工作流种子与媒体任务恢复/挂起设计。确切调用顺序仍为未知。 |
| `main.py:113 NoCacheStaticFiles` / `:114 get_response` | `Cache-Control`、`no-store, no-cache, must-revalidate, max-age=0`、MIME 修正名称。 |
| `main.py:131 serve_react_app` / `:156 serve_react_static_or_spa` | `index.html`、`FileResponse`、路径 `resolve`/`parents` 检查名称；模块声明 `UI_DIST_DIR`、`react/dist`、`/assets`、`/{path:path}`。 |
| `main.py:140 health_check` | 模块路径常量 `/api/health`；函数说明为 Electron 验证 bundled server readiness；引用 PID、`CONTENT_SERVER_VERSION`、`UI_DIST_DIR`、`USER_DATA_DIR`、`IS_PACKAGED`。 |
| 模块 | `/socket.io` 与 Socket.IO ASGI 包装；后端路由模块包括 config、image、workspace、settings、llm、media、ComfyUI runtime/publisher、legacy_canvas 等。 |

本地认证由 `services/local_auth.py` 声明。模块头为“Authentication and origin policy for the loopback desktop service”；请求头名 `x-evai-local-token`，环境变量名 `EVAI_LOCAL_API_TOKEN`、`EVAI_ALLOWED_ORIGINS`、`DEFAULT_PORT`。函数 `allowed_origins:15` 含 loopback origin 和开发 origin `http://localhost:5174`；`is_authorized:32` 引用 `hmac.compare_digest`、token header 和 origin 集合；`LocalAuthMiddleware.__call__:58` 包含 HTTP scope/headers 的处理名称。Socket.IO `connect` 也引用 `is_authorized`。这是认证机制存在的静态证据，不能证明所有实际请求均被覆盖或拒绝。未观察或展示任何 token 值。证据：`ev_eb73f89d150542db77b6e16c8fdda01c4352cc49833a11b0194b3a6779faf479`、`ev_0e8d4a2c82b889a0d1057297fad38eb2444fdcef09f18dd916d7a395cf6c0a54`。

## LLM 与模型配置

### LLM 调用关联

`routers/llm_router.py` 模块声明前缀 `/api/llm` 与成员 `/chat`；`SimpleLLMChatRequest:30` 含 `text_model`、`prompt`、`system_prompt`、`input_images`、`temperature`；`TextModel:23` 含 provider/model/url/provider_type。

`simple_llm_chat:132` 同时引用 `require_text_model_config` → `create_text_model` → `SystemMessage/HumanMessage` → `ainvoke/invoke` → `_normalize_ai_content`，并声明异常类型 `APIConnectionError`、`APITimeoutError`、`httpx.HTTPError` 和 `LLM request failed` 文本。这是后端提供模型校验、构造、多模态输入和响应文本归一化的关联证据。图片处理 `_read_image_as_data_url:43` 包含三类引用：已有 `data:`、本地 `/api/file/`/asset、`HttpClient.get` 远程图片，及 base64/data URL 组装名称。Ollama 图片输入的拒绝文案亦存在。

证据：`ev_87a9d6f54503073ac4410252f79341288291bff9469fb779e3dbe907c9999b74`。

`services/text_model_factory.py:create_text_model` 含 Anthropic/Google 模型加载辅助函数；`services/reasoning_service.py` 含供应商/模型家族推理参数规范化函数。仅证明适配分支存在，不证明依赖成功导入或某供应商请求已发生。证据：`ev_e50d394826342f5fdc2b66edf904459182f1bb5633bb53c01928d2522c17f3e1`、`ev_634614c229083bc2a5b4ce47e9399221c311214421aee4f5ef6cbe9d5d146fce`。

### 配置读写与发现

`routers/config_router.py` 模块声明 `/api/config` 及 `/exists`、`/evai-official`、`/evai-official/route`、`/test`、`/models/discover`、`/test-model`。

- `update_config:193` 引用 `Request.json`、`_validate_models_before_save`、`config_service.update_config`、`tool_service.initialize`。
- `_validate_models_before_save:59` 声明 provider/models、endpoint_type、capability、protocol、input_image_format、supported_endpoint_types 校验错误。
- `test_provider_config:207` 说明常量为“Real availability check by making a minimal inference call”，引用 `probe_provider_config`；因此这是**代码预定的网络测试路径**，本轮并未实际发起测试。
- `discover_provider_models:252` 引用 `discover_provider_text_models`；`test_provider_model:287` 引用 `validate_provider_model`。
- `update_evai_official_config:165` 引用 `set_evai_official_llm_config`、`initialize_official_routes`、工具重新初始化；`select_evai_official_route:181` 读取 `baseUrl` 并引用 `select_official_route`。

证据：`ev_39cb532c6c48a73f5ab6dd4f9c087ad2090e15f922eccc488ce893b47ea9fa8e`。

`services/config_service.py` 的 ProviderConfig 结构包含 `url`、`api_key`、`max_tokens`、`models`、`provider_type`、`enabled`；ModelConfig 包含工具、视觉、embedding、reasoning、web_search 能力标志及媒体/端点配置。构造函数 `:125` 声明 `CONFIG_PATH` 和 `config.toml`；初始化与更新函数引用 `toml.loads/dump`、`aiofiles`、`open`，默认数据目录相关名称为 `USER_DATA_DIR`、`user_data`、`files`。配置结构中存在凭据字段，但未读取真实配置，也没有确认落盘加密或运行时值。证据：`ev_f376bf3b84d7b49859b4d25cae7f81ba53d100c7b078172192e02169489f2e29`。

## 媒体生成、任务与 ComfyUI

### 统一媒体 API 与持久任务

`routers/media_generation.py` 模块声明 `/api/media`、`/upload-cos`、`/upload`、`/generate`、`/tasks`、`/tasks/{task_id}`。`MediaGenerateRequest:111` 含 task_id、canvas_id、model、prompt、aspect_ratio、resolution、size、quantity、duration、图片/视频/音频输入及生成音频等选项。

`generate_media:167` 关联 `media_generation_tasks.get/create/resume_pending`、工具/模型配置解析；局部 job lambda 分别关联：
- `generate_cloud_workflow`；
- `generate_media_with_comfy_workflow`；
- `generate_media_with_model_tool`。

因此这是同一 API 接入云工作流、ComfyUI 工作流和供应商媒体模型的静态分流设计。任务查询与取消函数 `list_media_tasks:228`、`get_media_task:234`、`cancel_media_task:243` 都引用同一 task store。上传路径引用 COS 上传辅助函数，或本地 `save_assets_bytes` 并构造 `/api/file/`。证据：`ev_4f5929ffcd87c93469c458990d92440946e659c9915273e9c6e634865732e0be`。

`services/media_generation/service.py:generate_media_with_model_tool:120` 引用模型配置、provider key 轮换、official route 选择、协议候选、图片/媒体输入上传、`MediaRuntime`、`get_media_generation_adapter.generate`、`normalize_media_assets` 与任务 checkpoint。`_remember_media_protocol:96` 引用 config 更新，键名 protocol/input_image_format；支持协议自动选择后记忆的设计推断。不能仅凭符号表判定回退触发条件和实际成功顺序。证据：`ev_17b6e1c6b2d22f318e5cee051d5416e93894818ac57b8872c3453ccd45e5ef6a`。

`services/media_generation/tasks.py` 声明 `localmanus.db`、`sqlite3`、`media_generation_tasks` 表，SQL 预览显示 task_id 主键和 payload 列，`_persist:109` 完整常量为 `INSERT OR REPLACE INTO media_generation_tasks (task_id, payload) VALUES (?, ?)`，payload 使用 `json.dumps/loads`。任务字段含 status/assets/error/created_at/updated_at/upstream/descriptor。状态常量含 pending/running/completed/failed/cancelled，另有 importing/checkpoint 恢复逻辑。恢复函数 `recover_persisted_media_task:289` 说明保留 wire 数据、避免新任务身份；中断和远端状态不确定时的“不自动重新生成”提示存在。可确认持久任务/恢复机制的实现材料，不能确认重启恢复有效性。证据：`ev_f767821e4598e6f6d2278251d8435a698951e61e4b8c4ae350c8c59e22c46dea`。

### ComfyUI 工作流路径

`routers/evai_render.py` 模块声明 `/api` 前缀及：
`/evai_render/comfyui/status`、`/evai_render/comfyui/media-model/run`、`/evai_render/comfyui/run`、`/evai_render/start`。`start_evai_render:754` 引用 `asyncio.create_task`、`_run_render_job`、`add_stream_task` 和 session/canvas/client_task/tool_call 标识；`_run_render_job:631` 引用 DB 工作流查询、`run_registered_comfy_workflow`、asset 路径、PNG metadata 和 `broadcast_session_update`，存在事件类型 `evai_render_result`。状态检查和执行函数包含“缺少工作流/节点/模型”文案及 ComfyUI 未启动错误。证据：`ev_2998e0eafa974d33c5caf871fd065e01e6d52448b91e5301706950017e4b0fa1`。

`routers/comfyui_execution.py` 的关联：
- `check_comfy_server_running:46`：`HttpClient.get`，路径 `/api/prompt`；
- `WorkflowExecution.connect:256`：`websockets.connect`，`ws://`/`wss://` 与 `/ws?clientId=`；
- `queue:271`：`HttpClient.post`，`/prompt`，JSON 响应与 `prompt_id`/node_errors；
- `watch_execution:311`：WebSocket 消息 JSON、prompt_id 过滤关联，历史路径 `/history/`；
- `on_message:362`：status/executing/execution_cached/progress/executed/execution_error；
- `on_status/on_executing/on_progress/on_executed`：`send_context_event`、`tool_call_progress`，输出 images/gifs；
- `format_image_path:358`：`/view?` 与 urlencode；
- `upload_image:487`：`/upload/image`、大小约束与响应 name 检查。

以上是可定位的请求构造/响应处理静态材料，未对 ComfyUI 发起请求。证据：`ev_ce353f1ccfe73fad4a4a26200a50eb486fd1b9b7e88573a27aabfc2bd04bc2ef`。

`services/comfyui/environment.py` 声明缺省 `http://127.0.0.1:8188`、`USER_DATA_DIR`、`registry.json`、`load_registry`、`active_environment`、`active_comfyui_api_url`。实际激活环境和 URL 未读取。证据：`ev_f23f4477f0e142ff7f8335c7612c238719c59866077c3918f3dcf9ffb28a1f8b`。

## 网络声明与请求构造

所有条目均为包内代码声明，**本轮没有观察任何网络请求发生**。base URL 可来自运行时配置，不可将路径片段当作固定公网目的地。

| 声明/构造 | 定位和证据 |
|---|---|
| `https://dashscope.aliyuncs.com/compatible-mode/v1/` | config_service 模块默认配置常量；`ev_f376bf3b84d7b49859b4d25cae7f81ba53d100c7b078172192e02169489f2e29`。 |
| `http://localhost:11434`，Ollama `/tags` | root_router `get_ollama_model_list:46` / get_models:72；`ev_de196f165287ac7acb7394dce68c8e45c590f809b7d946ae99904e2c45b329d8`。 |
| `/images/generations`，`/images/` | OpenAIImagesAdapter.generate:109；`ev_2ecbfd976dc2b229d861e048a4e4e08b98b32437ecd43e6bf13023432f0fced4`。 |
| `/videos`、`/videos/{id}` 构造片段、`/content`；轮询函数 | OpenAIVideosAdapter.generate:65 / _poll:108；`ev_394f9a0e214cbd28b00697dc240486db0dc11b1ab59d2483867dc36ad3677c42`。 |
| `/responses` | OpenAIResponsesMediaAdapter.generate:32；`ev_aae37a696d55dff04fda60bac42a23dc48037b2b05e06593b08e81eb020ed00b`。 |
| DashScope image/video adapter、task_id/status/error、`/tasks/` 轮询片段 | `ev_7834eca6afac64420fc812bc357f7cf33e0b2b3ac1983bb188194ccd77a0aae5`。 |
| VolcengineVideoAdapter generate/_poll、task_id/status/error 解析函数 | `ev_6ba075fb3995243b152cddacd59e3fd13d13ae37126307890ac90a905e4550b6`。未据截断/缺失常量补全完整 endpoint。 |
| 供应商 URL 规范化、endpoint/capability/protocol 候选和 Ollama/Gemini/DashScope/Volcengine base helper | provider_runtime_service；`ev_1e18181ec4a0767265aaa0e3199a289c39b3fabc947587801ca0234e2114144c`。 |
| `119.45.176.96` | 媒体任务恢复及 durable wrapper 中的 hostname 比较常量；仅证明特殊分支目标字符串，不能据此宣称连接该 IP；`ev_f767821e4598e6f6d2278251d8435a698951e61e4b8c4ae350c8c59e22c46dea`。 |
| `https://gitee.com/lmh110/comfy-ui-eva-model-manager` | settings router 维护插件目录常量；函数名称含 maintained catalog、克隆与依赖分析；`ev_b0b85d59cc867bf5e0f8b340f8daf2dab8e5ee7667033eb79bc3442642454ff3`。 |

`utils/http_client.py` 含 system truststore 初始化、certifi SSL context、httpx 同步/异步 client、aiohttp client 配置函数。存在客户端封装与系统证书集成材料；未判定实际代理、TLS 校验或证书加载结果。证据：`ev_bafa9a934fc9b26c658b821d6811f5e9ce26b63eb657de07bbcac00de2b49349`。

## 数据库、配置与文件存储

| 存储声明 | 静态实现材料 | Evidence |
|---|---|---|
| config.toml / CONFIG_PATH | TOML load/dump，provider/model 配置；USER_DATA_DIR 缺省 user_data。 | `ev_f376bf3b84d7b49859b4d25cae7f81ba53d100c7b078172192e02169489f2e29` |
| settings.json / SETTINGS_PATH | JSON load/dump；proxy、enabled_knowledge、enabled_knowledge_data 等键；写入用 Lock、临时文件、flush/fsync、os.replace 相关名称。 | `ev_4da289e2a419910ad4c9aa59a469162595cc7694a51306ac439e4c20185e2722` |
| localmanus.db | sqlite3/aiosqlite；WAL、synchronous=NORMAL、busy_timeout=10000、foreign_keys=ON；db_version 与 MigrationManager。 | `ev_c7b1c3938179000155e0d434be2bba7f8c2fc4c3c36eb3c21fb57118f2086fd7` |
| Canvas | save_canvas_data/get_canvas_data，JSON loads；迁移添加 chat_sessions.canvas_id → canvases(id)。只证明交付代码/迁移，不证明当前数据库仍含所有旧表。 | 上条及 `ev_f354dd1e2a47d6dd9e8a7aa234a02432bf673080c7b987c86efc30ed126dc725` |
| ComfyUI workflows/media models | comfy_workflows、comfy_media_models 表名；api_json、inputs/outputs、ui_schema、list_meta、workflow_key、manifest、is_builtin 等字段名；v7 migration 给 workflow 添加 workflow_key。长建表 SQL 存在截断。 | 上述 DB evidence；`ev_78dd9ed69c7c2abfb6ac5f4d63ee3b077fd1bfd0d4e717b95ba1822d2a636586`、`ev_9d42800d13a63332b8b86d42139b7fdfdeafcb88e478c2d8e239da7682813a6e` |
| 图片上下文 cache | upsert_image_context_cache/get_image_context_cache；file_id/summary_text/summary_status/provider 符号。 | DB evidence 同上 |
| media_generation_tasks | SQLite task_id + JSON payload；任务状态和 checkpoint。 | `ev_f767821e4598e6f6d2278251d8435a698951e61e4b8c4ae350c8c59e22c46dea` |
| Asset 文件目录 | get_assets_dir/read_dirs、find_asset_file、复制/迁移/保存输出与 bytes/cleanup 函数；支持媒体目录迁移与内容保存的设计。 | `ev_594d3459ca1ee7e1b9fb944f3bc97ee3d9fdef0a89cdd4bd2e047a84d73b8afe` |

`routers/workspace.py` 还声明文件创建、读写、删除、重命名、目录浏览、媒体缩略图和 explorer 打开路径；`_resolve_path`、`_workspace_path`、`_user_read_path` 是定位权限边界的后续静态入口，不能仅凭函数名判断限制充分。证据：`ev_7421d091713d1994f286fd2ef2155be65cb78c3b74cc1151aa906c3f9d3afdc0`。

## Socket.IO 返回通道

- `routers/websocket_router.py:connect:13` 引用请求环境中的 headers/origin、`is_authorized`、`add_connection`、`sio.emit`，事件 `connected`。
- `subscribe_session:32` 引用 session_id、订阅校验、`enter_room`、`session_room`、`get_recent_session_events`；事件 `session_subscribed`、`session_update`、`session_subscription_error`，错误包括 invalid_session_id/subscription_limit_reached。
- `unsubscribe_session:54` 引用 leave_room；`ping:67` 有 pong。
- `services/websocket_service.py` 存在 event_id、recent session events、broadcast_session_update、broadcast_init_done；`websocket_state.py` 存在连接集合与 session room 管理函数。
- 上述提供“HTTP/工作流操作 → session_update Socket.IO 事件返回前端”的实现关联；连接、重连和事件补发完整性须运行时验证。

Evidence：router `ev_0e8d4a2c82b889a0d1057297fad38eb2444fdcef09f18dd916d7a395cf6c0a54`；service `ev_7ae68ebf1d7080703419313952395fc7bb176c6eed2235053946c009c11b64af`；state `ev_923e55251e987510f505e39f60c2bd3bad4970e0d21568fc2783d0aecea8bb1e`。

## 供主报告引用的问题状态

已回答：
1. 后端交付格式、Python 魔数版本线索和主模块。
2. FastAPI/Socket.IO 服务、React 静态文件服务、health readiness、端口/环境变量约定。
3. LLM/媒体/ComfyUI 的业务模块、请求模型字段和主要静态关联。
4. TOML/JSON/SQLite/asset 文件的格式与主要代码入口。
5. 本地 token/origin 认证组件和 session 订阅返回通道的存在。

部分回答：
1. 前端操作到后端完成的整体链路：需与 renderer/Electron 证据拼接；pyc 暂无精确字节码控制流。
2. 完整数据库 schema：已识别表、迁移和字段名，部分长 SQL 常量截断；没有当前数据库实例。
3. 所有供应商实际 endpoint/body/错误响应：已识别协议适配类和路径，但 base URL/凭据/功能分支依赖配置。
4. 子进程、更新/安装：本后端范围仅见工作流/插件管理相关符号，进程与 updater 应优先用 Electron 原始 JS 证据解释。
5. 恢复、取消、重连：静态状态机/事件材料足够建立设计轮廓，尚无实际行为证据。

本轮未解决且需要以后授权运行时操作：
- 启动一次应用并观测 Electron 子进程命令、环境变量**名称**与本地监听：验证哪个后端被选择、实际端口和就绪判断，不记录 token 值。
- 触发一个无敏感内容 LLM 请求并捕获经脱敏的 HTTP/SDK 事件：验证配置来源、最终 base URL、请求体字段与响应归一化。
- 用可控 ComfyUI 实例运行一个小工作流：验证 /prompt → WebSocket progress → /history /view → 本地 asset → session_update 的真实顺序。
- 创建/取消媒体任务并做一次正常重启和一次中断恢复：验证 SQLite payload、checkpoint、是否复用远端任务 ID，以及“不自动重新生成”的实际条件。
- 在隔离测试用户数据目录变更设置/画布：比对文件和 SQLite schema/事务，验证路径重定向及配置落盘；只用虚构凭据。
- 订阅/退订、断线重连并复用同一 session_id：验证房间隔离、recent events 补发与订阅上限。
- 更新/插件安装/下载验证应由整体报告单独提出受控操作；本轮未触发。

