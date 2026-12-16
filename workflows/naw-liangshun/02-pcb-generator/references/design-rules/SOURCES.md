# 规则来源清单（可复核）

拉取时间：**2026-10-13**；拉取位置：`E:\PCB-Harness\research\rule-sources\`（保留 `.git`，可 `git pull` 更新）。
下面每条都写了「提交号 / 许可证 / 取了什么 / 落在哪」，便于复核。

## 一、嘉立创 / EasyEDA 官方

| 仓库 | 提交 | 许可证 | 取了什么 | 落到 |
|---|---|---|---|---|
| `easyeda/easyeda-api-skill` | `0bc8e2c2b43b6734c9586d4482e05e2d9943fe2b` | 见仓库 | 设计规则文件格式（`RULE_TEMPLATE`/`RULE`/`RULE_SELECTOR`）、`SCH_Drc` / `PCB_Drc` API、网络类/差分对/等长组/区域规则接口 | `raw\easyeda__*`；`01`、`02` |
| `easyeda/easyeda-pro-format-skill` | `9e42727cc4cf13a8e442140e8e7794ae94d5f41b` | 见仓库 | 规则文件写法样例（SCH/PCB 的 rule / rule-selector / rule-template / rule-wire） | `02-pcb-design-rules.md`、`01-schematic-design-rules.md` |
| `easyeda/eext-design-rule-generator` | `2cf9635b335bf8c15cd046a1c2cf08f8b9118f88` | 见仓库 | **嘉立创全部叠层模板库**（`iframe/stackups.json`，4864 条）+ 按电源/阻抗生成 PCB 设计规则的做法 | `raw\jlc__stackups.json`；`04-stackup-rules.md` |
| `easyeda/eext-jlc-order-dfm-checker` | `afd538786d510f537ad4fa47c6329e6a99dc7625` | 见仓库 | **嘉立创工艺标准表**（板材/层数/尺寸/铜厚/线宽间距/过孔/槽），官方参数页整理 | `raw\jlc__dfm-standards.ts`；`03-jlc-manufacturing-rules.md` |
| `easyeda/easyeda-eprj3-skill` | `40c94e129df18e94232f8c94260134bfcac6cabf` | MIT（见仓库） | 工程交付格式参考（`.eprj3`） | 备查 |
| `easyeda/easyeda-enhanced-schematic-skill` | `0c4b9a0ad94d532923dee5c828a6efa7444f4506` | 见仓库 | 原理图增强用法 | 备查 |
| `easyeda/extension-dev-skill` | `d9148cba524149d17afcbfd196fab3226a8df5da` | 见仓库 | 扩展开发（规则生成类扩展的落地方式） | 备查 |

## 二、按嘉立创能力表整理的数值规则（社区，权威性次于官方）

| 仓库 | 提交 | 许可证 | 取了什么 | 落到 |
|---|---|---|---|---|
| `kicad-druid`（Cimos） | `8af046d6a1839320a360a4b6790ac11eb27a78ae` | 见仓库 | **`capabilities/JLCPCB.toml`**：把 jlcpcb.com 能力表写成常量（孔径/环宽/槽/间距/丝印/板边），并按 2L/4L/6L × 1oz/2oz 分支 | `raw\jlc__capabilities-JLCPCB.toml`；`02`、`03` |
| `labtroll/KiCad-DesignRules` | `9203afefd301e531d37842ddc7ed9c03006c3ea9` | 见仓库 | JLCPCB / PCBWay 的 `.kicad_dru` 具体数值（外层 0.127mm 等） | `raw\jlc__kicad-rules-*.kicad_dru` |
| `ayberkozgur/jlcpcb-design-rules-stackups` | `668069d5d316068e86e8497e96425a15b59bb8cc` | 见仓库 | Altium 规则文件（2/4/6 层 × 1/2oz）+ **22 个叠层**（JLC2313/JLC7628，0.4–2.0mm） | `raw\jlc__altium-rules-*.RUL`、`raw\jlc__stackup-*` |

## 三、器件摆放 / 丝印 / 原理图模块化（2026-10-13 第二轮补充）

用户点名三条要求：**原理图分模块+网络标签**、**丝印不覆盖元件本体与中心**、**去耦电容/晶振必须放芯片旁**。原有规则只覆盖第 1 条的一半，第 2、3 条完全没有，故补拉以下来源：

| 仓库 | 提交 | 许可证 | 取了什么 | 落到 |
|---|---|---|---|---|
| `espressif/esp-hardware-design-guidelines` | 见 `.git/refs/heads/master` | 见仓库（Espressif 文档许可） | **中文版** PCB 布局设计（晶振间距 1.7–2.7mm、包地、不打孔、对地电容摆法）、电源布局（**所有去耦电容靠近对应电源管脚**、地脚靠地孔、10µF 入口、星形分支、射频 CLC、0201、≥9 地孔、ESD 管靠端口、线宽 20–35mil）、原理图检查清单（**按模块分章**） | `raw\espressif__*`；`01` B0、`02` E1/E2 |
| `KiCad/kicad-library-utils`（KLC） | 见 `.git/refs/heads/master` | GPL/见仓库 | **丝印权威检查器**：F5_1 丝印层要求（位号必须在丝印层且不隐藏；**丝印线不得与焊盘相交 = error**）、F5_4（图形元素不得互相重叠）、klc_constants（丝印线宽 0.10/0.12/0.15mm、字高 1.0mm、笔画 0.15mm） | `raw\kicad-klc__*`；`02` D1 |
| `Huaqiu-Electronics/NextPCB-Manufacturing-Rules` | 见 `.git/refs/heads/master` | 见仓库 | 另一家 fab 的 DRC 模板（交叉参考，本轮未提取数值） | `raw\nextpcb__*`；备查 |

**丝印 S8–S13（位号放本体外、不填充元件中心、极性标记外移）** 属**装配可读性工程实践**：
标准原文在付费标准 **IPC-7351（land pattern）/ IPC-A-610（可接受性）** 的 Legend/Marking 章节，
**本机没有这两份标准**，所以这几条**不标注为"标准原文"**，只作为工程实践要求执行。

## 四、明确没做的事（保持诚实）

- **没有**把任何数值当作「已验证通过」：这些都是**规则资料**，不是本机跑出来的结论。真实结论仍以 `evidence\runs\<工程>\receipt.json` 与原生 DRC 为准。
- **没有**改工作流原有的三份规则 JSON（`assets\runtime\design-rules-json\*.json`）—— 它们仍是工作流实际加载的规则；本目录是并列的参考层。
- **没有**把 KiCad/Altium 的规则文件转换成嘉立创格式：它们是**数值来源**，转换需要按嘉立创设计规则管理器逐条落，本轮不做（避免编造未经 EDA 验证的映射）。
- **没有**为摆放规则（去耦/晶振距离）写自动检查器：工作流 `assets/runtime/scripts/` 里只有布线/铜箔类检查，没有距离类摆放检查。所以 **C1–C9 / X1–X8 只能人工评审，一律不标"已自动验收"**。
- **没有**声称丝印"位号外移/不填充中心"有标准编号：见上（IPC 标准付费、本机未包含）。
- 官方仓库多数未在根目录放 `LICENSE` 文件，许可证以仓库页面为准；若要把内容再分发，先复核各仓库的许可证。

---

## 2026-10-14 · 工程师实践基准板（G/EP-SCH 段来源）

- **立创·地阔星 STM32F103C8T6 开发板**（样本工程，随工作流产出包分发）：2 层 / 35 器件 / 52 网真人设计。
  逐文档实测（去耦距离 0.97~3.36mm、晶振间距 7.8~9.3mm、丝印 96 条、线宽 8 档、缝合 4.3 孔/cm²、泪滴 100% 覆盖）
  → `02-pcb-design-rules.md` G 段、`01-schematic-design-rules.md` D 段、`06-machine-readable-rules.json` engineerPractice。
  **来源类型 = 工程实践（实测板反推）**，非标准原文；阈值取单板包络，与制造规则冲突时以后者为准。
