# Naw + LiangShun 集成工作流

完整融合版位于 [workflows/naw-liangshun](../workflows/naw-liangshun/README.md)，不是只有 layout-review。
Naw 提供身份、预算、单件写入、读回、恢复和验收；LiangShun 提供关系布局、宏候选、功能分区、网格路由和方法。

先读 [使用说明](../workflows/naw-liangshun/docs/FUSION.md)，再加载
[主 Skill](../workflows/naw-liangshun/skills/pcb-workflow/SKILL.md)。不要让根构建器和融合版同时修改同一 PCB。

## 验证

需要 Node 24+、Python 3.10+（仅网格路由，标准库）。

```powershell
$env:PCB_PYTHON = '<Python 3 解释器>'
cd workflows/naw-liangshun
node 05-tests/run-workflow.mjs
```

`npm test` 验证根工作流；`npm run test:integration` 验证融合版。两者分别报告，不能互相代替。
只保留本流程生成的六器件滤波及合成回归样例；本机配置、客户数据、真实 STM32/FPGA 板、任务预算和运行历史未发布。离线回归不等于原生 DRC、冷开和制造验收。
此次任务只提交并推送功能分支，不申请或执行 PR 合并。

## 来源与维护

Naw 工作流与 LiangShun 三类 Skill 的融合已由用户确认授权。LiangShun 算法/文档保留原作者署名及哈希，见
[来源清单](../workflows/naw-liangshun/docs/fusion-sources.json)。第三方规则仓库仅登记版本，不包含嵌套仓库。
后续修改小步提交，保留上游默认功能，分别重跑根测试和融合测试。
