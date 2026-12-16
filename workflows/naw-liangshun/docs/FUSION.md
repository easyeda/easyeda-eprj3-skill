# Naw 与 LiangShun 的布局布线融合

主入口是 `skills/pcb-workflow/SKILL.md` 和 `pcb-agent.mjs`。保留原有任务、布局候选、自定义坐标、线路候选、
源码单件写入、布线保护、预算、读回、恢复、DRC 和冷开流程；新增算法只计算候选。

## 已接入

| 能力 | 来源与接入 |
|---|---|
| 行、功率链、板边阵列、重复模块、near/under、功能分区和剩余件 | LiangShun place/floorplan；`suggest kind=layout_program` |
| 宏布局备选 | LiangShun macro_enum；layout_program 的 macro，显式位姿组合最多 4096，不自动采用 |
| 网格布线 | LiangShun router.py；`suggest kind=routing_grid`，最多 8 个双端新网，指定层，矩形板框，有界时间/网格 |
| 几何、轴线、关系、容量、配对与等长 | `geometry_audit/service_axis/relation/corridor_capacity/pair_audit`，已接正常 suggest |
| 束状蛇形、普通路径、地铜、缝合孔、位号、解析和原生验收 | 复用 Naw 既有实现；不接第二套宽松执行器 |
| 方法论与纯提示词 | 接入 Skill 的 references/liangshun，并保留原作者署名 |

布局使用数据化 operations，每项给出 refs、args 和 reason，不执行外部 JS 决策文件。固定孔不凭假设移动；
holes/centerOn 不对外开放，机械定位用明确 at 和项目约束。原始方法文档只作来源参考，旧 CLI 和人工对标不能覆盖主工作流。

## 离线验证

需要 Node 24+。网格路由需要 Python 3.10+，仅使用标准库，无 pip 包。

```powershell
$env:PCB_PYTHON = '<Python 3 的绝对路径>'
node 02-pcb-generator/scripts/fusion-plan.mjs --context 05-tests/fixtures/fusion/context.json --request 05-tests/fixtures/fusion/layout.json
node 02-pcb-generator/scripts/fusion-plan.mjs --context 05-tests/fixtures/fusion/context.json --request 05-tests/fixtures/fusion/routing.json
node 05-tests/run-workflow.mjs
```

结果为候选 JSON；不创建 PCB，不启动 EDA，不代表原生验收。可选 `--output result.json` 仅新建 JSON，拒绝覆盖。

## 真实任务

```powershell
node pcb-agent.mjs suggest --task <task.json> --request <request.json>
```

请求字段为 `schema: pcb-interactive-suggest/v1`、`kind`、`input`，结构参照合成样例。
真实入口使用当前 readBoard 的几何和 revision；布局绑定原生外廓和项目检查，布线绑定必需线宽与出口。
layout_program 的 next、relation 候选和 routing_grid 的 selections 含标准 act 请求。
AI 每次只选一步执行，写后读回成功后重新观察、重新计算，不能把预演当已写入。

旧铜返工、GND、复杂多端网和凹形板继续走既有 path/group/rework/ground。网格候选不支持的几何明确拒绝。
配对和等长核算不代表差分耦合、阻抗或回流合格。
网格输出先按实际 `connect_path` 规则逐段校验，再检查段序连续与换层过孔；无法证明时按路径格式拒绝。
弯角搜索角度与栅格属于候选算法近似，不代替原生 DRC、真实焊盘局部几何复核或制造审查。布局核使用保守矩形阻挡外廓；受支持原生源之外、缺少可信外廓或原生记录不完整时必须阻断。

## 回归与维护

`05-tests/run-all.ps1` 调用可移植回归；`05-tests/run-all.ps1 -Historical` 追加历史验收。
混合文件里的通用测试照常运行，只排除分类表列出的具体历史案例。历史数据缺失为 NOT_RUN，不算通过。
来源映射见 SOURCE-MAP.md，逐文件原始/适配哈希见 fusion-sources.json。
融合版推到上游分支的独立目录，保留上游默认流程，不自动申请或执行 PR 合并。保留本流程生成的六器件滤波回归样例和合成输入；不携带真实 STM32/FPGA 工程、客户板、任务与运行历史。缺少私有材料的历史检查由分类表单列为 NOT_RUN，不计为通过。
