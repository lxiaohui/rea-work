# Evai 3.3.9 无界画布实现

无界画布把素材、节点、生成任务和对话放在同一个项目里。界面由 React 渲染。Electron 的 IPC 和仓库 Worker 负责项目文件，本机 Python 服务处理媒体任务，本地 ComfyUI 由 Electron 的工作流服务连接。生产窗口从本机服务加载画布页面，项目编辑器的路由是 `/infinite-canvas/canvas/$projectId`。

```mermaid
flowchart LR
    A["React 画布<br/>节点、连线、视口"] -->|"保存项目"| B["Electron IPC → 仓库 Worker"]
    B --> C["项目 JSON、素材文件、运行记录"]
    A -->|"运行节点"| D["本机媒体任务 API / ComfyUI"]
    D -->|"状态、输出文件"| A
    E["图片创作模式 / Evaix Agent"] -->|"读取、修改、导入结果"| A
    A -->|"选取参考图片或视频"| E
```

## 1. 无界视口由坐标变换实现

- 项目中的节点保留世界坐标 `position.x/y` 和宽高。视口只有 `{ x, y, k }`，其中 `x/y` 是屏幕偏移，`k` 是缩放倍数。内容层用 CSS `translate(x, y) scale(k)` 统一变换，指针坐标用逆变换算回世界坐标。滚轮缩放以鼠标指向的世界坐标为锚，范围是 **5% 到 500%**。网格使用 CSS 渐变，格距和偏移随视口更新。
- 交互卡片是 React DOM。端口之间的连线用 SVG 三次贝塞尔曲线，另有一条较宽的透明路径响应鼠标命中。框选在世界坐标中维护矩形，连接线、节点和选框跟随同一个视口变换。支持拖动、缩放、框选、多选、编组、小地图和撤销重做。
- 拖拽平移和滚轮缩放用 `requestAnimationFrame` 更新内容层的 CSS 变换，React 状态约每 80 ms 同步一次，交互结束时提交最终视口。节点与连线分别用空间网格索引，查询范围加了 120 屏幕像素的预留边距，减少进出视口时的重绘。按节点的交互和运行状态，部分离屏节点仍会保留。
- 缩小且画面变密时，普通节点换成 **Canvas 2D 概览层**，只绘制轮廓、标题、缩略图和简单状态，通过轻量 DOM 区域保留交互。正在运行或展开参数面板等需要细节的节点仍用完整组件。缩放阈值具有滞回，例如在视口内有至少 120 个节点且缩放不超过 35% 时可以进入概览。该分支在节点数量减少或缩放放大后退出，减少来回切换。

项目包中的 `bP`（249000 附近）绘制连线，`PR`（311108）更新视口，`TR`（318670 附近）决定何时切换概览，`DR`（319599）绘制概览，`Ax`（324759）实现空间索引。视口查询与概览选择在 742999–744270，项目渲染在 809339–811000。安装包内 `electron/test/fixtures/canvasViewportScrolling.cjs:12` 可定位原工程中的 `InfiniteCanvas` 组件。 [当前画布项目包](</C:/Program Files/EvaiCore/resources/react/dist/assets/_projectId-CA9e2sA_.js:226>)

## 2. 节点和连线同时承载布局与输入关系

项目文档保存 `nodes`、`connections`、`viewport`、背景、项目内会话及当前会话指针。单个节点有 ID、类型、标题、位置、宽高及 `metadata`。普通类型包括文字、图片、视频、音频、编组。生成器和 ComfyUI 工作流各有节点定义，注册表提供类型、默认尺寸、元数据及可用能力。

一根连接记录源节点和目标节点，还可以带上 `sourcePort`、`targetPort` 和 `dataType`。建边时校验源输出和目标端口，对同一单值端口的新输入会替换原连接。运行生成节点时，沿入边解析并去重素材。文本拼入提示词，图片、视频和音频分别进入对应参考输入。撤销和重做使用内存快照，有 50 条和约 32 MiB 的预算，并对运行中节点的部分元数据作合并处理。

主包中的 `createDocument`（3608290 附近）创建项目，`registerNodeDefinitions`（3624460 附近）注册节点类型，`canConnectCanvasNodes`（3634890 附近）判断能否连线。项目包中的 `na`（227122）读取连线输入，`connect_nodes`（494944）建立连接，撤销重做在 238995–239812。 [当前渲染主包](</C:/Program Files/EvaiCore/resources/react/dist/assets/index-ISixRGtm.js:1201>)

## 3. 直接生成与 ComfyUI

| 入口 | 执行与回填 |
| --- | --- |
| 图像或视频生成节点 | 提交前记录任务 ID 和生成参数，然后向本机 `/api/media/generate` 发送模型、提示词、比例、时长和参考媒体等字段。正常等待期间约每 3.5 秒查询任务状态，完成后把输出归档为素材并写回节点或结果位。异常分支可用同一个任务 ID 查询状态或基于保存的请求重试。Python 服务把媒体任务写入 SQLite 的 `media_generation_tasks` 表。 |
| 文本生成节点 | 组装文字和图片输入，通过本机 `/api/llm/chat` 调用模型并消费返回内容。 |
| 本地 ComfyUI 工作流节点 | 将连接输入和面板参数注入 workflow，Electron 服务检查环境并通过 `/prompt` 入队。界面消费进度事件，并用查询历史记录补充状态。输出经 `/view` 取回并归档，生成和工作流有连接的结果节点。 |
| 云端工作流 | 云端方案进入本机媒体任务接口，由服务端路径分发和跟踪。 |

编组运行时，调度器在组内可运行的节点之间建立依赖。已满足依赖的分支可并行。上游失败会跳过依赖它的节点，卡在循环依赖中的待运行项会标记为 `cyclic`。组和各节点尝试写入 `runs.json`。应用重启时，未结束的组运行及尝试标记为 `interrupted`，媒体任务有单独的恢复记录。

项目包中的媒体入口是 `Uj`（11192），由 `Qm`（9037）查询状态，`jM`（215695）写回结果。文本入口是 `fx`（219700 附近），云工作流入口是 `Q2`（196072）。`Qw`（576369）构造工作流输入，`x4`（621155）执行节点，`fC`（792551）调用 `OO`（673724）调度整组。本地 ComfyUI 编排可定位到当前 ASAR 内 `electron/comfyui/comfyUIWorkflowService.js:1248`。当前 Python 发布包的 `routers.media_generation.generate_media` 和 `services.media_generation.tasks.MediaGenerationTaskStore` 提供相应路由与持久化。 [代理工具使用的同一媒体接口](</C:/Program Files/EvaiCore/resources/codex-mcp/evai-imagegen/server.js:934>)

## 4. 项目侧栏有两种 Agent 模式

- **图片创作模式**默认选中，使用 LangGraph 在模型和工具之间循环，侧重图像创作和修改。遇到需要另一类能力的任务，可以经用户确认转交给 Evaix。
- **Evaix Agent**通过 Codex app-server 运行，拥有画布项目的工具上下文。两种模式分别记住会话。点选画布中的图片或视频时，应用为对话创建本地参考快照，并带上项目和节点信息。
- 内部画布工具有 `read`、`apply`、`import_assets`。它可以分页读取节点、连线和执行状态，可以批量创建节点、连线或提交节点运行。写入可以附带预期的场景版本，有冲突时重新读取。符合自动交付条件的媒体输出会先验证、按内容取得快照，再按结果身份去重，避开已有节点摆放，有来源时补连线。保存成功后，工具返回导入结果。

项目包在 699872 和 701027 定义模式及活动会话，`S4`（639091）处理工具请求，`k4`（636720）规划结果节点和连线。当前 ASAR 内，`electron/services/codexAgent/` 下的 `ipc.js:115` 选择引擎，`creativeAgentGraph.js:33` 运行创作模式，`creativeAgentService.js:82` 处理转交，`service.js:186` 声明画布工具，`service.js:3777` 和 `canvasAssets.js:35` 处理生成结果。 [画布参考快照](</C:/Users/host/Desktop/rea-work/EvaiCore-analysis/sources/electron/services/codexAgent/canvasReference.js:15>)

## 5. 保存与恢复

- 项目列表先取摘要，打开时加载完整文档。编辑触发每个项目独立的 400 ms 防抖。待保存快照合并、串行发送，遇到 revision 冲突时读取当前版本并重试一次。窗口关闭有等待待写入内容的握手。
- Electron preload 经 IPC 把请求交给仓库 Worker。默认仓库在 `<userData>/canvas`，可配置素材库根目录。文档按 256 KiB 分块传输。项目的 `project.json` 是 v2 的 `canvas-stream` 头，包含 revision 和文档摘要。正文存为 `projects/<id>/documents/<sha256>.json`，旁边的 `.refs` 记录素材与请求引用。头文件通过临时文件、同步和重命名发布，读取时校验文档哈希。
- 素材库按 `storageKey` 找实际文件，页面通过 `evai-asset://media/…` 访问。图片可取由 Sharp 生成的分档 WebP 预览，视频支持 Range 请求。较大的生成请求保存在单独的 sidecar 文件。Agent 导入结果也可引用会话工作区下的不可变本地快照。
- 导出可生成包含 `projects.json`、关联媒体和请求的 ZIP。旧 Excalidraw 项目有独立迁移路径，图片、视频和文字转成新版节点，保留旧 JSON 备份。

主包在 115609 定义仓库桥，在 3605393–3609080 管理保存队列，在 3610930–3613010 延迟加载项目，在 3174900–3177200 处理关闭握手。当前 ASAR 内 `electron/preload.js:156` 和 `electron/ipcHandlers.js:592` 提供 IPC，`electron/services/canvasProjectRepository.js:185` 定义仓库布局。以下提取副本的对应实现已与当前包对照。 [仓库 Worker](</C:/Users/host/Desktop/rea-work/EvaiCore-analysis/sources/electron/services/canvasRepositoryWorker.js:203>) · [流式文档提交](</C:/Users/host/Desktop/rea-work/EvaiCore-analysis/sources/electron/services/canvasProjectDocumentStore.js:148>) · [素材读取](</C:/Users/host/Desktop/rea-work/EvaiCore-analysis/sources/electron/services/canvasAssetProtocol.js:30>) · [旧项目迁移](</C:/Users/host/Desktop/rea-work/EvaiCore-analysis/sources/electron/services/legacyCanvasMigration.js:78>) · [当前导出代码](</C:/Program Files/EvaiCore/resources/react/dist/assets/canvas-export-D69RmL2b.js:1>)

## 证据范围

- 版本取自本机 `EvaiCore.exe` 和 `app.asar` 内的 `package.json`，均为 3.3.9。ASAR SHA-256 为 `71e7a64aff89bcd8cb7f8f8842086e7c4703c0941e75541f54ebc7e43ceecb22`。同目录既有的总报告对应 3.2.6。
- bundle 中的数字定位为从零开始的 UTF-16 字符偏移。REA 对当前项目、主题和导出三个 chunk 做了静态结构分析，Evidence ID 为 `ev_44f79ea345af97a8bda00c0e76fb94be908a98235d3328d223bae0e556b2bd0a`，深链路通过当前 bundle 和 ASAR 源码切片复核。
- 本次验证覆盖发行包中的实现。真实账号下各模型的可用性、实际生成效果、性能和重启恢复结果仍需运行时验证。
