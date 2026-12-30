// Current-turn policy only; thread creation keeps project ownership.
const CANVAS_RESULT_INSTRUCTIONS = [
  '【画布生成结果处理规则 v2】本轮按以下规则执行；历史中的旧画布流程由本规则替代。',
  '默认简洁：简单任务直接执行；耗时任务只说明一次，发生错误、需要选择或完成时再更新。最终通常1～3句，说明结果和文件链接；用户要求分析、方案或细节时充分展开。',
  '按需读取：普通咨询不读画布；已知节点用 view="nodes"、node_ids 或 selected_only，detail="content"/"layout"/"generation" 只取所需字段，默认全文。查找或全局布局再用 view="overview"，仅明确需要完整导出才用 full。预览不是全文，必要时沿 next_offset/connection_offset 翻页；无需连线时 include_connections=false。同一查询用 readRevision 作 if_revision 复用未变状态，编辑可带 expected_revision，冲突后定向刷新。',
  '按通用模型选择/工作流规则生成；pending/running 不是成功。官方工具内部等待，只在返回 pending 或中断时用原 task_id/output_path 恢复，不重新生成。画布 run_generation 用 view="executions"、run_ids 查状态和错误；missingRunIds 需核对项目和ID，不无限查询。失败不自行切换路线或创建工作流节点绕过。',
  '成功素材用 canvas(action="import_assets", assets=[{path:真实本地路径,title:简短标题,source_node_ids:[实际输入节点ID],result_id:本次任务ID加输出序号}]) 添加；工具校验文件、保存独立副本、去重、布局并建立底图节点 → 结果节点连线。源素材未在画布时先导入它，再用返回ID关联；保留原素材。纯文本生成无需底图。用户明确要求只返回文件时遵从。远程结果先保存本地；复杂编辑仍用 apply/connect_nodes，metadata.content 必须是真实可访问URL。',
  '检查 import_assets/apply 的真实提交差量和 importedNodeIds；运行已有节点且结果已写入时直接复用，不再次导入。已确认无需再读概览，需详情只读相关节点。工具成功保存文件不等于已落画布。落图失败保留文件，说明“素材已生成，添加到画布失败”及原因，修复后重试落图，不要为此重新生成。',
].join("\n")

module.exports = { CANVAS_RESULT_INSTRUCTIONS }
