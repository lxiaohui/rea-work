# EvaiCore REA 证据复用说明

- `rea-evidence.json` 是本轮 REA session 的完整可导入 Evidence bundle（208 条记录、0 条 Unknown revision）；后续用 REA `import_evidence_bundle` 从该绝对路径导入，可恢复原 Evidence ID 与引用关系。
- 导入后先用 `get_evidence_bundle` 的 summary/records 分页定位记录，再把相应 `evidence_id` 作为 retained Evidence 来源交给兼容的 `inspect_analysis_view` 或其他工具。不要重跑已完成的大型 ASAR、renderer bundle 或 pyc 分析；查看 [analysis.md](analysis.md) 第 12 节与本目录 evidence index。
- `evidence-index.json` 是轻量 ID/目标/操作导航索引，不可导入。`backend-evidence-index.json`、`renderer-evidence-index.json` 同样是领域导航材料，不替代完整 bundle。
- 本包来自静态分析，不含运行时验证。Python pyc 项只有 code object/名称/常量/字节码摘要，不能恢复控制流。完整 bundle 保留证据原始内容，可能包含随包字符串或其他敏感字段；按敏感分析材料保管，分享前检查，不要从 bundle 值推定其仍有效。
- `agent-storage-evidence.json` 是较早阶段单模块 checkpoint，不是最终 bundle；最终复用入口是 `rea-evidence.json`。
- 报告与源码提取副本仍受报告中工具覆盖边界约束。任何需要运行应用、连接真实账号或改变本机配置的验证，都应在隔离测试环境中另行进行。
