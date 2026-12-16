# 02 · PCB 设计规则

四部分：**A 嘉立创原生规则系统**、**B 本工作流自带的两份规则文件**、**C 外部数值规则（按嘉立创能力表）**、**D 三者怎么配合**。

---

## A. 嘉立创原生规则系统

### A1 规则文件格式（导出/写入用）

规则以三种条目描述（来自 EasyEDA 官方 api-skill `format/pcb/rule.md`）：

| 条目 | 作用 | 关键字段 |
|---|---|---|
| `RULE_TEMPLATE` | 规则模板（标明这套规则出自哪个模板） | `name`（模板名，如 `JLCPCB Capability(High Frequency Board)`） |
| `RULE` | 单条规则 | `ruleType`（EDA 定义，如 `Safe Clearance`）、`ruleName`、`ruleState`（0 普通 / 1 默认 / 2 禁用）、`ruleContext` |
| `RULE_SELECTOR` | 规则的**作用对象** | `ruleSelect`、`ruleOrder`、`ruleKeyValue` |

`ruleSelect` 支持：网络类 `["NET_CLASS", …]`、网络 `["NET", "GND"]`、层 `["LAYER", 5]`、区域 `["REGION", …]`、封装 `["FOOTPRINT", "0805"]`、元件 `["COMPONENT", …]`、铺铜 `["POUR", …]`、差分对 `["DIFF_PAIR", …]`、等长组 `["EQ_LEN_GRP", …]`。

`ruleOrder` 越小优先级越高，官方推荐：`0` 元件 → `1` 封装 → `2` 区域 → `3` 网络对网络 → `4` 网络 → `5` 层。

> 同 `ruleType` 的多条规则，顺序必须与「规则管理器」左侧树的顺序一致。

### A2 原生 DRC 与规则管理 API（`eda.pcb_Drc`）

| 能力 | 接口 |
|---|---|
| 跑 DRC | `check(strict, userInterface, includeVerboseError)` |
| 实时 DRC | `startRealTimeDrc()` / `stopRealTimeDrc()` / `getRealTimeDrcStatus()` |
| 网络类 | `createNetClass` / `addNetToNetClass` / `removeNetFromNetClass` / `modifyNetClassName` / `deleteNetClass` / `getAllNetClasses` |
| 差分对 | `createDifferentialPair` / `modifyDifferentialPairPositiveNet` / `modifyDifferentialPairNegativeNet` / `deleteDifferentialPair` / `getAllDifferentialPairs` |
| 等长组 | `createEqualLengthNetGroup` / `addNetToEqualLengthNetGroup` / `removeNetFromEqualLengthNetGroup` / `deleteEqualLengthNetGroup` / `getAllEqualLengthNetGroups` |
| 焊盘对组 | `createPadPairGroup` / `addPadPairToPadPairGroup` / `getPadPairGroupMinWireLength` / `getAllPadPairGroups` |
| 区域规则 | `getRegionRules` / `overwriteRegionRules` |
| 规则配置 | `getAllRuleConfigurations` / `getRuleConfiguration` / `saveRuleConfiguration` / `setAsDefaultRuleConfiguration` / `renameRuleConfiguration` / `deleteRuleConfiguration` / `overwriteCurrentRuleConfiguration` / `getCurrentRuleConfigurationName` |

完整签名与示例见 `raw\easyeda__api-PCB_Drc.md`（63 KB）。

## B. 本工作流自带的两份规则文件

位置：`assets\runtime\design-rules-json\`

### B1 `clearance-rules.json`（PCB 规则的实际加载源）

这是**嘉立创 PCB 设计规则对话框的导出格式**，四组：

| 组 | 子项 | 本包里的实测值（节选） |
|---|---|---|
| `Spacing` | Safe Spacing（按 1oz / 2oz 两张间距矩阵）、Other Spacing | `hole2Hole = 0.3mm`（焊盘中心间距相关）；`device2device`/`thru2Smd` 为 0 |
| `Physics` | Track、Net Length Range、Net Length Tolerance、Differential Pair、Blind/Buried Via、Via Size、Height | 等长容差 `netLengthTolerance = 25.4mm`；差分对内长度容差 `0.254mm`；过孔外径 `0.4064–10mm`（默认 `0.61000132`）、内径 `0.2999994–6.29999756mm`（默认 `0.30499812`） |
| `Plane` | Plane Zone、Copper Zone | 内层平面 / 铺铜配置 |
| `Expansion` | Paste Mask Expansion、Solder Mask Expansion | 阻焊开窗 `0.0508mm`（=2mil） |

> ⚠️ **这份 JSON 的数值是本工作流自己的配置，不代表嘉立创工艺下限。** 判断「能不能下单」要用第 C 节与 `03`。

### B2 `pcb-routing-quality-rules.json`（工作流自定的 11 条，带验收命令）

| 编号 | 级别 | 规则 |
|---|---|---|
| R1 | high | 差分对走线角度（仅输入提供 `differentialNets` 时启用） |
| R2 | medium | 全板拐角风格：45° 优先，允许必要 90°，禁锐角 |
| R3 | high | 电源网络线宽分级（按载流加粗） |
| R4 | high | 焊盘中心端点硬门禁（含拐点出盘、端点不出盘） |
| R5 | low | 原生泪滴：线-孔/线-盘交界全覆盖 |
| R6 | **blocker** | 四层 GND 实际填充、连接与隔离域硬门禁 |
| R7 | medium | 等长组长度差容差（仅输入提供 `equalLengthGroups` 时启用） |
| R8 | low | 铜箔数据卫生：零悬空、零重复、零空记录 |
| R9 | high | 差分主通道同宽、等距、成对拐弯及换层 |
| R10 | medium | 禁止无用途绕行、折返和短桩 |
| R11 | medium | 差分及输入声明的有序平行通道组 |

这份文件的 `verification` 写明：验收要跑 `pcb-quality-verify.mjs`、`pcb-path-length.mjs`、`pcb-audit.mjs` 等脚本（在 `assets\runtime\scripts\`），并要求**未实现的检查标 NOT_VERIFIED**。

## C. 外部数值规则（按嘉立创能力表整理的硬限制）

来源：`kicad-druid/capabilities/JLCPCB.toml`（把 jlcpcb.com 能力表写成常量）+ `labtroll/KiCad-DesignRules` 的 `.kicad_dru`。原始文件在 `raw\`。

### C1 通用常量

| 项 | 值 |
|---|---|
| 钻孔 | 最小 `0.15mm`，最大 `6.3mm` |
| 过孔孔 | `0.15mm`，环宽 ≥ `0.05mm` |
| 小孔加价线 | 孔 < `0.3mm` 时，过孔直径需 ≥ `0.45mm`，否则加价 |
| 非金属化孔（NPTH） | 最小 `0.5mm`，环宽 ≥ `0.45mm` |
| 金属化孔环宽 | ≥ `0.15mm`（2 层板 `0.18mm`） |
| 无铜槽 | 最小 `1.0mm`；有铜槽（2 层）`0.5mm` 起 |
| 半孔（castellated） | 最小 `0.5mm` |
| 过孔到走线 | ≥ `0.2mm` |
| 金属化孔到走线 | ≥ `0.28mm`（内层 `0.3mm`） |
| 非金属化孔到走线/铜 | ≥ `0.2mm` |
| 焊盘到走线 | ≥ `0.2mm` |
| SMD 焊盘最小 | `0.125mm`（官方**推荐** 0.25×0.25mm） |
| BGA 焊盘到走线 | ≥ `0.1mm` |
| 丝印文字 | 线宽 ≥ `0.15mm`，字高 ≥ `1mm` |
| 丝印到焊盘净空 | ≥ `0.15mm` |
| 板边（铣边）到铜 | ≥ `0.2mm` |
| 盲埋孔 | **标准工艺不支持**（只有通孔） |

### C2 按层数分支

| 变体 | 差异 |
|---|---|
| 2 层 / 1oz | 走线宽 `0.1mm`、间距 `0.1mm`；有铜槽 ≥`0.5mm`；孔环宽 `0.18mm` |
| 4 层 / 1oz（默认） | 见 C1 通用常量 |
| 6 层 / 1oz | 见 C1 通用常量 |

### C3 KiCad 版数值（可与 C1 交叉验证）

`JLCPCB.kicad_dru`：外层走线宽 ≥ `0.127mm`、外层间距 ≥ `0.127mm`；内层走线宽 ≥ `0.09mm`、内层间距 ≥ `0.09mm`；板边到走线 ≥ `0.3mm`；孔 `0.2–6.3mm`；NPTH 孔 ≥ `0.5mm`。

> 两者差异属正常：`0.1mm` 是能力表下限，`0.127mm`（5mil）是更保守的常用值。**按哪个画都行，但不要低于能力表下限。**

## D. 丝印规范（**不得覆盖元器件本体与中心**）

> 这条是用户明确要求补的：**丝印不要压在元件本体上、不要填充元件中心**，位号要放在元件旁边。

### D1 硬规则（有权威出处）

| # | 规则 | 出处 |
|---|---|---|
| S1 | **丝印线不得与焊盘相交**（intersection = error） | KiCad KLC `F5_1` 检查项「Some Silkscreen lines intersects with pads」→ error |
| S2 | 丝印与焊盘净空 ≥ `0.15mm` | 嘉立创能力表（`raw\jlc__capabilities-JLCPCB.toml`） |
| S3 | **丝印图形元素之间不得互相重叠** | KiCad KLC `F5_4`「Elements on the graphic layer should not overlap」 |
| S4 | 位号（Designator）**必须存在于丝印层且不得隐藏** | KiCad KLC `F5_1` `checkReference()` |
| S5 | 丝印线宽：标称 `0.12mm`，允许 `0.10 / 0.12 / 0.15mm` | KiCad KLC 常量 `KLC_SILK_WIDTH` |
| S6 | 丝印字高 ≥ `0.8mm`（嘉立创工艺下限）；标称 `1.0mm`（KLC `KLC_TEXT_SIZE`） | 嘉立创 DFM 第 18 项 + KLC 常量 |
| S7 | 丝印笔画 ≥ `0.15mm` | 嘉立创 DFM 第 18 项 + KLC `KLC_TEXT_THICKNESS` |

### D2 「不压本体 / 不填充中心 / 位号放旁边」（用户要求，装配可读性）

| # | 规则 | 为什么 |
|---|---|---|
| S8 | **位号（R1/U1/C12…）放在元件本体轮廓之外**（旁边/上方/下方），**不要放在本体中心或正下方** | 元件贴片后会把本体内的丝印完全遮住；位号偏移不出来就等于**板上没有位号**，返修与首件确认都无法定位 |
| S9 | **不要用丝印填充元件中心**：不画实心块、网格、大面积填充；只画**轮廓线** + 必要的 1 脚/极性标记 | 大面积丝印会压焊盘、影响阻焊识别，且装配后被遮挡纯属浪费 |
| S10 | 极性/1 脚标记放在**本体外侧、靠近 1 脚**；不要塞进本体中心 | 装配时靠它定方向，必须在未遮挡区域 |
| S11 | 元件密度高、位号实在放不下时：位号外移到板边**图例区**，或用引线编号——**不要**压在本体上 | 宁可外移，不可遮挡 |
| S12 | 丝印**不覆盖过孔/测试点/金手指/裸露铜** | 与 S1/S2 同类；测试点被盖住会导致探针接触不良 |
| S13 | 丝印文字方向尽量统一（0° 或 90°），便于读图 | 可读性 |

> **来源类型如实标注**：S1–S7 有权威出处（KiCad KLC 库规范 + 嘉立创工艺能力）；
> S8–S13 属**装配可读性工程实践**（业界通用做法），其标准原文在**付费标准**里
> —— IPC-7351（land pattern）/ IPC-A-610（可接受性）§「Legend/Marking」。
> 本机**没有**这两份标准，所以这几条**不标注为"标准原文"**，只作为工程实践要求执行。

### D3 一句话

**丝印只干两件事：画轮廓、标位号（+1 脚/极性）。** 轮廓画在焊盘外、位号放在本体旁，其余一律不加。

## E. 器件摆放规则（就近原则 —— 去耦电容、晶振等）

> 用户要求补的第二条：**有些模块必须放在芯片旁边**。这类规则来自**芯片厂商的布局指南**，最权威的是 Espressif 官方硬件设计指南（中文版已随本目录取证：`raw\espressif__zh-pcb-layout-design.rst`、`raw\espressif__pcb-power-layout-four-layer.inc`）。

### E1 去耦电容（Espressif 官方原文要点）

| # | 规则 |
|---|---|
| C1 | **所有的去耦电容请靠近对应电源管脚放置**（原文） |
| C2 | **去耦电容的接地管脚请靠近打地孔**，保证较短的返回路径（原文） |
| C3 | 电源走线**进入芯片前**需加一个 `10µF` 电容，可与 `0.1/1µF` 搭配 |
| C4 | 入口之后**星形分支**（star），减少不同电源管脚之间的耦合 |
| C5 | 射频相关电源管脚上单独加 `10µF`，并**靠近管脚**加 CLC / LC 滤波 |
| C6 | 除 `10µF` 外的滤波器件**推荐 0201 封装**，以便放得更靠近管脚 |
| C7 | 芯片下方地焊盘**至少打 9 个地孔**接到地平面 |
| C8 | ESD 保护管**靠近电源端口**放置 |
| C9 | 电源主干线宽 ≥ `25mil`（按芯片 20–35mil）、模拟电源 ≥ `20mil`、其他分支 `10mil` |

### E2 晶振（Espressif 官方原文要点，含具体间距）

| # | 规则 | 数值 |
|---|---|---|
| X1 | 晶振需离芯片时钟管脚**稍远一些**放置（防止晶振干扰芯片） | **≥ 2.0mm**（ESP32-S3/C3/C2）；ESP32 **2.7**；ESP32-C6/C61 **2.4**；H2 **1.8**；S31 **1.7** |
| X2 | 晶振走线须**用地包起来**，周围用**密集地孔**屏蔽隔离 | — |
| X3 | 晶振的**时钟走线不可打孔**换层 | — |
| X4 | 晶振上的**串联元器件靠近芯片**放置 | — |
| X5 | 外接**对地调节电容靠近晶振左右两侧**摆放；**不可直接连接在串联元器件上**；电容的地焊盘**靠近晶振的地焊盘** | — |
| X6 | 晶振**下方不走高频数字信号**，最好不走任何信号线 | — |
| X7 | 晶振周围**不能放磁感应器件**（如大电感），保证周围有干净的大面积地平面 | — |
| X8 | 时钟走线两侧电源线上的过孔**尽量远离时钟走线**，两边尽可能包地 | — |

### E3 一般摆放原则（配合 A/B 段）

| # | 规则 |
|---|---|
| P1 | **先摆放，后布线**：去耦/晶振/滤波这类"必须就近"的器件先固定，再布信号 |
| P2 | 保证芯片、晶振、射频下方有**完整地平面**（四层板建议第 2 层整层地） |
| P3 | 按模块就近：连接器靠板边、接口保护器件靠接口、大功率器件分散散热 |
| P4 | 模拟与数字分区；敏感模拟远离开关电源与高速时钟 |
| P5 | 摆放后再跑 `pcb_Drc.check()` 与 `pcb-quality-verify.mjs`，不要指望布线阶段补救摆放问题 |

> ⚠️ **PROBE 未验证**：C1–C9 / X1–X8 是**厂商指南要求**，本工作流**目前没有**"去耦电容离引脚距离""晶振间距"这类自动检查器
> （`assets/runtime/scripts/` 里只有布线/铜箔类检查）。所以这些规则**只能人工评审**，本目录不声称它们被自动验收。

## F. 三者怎么配合

```
嘉立创能力表（C）        → 决定「能不能做、会不会加价」的硬下限
   ↓
本工作流规则 JSON（B1）  → EDA 实际加载的规则（可导出/导入，能被原生 DRC 执行）
   ↓
原生 DRC（A2）          → 唯一结论来源：跑 check() 拿违例
   ↓
质量规则（B2）          → 工作流自加的 11 条质量门禁（脚本验收，未实现项标 NOT_VERIFIED）
```

**不要**把 C 直接当成「已通过」：C 是资料，只有 A2 的 DRC 结果是证据。

## PCB 自检清单（含丝印与摆放）

1. 板宽/层数/铜厚先在 `03` 里对照工艺能力，确认可做（否则后面白画）。
2. 线宽/间距 ≥ 本铜厚档的下限（1oz：`0.1/0.1mm`；2oz：`0.16/0.16mm`）。
3. 过孔：孔 ≥ `0.3mm` 且盘外径 ≥ `0.45mm`（避加价）；环宽 ≥ `0.15mm`。
4. 丝印不压焊盘（净空 ≥ `0.15mm`），字高 ≥ `1mm`、线宽 ≥ `0.15mm`。
5. 铜到板边 ≥ `0.2mm`（保守 `0.3mm`）。
6. 差分对/等长组：在 EDA 里建 `NET_CLASS` / `DIFF_PAIR` / `EQ_LEN_GRP`，规则用 `RULE_SELECTOR` 绑到它们上。
7. 收尾跑原生 `pcb_Drc.check(true, false, true)`，`error` 必须 0。
8. 交付前跑 `pcb-quality-verify.mjs` 等脚本过 B2 的 11 条；跑不了的标 `NOT_VERIFIED`。
9. **丝印**：不压焊盘（S1/S2）、元素不重叠（S3）、**位号在本体之外**（S8）、**不填充元件中心**（S9）、1 脚/极性标记在外侧（S10）。
10. **摆放**：去耦电容紧邻电源引脚且地脚靠地孔（C1/C2）；晶振离时钟脚 ≥2.0mm、包地、时钟线不打孔（X1–X3）；对地电容贴晶振两侧（X5）。
11. **摆放是布线的输入**：先定就近器件，再走线（P1）；摆放问题不要指望布线补救（P5）。

---

## G. 工程师实践基准（EP —— 地阔星 STM32F103C8T6 实测板反推，2026-10-14）

> 来源类型：**工程实践**（一位资深工程师的可复现习惯，非 IPC/标准原文）；阈值为单板实测包络，
> 与 IPC/嘉立创制造规则冲突时**以后者为准**。完整依据、样本量与统计口径见工作流产出包
> `02-工程师规则-地阔星STM32F103C8T6.md`；机读版在 06 表 `pcb.engineerPractice`；
> 自动检查器 = `assets/runtime/scripts/pcb-engineer-quality.mjs`（19 项/百分制）。

### G1 布线形态（检查器已实现）

| 编号 | 规则 | 阈值 | 工程师板实测 |
|---|---|---|---|
| EP-R1 | 微段占比（<0.1mm 段） | <10% | 5.6% |
| EP-R2 | 超微段占比（<0.02mm 步进抖动） | <1% | 0 |
| EP-R3 | 45° 拐角占比 | ≥80% | 87% |
| EP-R4 | 135° 锐锯齿 | <1% | 2 个 |
| EP-R5 | 信号线宽（主导） | ≥8mil，禁取规则下限 | 全信号网 10mil |
| EP-R6 | 电源主干线宽 | ≥20mil，按域分档 | GND 20 / +5V 23 / 3V3 30 |
| EP-R7 | 过孔规格全板 | ≤2 种 | 1 种（0.508/0.305mm） |
| EP-R8 | GND 缝合 | ≥3 孔/cm² 且最近邻 ≤2.0mm 成阵 | 4.3 / 1.78mm |
| EP-R9 | 泪滴覆盖（焊盘+过孔出线） | ≥95% | 100% |
| EP-R10 | 走线-板边净距 | ≥1.0mm | 1.14mm |
| EP-R11 | 布线区 = 板框内缩 ≤1mm，禁大片死区 | — | 走线紧贴布局 |
| EP-R12 | 差分对同宽/同过孔数/skew ≤0.2mm；宽度取 def 非 min | — | USB 9mil、skew 0.20mm |
| EP-R13 | 等长组有真值+蛇形，否则删组（禁 0 占位） | — | 无空组 |

### G2 铺铜与 GND 系统

- **EP-C1** GND 顶+底双面 SOLID 铺铜，外框外扩 ~1mm 保边缘接地
- **EP-C2** 铺铜连接：GND/电源 DIRECT 实心（信号焊盘可短辐条）
- **EP-C3** 每网络挂命名铺铜/内层规则（RULE_SELECTOR 真绑定），**空 selector 数 = 0**

### G3 丝印与摆放（关键量化项）

- **EP-S1** 位号字号/笔画全板统一：1.14mm / 0.152mm
- **EP-S4** 位号-焊盘净距 ≥0.3mm；**大本体器件（≥5mm）位号可进体不压盘**（对 D2"一律体外"的放宽）
- **EP-S7** 丝印必备：电源名 / 接口名 / 板名+版本（字高分级 40/45/60/80mil）
- **EP-P1~P3** 去耦电容放 IC 背面、pad-VDD ≤3.5mm、电容 GND 盘→过孔 ≤3.5mm
- **EP-P4/P5** 电源链一线式（输入左/输出右，1.5~3.6mm）；每电源域背面局部 SOLID 铺铜
- **EP-P6~P8** 晶振距时钟脚 [2,10]mm、负载电容 ≤3.6mm、主时钟 0 过孔
- **EP-P10/P11** 连接器贴边 2.2~5.5mm；操作/指示件 ≥7mm

---

## H. 铺铜与平面体系（2026-10-15 新增）

> 触发来源：ma04 审计 —— GND 靠 79 段实体走线连接、**POUR 0 / POURED 0**，走线堵塞布线通道，
> 主信号无法连通。对照地阔星：POUR 4 / POURED 4 / 缝合孔 4.3 孔/cm²。

| 编号 | 规则 | 阈值 | 工程师板实测 |
|---|---|---|---|
| **P-C1** | 每层 PCB 都要铺铜 | 双层顶+底；四层全铺 | 4 块 POUR |
| **P-C2** | **GND 一律用铺铜连通，不靠走线** | GND 走线仅用于必要局部 | 主体靠铺铜 |
| **P-C3** | 内层平面分配（四层） | L2 整层 GND；L3 按电压域分块 | — |
| **P-C4** | 连接方式 | GND/电源 **DIRECT**；信号盘短辐条 | DIRECT |
| **P-C5** | 铺铜类型 | **SOLID** | SOLID |
| **P-C6** | 孤岛处理 | `preserveSilos=false`，孤岛数 = 0 | 0 |
| **P-C7** | 缝合孔阵列 | **≥3 孔/cm²**，最近邻中位 ≤2.0mm | 4.3 / 1.78mm |
| **P-C8** | 铺铜覆盖率 | **≥60%** 板面积 | — |
| **P-C9** | 空 selector 数 | **= 0**（逐网络真绑定） | 53 条真绑定 |
| **P-C10** | **时序：铺铜必须在布线之后** | 先建 POUR 会把 autoRouting 堵到 9/12 布通率 | — |

### H1 API 事实（已核实，勿再猜）

- **没有"一键铺铜"公开 API**。`api-types.d.ts` 全库无 `pourAll` / `autoPour` / `rebuildAllPour`。
- 创建：`pcb_PrimitivePour.create(net, layer, complexPolygon, pourFillMethod?, preserveSilos?, pourName?, pourPriority?, lineWidth?, primitiveLock?)`
  - `pourFillMethod` 取 `'solid'` / `'90grid'` / `'45grid'`（`api-types.d.ts:15590-15593`）
  - **net 不能传空串**，必须传已有网络名（`api-types.d.ts:23886-23887`）
  - **多边形必须自己传**，没有"按板框自动生成"的接口
- 填充：`pour.rebuildCopperRegion()` 是**单对象方法**，返回单个 `IPCB_PrimitivePoured`；
  官方示例自带 try/catch（该接口可能报内部错误）。
- 填充对象**不能创建**：`PCB_PrimitivePoured.create/modify` 是 `@internal`，调用无效果。
- 校验：`getState_PourFills().length > 0` 才算真有填充；**静态 POUR 边框 ≠ 已填充**。

### H2 正确调用序列

逐个铜层循环：取板框多边形 → `pcb_PrimitivePour.create('GND', layer, polygon, 'solid', false, name, 1, 0.2, false)`
→ `rebuildCopperRegion()` → 断言 `getState_PourFills().length > 0`。
**没有全板接口，必须自己循环；没有自动取板框的接口，必须自己生成多边形。**

---

## I. 反模式（真实犯过的错，2026-10-15 审计固化）

> 来源：`wei-pcb-ai-20261014-ma04` 实测审计；机读版在 `06-machine-readable-rules.json` 的 `pcb.antiPatterns`。

| 编号 | 反模式 | 实测证据 | 门禁 |
|---|---|---|---|
| **AP2** | **GND 用实体走线代替铺铜** | ma04：GND 79 段、POUR 0；地阔星 POUR 4 | 每层 POUR 填充非空 |
| **AP3** | **电源线未加粗** | ma04：GND/3V3/P5V 全部 **9.78mil**，与信号同宽；地阔星电源 20~30mil | 电源主干 ≥20mil |
| **AP4** | **无泪滴** | ma04：TEARDROP **0**；地阔星 **161** | 覆盖率 ≥95% |
| **AP5** | **超微段堆积** | ma04：<0.02mm 微段 **14.9%**（阈值 <1%，工程师板 0） | <1% |
| **AP6** | **无丝印文字** | ma04：STRING **0 条**；地阔星 **96 条** | ≥20 条 |
| **AP7** | **规则选择器全空绑定** | ma04：RULE_SELECTOR **108 条全空**；地阔星 53 条真绑定 | 空绑定 = 0 |
| **AP8** | **空网络焊盘** | ma04：**33 个**；地阔星 3 个 | ≤5 |
| **AP9** | **走线贴板边** | ma04：**0.32mm**（下限 0.3mm，只差 0.02mm）；地阔星 0.98mm | ≥0.5mm |
| **AP10** | **GND 缝合孔缺失** | ma04：**0 孔/cm²**；地阔星 4.3 孔/cm² | ≥3 孔/cm² |

### I1 根因：规则没有执行者

**规则早就写了，但没人执行。**

| 反模式 | 规则里原本有没有 | 为什么还是犯了 |
|---|---|---|
| AP2 GND 走线 | ✅ P02 | 无执行者；铺铜脚本从未跑到 |
| AP3 电源线宽 | ✅ R01 | 布线器 `TRK_W=5` 恒定，**没读规则表** |
| AP4 泪滴 | ✅ R07 | 无执行者 |
| AP5 超微段 | ✅ R04 | 无执行者 |
| AP6 丝印 | ✅ K04 | 无执行者 |
| AP7 空绑定 | ✅ `emptySelectorCountMax` | 无执行者 |
| AP9 板边 | ✅ R11 | 无执行者 |

**所以：改 `.md` 不算改规则。** 必须 `06-machine-readable-rules.json` → `rules.generated.mjs` → `gate()` 三处同时落，才拦得住。

### H3 GND 一律走铺铜，不走走线（2026-10-19 用户实测补充）

> 触发来源：用户真跑 STM32 板后反馈 —— **很多信号线连不上，是被 GND 走线堵住了**。
> 实测该板 GND 走线 70 段，是全部网络里最多的；POUR = 0（完全没有铺铜）。

| 编号 | 规则 | 阈值 |
|---|---|---|
| **P-C11** | **GND 焊盘先空着，不先布线** | GND 焊盘在信号布线阶段一律不连 |
| **P-C12** | **GND 由整板铺铜连通** | 每铜层一块 GND SOLID 铺铜 |
| **P-C13** | GND 走线占比上限 | ≤10%（仅散热/铺不到的死角允许局部短线） |
| **P-C14** | 顺序：先信号 → 再铺铜 → 最后 rebuild | 信号布线时 GND 不占道 |
| **P-C15** | 铺铜后必须复核 GND 连通性 | 每个 GND 焊盘都要落在铺铜上或经缝合孔接地 |

**为什么**：GND 是连接引脚最多的网络，走线布线会横穿整板、抢占信号通道。
正确做法是把它交给铺铜（整层铜皮天然连通），信号线才有干净的走线空间。

**与 P-C2 / P-C10 的关系**：P-C2 说"GND 靠铺铜不靠走线"，P-C10 说"铺铜必须在布线之后"。
本节把这两条落成**可执行顺序**：① 布信号（跳过 GND）② 建 GND 铺铜 ③ rebuild ④ 复核。
