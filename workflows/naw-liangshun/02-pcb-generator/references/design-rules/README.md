# 设计规则总目录（原理图 / PCB / 嘉立创工艺 / 叠层）

本目录是 **嘉立创EDA 原理图与 PCB 设计规则的合并落点**：把「工作流自带规则」+「嘉立创官方扩展里的工艺规则」+「GitHub 上按嘉立创能力表整理的数值规则」合成一份，供人和 agent 直接读。

> 目录位置：`02-pcb-generator/references/design-rules/`
> 本目录是规则资料，不是运行状态。跑工程产生的收据在 `runtime/evidence/runs/<工程名>/`，报告在 `runtime/reports/`。

## 先看哪一份

| 想干什么 | 打开 |
|---|---|
| **原理图怎么分模块、怎么用网络标签** | `01-schematic-design-rules.md` B0（模块划分与摆放）+ B3.5（标签命名策略） |
| 写/改原理图，想知道哪些会被 DRC 拦 | `01-schematic-design-rules.md` |
| 画 PCB（线宽、间距、过孔、板边） | `02-pcb-design-rules.md` |
| **丝印怎么打（不压本体、不填中心、位号放旁边）** | `02-pcb-design-rules.md` **D 段** |
| **去耦电容/晶振等必须就近摆放的器件** | `02-pcb-design-rules.md` **E 段**（含晶振间距 1.7–2.7mm） |
| 确认设计能不能下单、会不会加价 | `03-jlc-manufacturing-rules.md` |
| 选层数 / 板厚 / 铜厚 / 阻抗叠层 | `04-stackup-rules.md` |
| 交付前逐项自检 | `05-rule-checklist.md` |
| 程序化取数值（工具/脚本用） | `06-machine-readable-rules.json` |
| 规则出自哪个仓库、哪次提交 | `SOURCES.md` |
| 逐来源原始取证（不改一字） | `raw\` |

## 路径约定（读文档前先看这里）

| 文档里写的 | 实际在哪 |
|---|---|
| `raw\easyeda__*`、`raw\jlc__*` | 本目录 `raw\`：上游文件的**原样拷贝**（可复核底稿） |
| 上游相对路径（如 `format/pcb/rule.md`、`capabilities/JLCPCB.toml`、`iframe/stackups.json`） | `E:\PCB-Harness\research\rule-sources\<仓库名>\` 下的原仓库文件（带 `.git`，可 pull） |
| `assets/runtime/design-rules-json/*.json` | **工作流实际加载**的规则文件（不是本目录的参考层） |
| `runtime/reports/<工程>/05-pcb.json`、`06-deliver.json` | 运行产出的阶段报告（证据） |
| `runtime/evidence/runs/<工程>/receipt.json` | 运行收据（**唯一结论来源**） |

## 一句话结论（四条最常踩的）

1. **线宽/间距跟着铜厚走**：1oz → 0.10/0.10mm（多层板 0.09/0.09）；2oz → 0.16/0.16mm（多层 0.15/0.15）；铜越厚线越粗。
2. **过孔别做太小**：孔 ≥0.3mm 且焊盘外径 ≥0.45mm 才不会加钱；孔的下限是 0.15mm，非金属化槽最小 1.0mm。
3. **丝印别压焊盘，也别压元件本体**：文字线宽 `0.10–0.15mm`、字高 ≥`0.8mm`、笔画 ≥`0.15mm`，丝印到焊盘净空 ≥`0.15mm`；**位号放元件本体之外**（贴片后还能看见），**不用丝印填充元件中心**。详见 `02` D 段。
4. **就近摆放是布线的输入**：去耦电容贴电源引脚且地脚靠地孔；晶振离芯片时钟脚 ≥`2.0mm`（按芯片 1.7–2.7mm）、包地、时钟线不打孔。详见 `02` E 段。

## 和生成工作流的关系

工作流的「原理图审查 / PCB 审查」读的是**真实运行证据**（原生 DRC + 逐引脚网表）。
本目录是它的**规则解释层**：原生 DRC 报出违例时，用这里的条目解释「为什么这条算违例、阈值是多少、是哪家工艺要求」。
两者不冲突：证据仍是唯一结论来源，本目录只提供规则含义与阈值。

## 维护

- 规则来源更新：`E:\PCB-Harness\research\rule-sources\` 下的仓库带 `.git`，可直接 `git -C <目录> pull`，再把新内容同步进 `raw\` 并更新 `SOURCES.md` 的提交号。
- 新增规则来源时：先放进 `research\rule-sources\`，再在 `SOURCES.md` 登记「仓库 / 提交 / 许可证 / 取了什么」，最后落到对应章节。