---
name: pcb-workflow
description: 使用本工作区的嘉立创 EDA Pro CLI 工作流生成、续做和复核 PCB，含器件横平竖直、对齐对称、等距成排和功能分组；也用于受控原生试布或用户明确要求的布局布线维护。
---

# PCB 工作流

## 自动布线优化 API

当任务明确要求使用嘉立创原生自动布线、自动布线优化、`ULTRA_FAST` 或 `engineConfig` 时，先读
[references/auto-routing-optimization.md](references/auto-routing-optimization.md)，并遵守
`D:\Naw-PCB-work\AutoRoutingOptimization-API\AGENTS.md`。不得把该 API 当成内部算法源码。

统一通过受控入口调用，不直接执行 Electron 或裸 `invoke`：

```powershell
node D:\Naw-PCB-work\Naw-Codex-Code\02-pcb-generator\scripts\auto-routing-optimization.mjs --check
```

先生成 `lceda-auto-routing-optimization-request/v1` 请求并运行 `--dry-run`。实际写入只开放绑定当前纯布局审阅和任务预算的常规 `keep` 隔离试布，细节见上述参考。`ULTRA_FAST` 和 `remove` 仅作参数预检。

该入口在独立副本中运行并冷开复核结果，不回写工作板。试布授权不能用于正式布线或 PCB 验收。


已批准布线冷开遗漏极短线时，先按根目录交互指南的
`rework-adopted --reopen-loaded-source` 绑定最后提交物理板、保存检查点全部
文件及完整只读差异。不得保存不完整内存板覆盖现场；关闭并独立归档后才
进入受控 loaded-source 返工。旧批准失效、预算不变，最终仍须严格冷开审阅。

局部子集信号返工的采用新铜须完整重放来源，再核对当前源码/API；
原 adoption 与无编辑证明合并铜不接管。采用替换须同时核对区间重数。

附着返工保存的保护长线拆段，须按完整区间重数、全部属性与源码/API证明；
保留实际 ID 清单，原有归属才能传递。极短线丢失继续受控恢复，不能豁免。

带铜移动的最终 LINE 必须逐区间核对重数；完整或部分重复铜均拒绝。
创建清单绑定原生保存回执、当前对象和请求几何，合法拆段需完整区间证明。
旧回执仅在返回 ID 与绑定计划逐请求顺序一一对应、完整区间和保护证明
通过时重证拆段；缺项或数量不符保持恢复要求，不修改旧证据。

原生完成回执保留创建/恢复清单。旧对账回执缺清单时，仅凭同任务、请求、
dispatch 和完成文件绑定的原失败执行证据重证，不改旧回执；实际拆段区间、
保护对象和原创建祖先继续完整核对，缺任何证明即拒绝。

受控带铜移动可显式选择接触焊盘的独立过孔，按原有最多4孔完整归属、
未锁定、全层附着线和最终双面接入证明重建；未选接触孔及封装孔仍阻断。
单次最多16条准确导线，原区域、32条新增段和全部保护证明不变。

并联孔连通须计入真实线宽与孔盘半径；中心偏离不等于悬空，仍需独立
净空、孔距与冷开 DRC。

局部替换和补偿须同时核对区间重数与创建 ID；完整或部分重复铜不能
凭相同覆盖通过。原生拆段须解释全部区间，对账沿用相同检查。

相互占道的已连信号可按交互指南执行精确有界联合替换，不能先任意拆铜。
联合授权绑定全组几何和预算，每网在其余最终铜下复核，完整归属、未锁定、
保护对象和补偿证明继续执行，不接管地铜或合并对象。

归属重放的证据/事务缓存仅限一次同步调用；当前对象逐个核对，后续调用
重新读取，不用跨调用缓存掩盖历史或原生漂移。
替换沿已删除前身递归重证。原生合并铜仅可用于严格审阅的完整增量证明，
不授予编辑或删除权限，仍需绑定提交物理哈希的写后整板。

局部替换归属沿完整已提交计划和创建/删除证明追溯，不按网名接管，也不
丢弃有完整来源的替换铜；当前原生漂移仍阻断，见交互指南。

原位返工先验证等价角度与坐标，再删除铜；不改写原始姿态。恢复历史逐项
绑定所属任务和完整执行身份，返回对象不能覆盖绑定字段，细节见交互指南。

仅需移孔/重建附着铜时，支持严格相同 pose 的受控原位返工，保留完整
器件/焊盘和保护铜证明，不调用 setDocumentSource；新增铜和孔仍严格准入。

loaded-source 保存残留恢复沿用交互指南，每种策略只派发一次，全部完成
收据进入历史重验。contained reactivation 只在唯一同属性宿主铜内重载
原 ID 后精确删除；最终必须完整普通源码/API及保护文件通过，不能用投影验收。

冷开加载遗漏已保存极短线时，不接受不完整板。按根目录指南使用
`rework-adopted --repair-loaded-source` 的完整差异与精确选中子集返工。
投影仅为写前证据，保存后必须完整源码/API和保护对象证明。

布线中布局审阅被旧铜缺陷阻断时，使用 `rework-adopted --reopen-routing`
绑定当前版本和委托，保存、确认关闭后返工。保留旧预算，严格冷开/新网表
审阅通过再批准；重开不代表批准，不能修改旧收据或跳过缺陷。

带铜源码移动若遗漏保护短线，不按线短或连通不变接受。仅已完成事务通过
`reconcile --resolve --restore-protected-lines` 精确合并同属性共线相接长线恢复
原铜形；先完整验证、单次派发并读回。未知结果不带恢复标志对账，禁止重派。

已保存并有效批准的 ROUTING 可沿用有界 `rework-attached-placement` 移动
同面 SMD 及重建全部附着铜。保持原局部范围、归属、源码和拓扑保护；
普通新建铜需重证完整事务和当前原生记录，不能接管合并或漂移对象。
移动后先 `save --routing-placement-review` 再批准当前审阅，不提供预算。
历史 adoption 过渡仅供首次严格审阅之前的事务重验，最终审阅不豁免。

多层有限搜索的过孔与最终准入使用同一保守焊盘多边形净空；圆形焊盘角区
也不能放孔。搜索通过仍须检查完整候选、原生孔距与实际写后读回。

正常 `ROUTING` 阶段需要补齐源引脚绑定的电气声明时，沿用
`revise-adopted-input --request` 的信号/电气 schema。入口保存并确认关闭、
严格检查当前铜箔后生成新的待批准审阅，旧批准失效；重新批准不得提供预算。
原额度和截止时间保留，最终冷开及 DRC 仍待验。详细生命周期见根目录指南。

局部带孔返工沿用 `rework-adopted` 的精确 `lineIds`，追加非空 `vias` 进入 v4；最多8个新孔，全部旧孔受保护。每孔须在两层接入有用铜，保留既有完整分组，区域/净空/线宽/孔距和写后证明不变。执行前按根目录指南准备请求；超时凭完成回执对账，不重复派发。

独立地走线需宽主干与细间距接入时，用受控电气修订的 `netWidths` 和
`groundNeckExceptions` 绑定真实源地网及有限焊盘出口。仅适用于
`gndByPour:false`，不能改变地关系或覆盖旧声明；候选和最终检查口径一致。

已声明电源网的细间距出口追加走 `revise-adopted-input` 的电气 schema
及 `powerNeckAdditions`；不能手改输入或覆盖旧颈部。必须绑定完整源引脚、
实际焊盘层和有限长度，并保留既有电流、宽度、预算与历史证据。先完成
保存和确认关闭，再修订；下一动作及最终审阅按新约束完整检查。

已有铜缺少电源/负载线宽时，通过 `revise-adopted-input` 的
`pcb-adopted-electrical-revision/v1` 追加源网绑定的角色和宽度，不直接改输入哈希。
先保存并确认关闭 writer，绑定当前 revision、几何和约束哈希；每个变化网络
提供完整源引脚、电流设计依据及 `currentCapacity:NOT_VERIFIED`。旧约束和预算
保留。历史动作按当时输入重验归属，当前铜与最终审阅按最新输入检查；不能
将旧动作成功作为新宽度合格证据。字段与调用见 INTERACTIVE-START-HERE.md。

采用已有铜的局部净空修复可用 `rework-adopted` 的 `lineIds` 子集接口。它保持全部未选铜和过孔及既有焊盘/过孔分组，要求有界局部范围、准确归属和保存回执；不接管整网、不改变独立地网关系。具体字段和边界见根目录 INTERACTIVE-START-HERE.md。未知/超时先对账，不重派。

普通高引脚板从双层试布，引脚总数不能证明必须四层。已有布线改层先保留原版，从用户当前纯布局建立独立任务并经官方初始化冷开核对。读取 `analyze.currentPaths`，按真实引脚功能检查匿名负载网和电流采样，不能只加粗名称像电源的网。可按用户要求启用 `pcb.routingStyle:{forbidExposedRightAngles:true}`，普通裸露直角拐弯在候选、自定义、原生读回与最终检查中统一拒绝；接点与有效短直回路单列。

工程日期按实际处理当天记录。新任务使用当天日期；跨日继续时保留内部身份和历史证据，新保存的独立原生版本自动更新为当天本地日期。不要在线改名绑定中的工程，交付使用本次保存返回的真实路径。

向外出口以项目 `minExtensionMil` 为硬下限，`maxExtensionMil` 为优选，不能把优选尾线固化为必须存在的铜箔。先尝试较长出口，受阻时走同一最小覆盖与净空门禁；实际铜箔不因预留缩短而忽略。无最小依据的旧计划和地通道保持完整几何。

从本 skill 向上两级找到工作区根目录，先读 [AGENTS.md](../../AGENTS.md)。生成工程读取 [DSH-START-HERE.md](../../DSH-START-HERE.md)；准备或修改项目约束时查 [WORKFLOW.md](../../02-pcb-generator/WORKFLOW.md) 中对应字段，不加载来源仓库的全部规则。

## 从原理图生成

准备完整 EPRJ3 文件夹、独立网表和本项目任务/约束 JSON。现有受控入口要求三项输入；缺少网表时明确说明，不把自行导出的网表称为独立核对。原理图可能只有预留接口或单端网络，保留源连接意图，列入 `sourceFindings`。

确认用户要求的是 layout、route 还是 manufacture。读取本次任务，检查唯一 `name`、源路径和机械约束；不要将参考任务的板框、位号、层数或电源参数套到新工程。

从工作区根目录执行：

```powershell
node pcb-task.mjs plan --task tasks/<本次任务>.json
node pcb-task.mjs run --task tasks/<本次任务>.json
node pcb-task.mjs status --task tasks/<本次任务>.json
```

预检通过且目标已获用户授权后执行 run。一次任务只运行一次；终端仍在运行时等待该进程，不因长时间无输出重复启动。run 结束后执行只读 status，失败也要读取真实错误。修改输入后重新生成使用新名称，保留旧副本与证据。

一般生成任务只调整本项目输入。失败时不自行修改共享规则、验收器、收据或源工程，不运行 audit 实验脚本，不绕过入口调用 EDA 补线。当前没有从候选 JSON 自动续跑的受控命令。

## 交互式逐步操作（pcb-agent.mjs）

默认使用“布局→保存审阅→等待用户确认→布线”。新prepare启用该阶段门禁。布局完成执行 `save --layout-done`（兼容别名 `--for-review`），保存嘉立创EDA原生工作工程并保留独立版本；告知用户“布局已完成并保存”及原生工程路径，等待用户自行在EDA中检查。不生成审查图片/网页，不自动操控或反复切换审查窗口。未获下段的明确全自动委托时，用户没有明确确认当前布局并要求布线，不得创建布线批准文件或执行铜箔写入。该等待来自用户对产品流程的明确要求。

用户明确委托本工程全自动布局、审查、布线和交付，并要求自主判断不再提问时，AI 可以代表该委托作阶段决定。仍先保存独立布局、关闭 writer、冷开核对全部工程约束，再审查当前实际布局；通过后将真实委托来源写入 `source`，以 `approvedBy:"agent-under-user-delegation"` 和当前 `reviewId` 执行布线批准。不得写成用户已人工查看或签核，不得省略阶段证据、未知项或逐对象模式，也不得将该委托扩展至其他工程。只有“不再提问”而没有明确布线授权时，不能推定为铜箔写入授权。

用户提出调整时，先resume工作副本，逐器件修改后再次save --for-review；旧审阅版本保留，旧确认不适用于改变后的布局。用户明确确认指定版本后才运行 `approve --stage routing --decision <用户指令记录>`；新阶段预算须显式记录，不偷偷重置旧预算。历史未分阶段任务仅作历史/诊断，不冒充新门禁验收。

位置准入和候选现在读取实际原生可用外廓，不能只凭焊盘空隙判断器件不冲突。observe --ref的reworkImpact列出原位置所接铜箔和相关网络；已有连接的器件不能直接移走。任意自动拆线移动重布仍未开放。

### 横平竖直、对称与间距

- 先按实际焊盘网络和操作方向划分功能组，再比较短横排、竖列或对称双列。按键、指示灯、排针及其真实配套件优先统一方向和基线；重复单元保留相同的相对布局，不把同网电源或地当作归组依据。
- 对齐用原生装配层本体的中心，不用器件原点、丝印或焊盘外接框代替；异形件按实际旋转、镜像和原点偏移换算。横排同 Y，竖列同 X。对称轴取板边、接口或实际功能区的明确基准，不能把任意水平线都当作板框中线。
- 同封装行优先等节距；不同宽度的相邻器件，让本体边缘间的视觉净距一致。算间距时纳入实际夹在中间的器件，成员变化后按整行外廓重算。另用完整本体、焊盘、孔和禁区检查真实安全间距。
- 去耦、晶振、反馈和保护器件先守住已绑定的电气端点、短回路、机械空间和芯片出口，再在局部找规律。完全等距有冲突时保留必要的不同间距，简短记录原因，不硬拉远。已经确认的板边、固定件和主排不随配套件重排。
- 复用当前已验证计划和重复组模板，不为每件重扫全板或重复求解。一次预演各组终态和逐件顺序，按版本及几何哈希绑定，每次只写一件并保存、读回，失败立即对账。进度只报批次结果和异常；整板稳定后统一冷开/DRC，不在每个局部重复做。

失败与中间版使用 `save --snapshot failure|partial` 保存独立工程，成功关闭writer后再复制并隔离UUID，旧版本不覆盖。未结算动作先reconcile，满足证据条件后用 --recovery-evidence 留存失败。`undo --restore-uncertain` 支持原有限单段信号线补偿，以及证据完整、既有对象完全未变的纯新增 `connect_path` 线/孔删除恢复；均先归档失败，再核对完整写前板。第七阶段单段信号线恢复的原生实测不能代替新增路径恢复的真实验证，也不能推广成任意铜箔补偿。完整边界见根目录 INTERACTIVE-START-HERE.md。

整板自动跑不适合需要人工判断的布局取舍时，改用交互入口。它和 `pcb-task.mjs` 是两套协议，**语义不同、互不替代**：旧入口一次跑完整板，新入口一步一步来，每一步都有读回。

只有原理图的工程也能用：`prepare` 会建隔离副本、导入原器件与网络、按器件实际外框**估算**板框，并读回真实几何。

```powershell
node pcb-agent.mjs analyze  --task tasks/agent/<任务>.json      # 只读，不启动 EDA
node pcb-agent.mjs prepare  --task tasks/agent/<任务>.json      # 建副本+导入+读回基线
node pcb-agent.mjs observe  --task tasks/agent/<任务>.json      # 整板摘要
node pcb-agent.mjs observe  --task tasks/agent/<任务>.json --ref R2   # 单个器件（含焊盘/障碍）
node pcb-agent.mjs observe  --task tasks/agent/<任务>.json --net VIN  # 单个网络（含端点/连通分组）
node pcb-agent.mjs suggest  --task tasks/agent/<任务>.json --request <建议请求>.json
node pcb-agent.mjs act      --task tasks/agent/<任务>.json --request <动作请求>.json
node pcb-agent.mjs check    --task tasks/agent/<任务>.json --scope local
node pcb-agent.mjs save     --task tasks/agent/<任务>.json
node pcb-agent.mjs finalize --task tasks/agent/<任务>.json      # 保存→关闭→冷开→读回→原生 DRC
node pcb-agent.mjs finalize --task tasks/agent/<任务>.json --target pcb # 请求完整 PCB 验收
node pcb-agent.mjs manufacture --task tasks/agent/<任务>.json   # 当前冷开证据绑定的制造文件导出与核对
node pcb-agent.mjs status   --task tasks/agent/<任务>.json
```

还有一个关键纪律：**每次 `act` 必须带 `observedRevision`**，它来自最近一次 `observe`/`act` 的返回值。版本对不上会返回 `STALE_STATE` 并要求重新观察——这不是故障，是在阻止你基于过时坐标改板。

操作方式有两种，检查标准**完全相同**：

- 用 `suggest` 拿算法候选，选一个提交；
- 或者自己写坐标/折点提交。

两者都过同一套 `guard.mjs`（板边、碰撞、既有铜箔、线宽、净空、网络归属、锁定对象）。候选不是「已执行」，也不是「保证布通」；自定义也不会被放宽。

动作请求模板（`parameters.unit` 必须显式写 `mil`）：

```json
{
  "schema": "pcb-interactive-action/v1",
  "taskId": "<任务 taskId>",
  "attemptId": "attempt-0001",
  "operationId": "op-000001",
  "observedRevision": 0,
  "action": "move_component",
  "target": { "ref": "R2" },
  "parameters": { "x": 283.45, "y": -174.63, "unit": "mil" },
  "intent": { "reason": "选候选第 1 名：连接距离最短" }
}
```

`operationId` 是幂等键：同号同参重复提交返回 `DEDUPLICATED`（**不会重复建铜箔**），同号换参会报 `OPERATION_CONFLICT`。想重做同一位置请换新号。

### 结果怎么读

| 字段 | 含义 |
|---|---|
| `status` | `ACCEPTED`（已读回确认）/`REJECTED`（未写入）/`UNCERTAIN`（结果未知，须对账）/`DEDUPLICATED` |
| `revision` | 已确认生效的改动次数；被拒绝或去重**不推进** |
| `diff` | 真实的写前→写后差异；导线类动作还会给 `createdLineIds` |
| `checks` | 逐条检查结果：`PASS` / `FAIL` / `PENDING` |
| `pending` | 本轮**未实现**的整板要求（泪滴、热焊盘、阻抗…），不是通过 |
| `error.nextStep` | 下一步该做什么：`observe` / `reconcile` / `suggest-or-adjust` / `stop-and-report` |

`ok: false` 且 `code` 是 `WRITE_UNCERTAIN` / `READBACK_MISMATCH` / `SESSION_LOST` / `RECOVERY_REQUIRED` 时：**先跑 `reconcile`**，不要重发写命令，也不要自己删锁或改 `.epcb2`。

### 候选怎么用（逐步布局）

`suggest` 只有两种粒度：`placement`（一个器件）、`path`（一条连接）——**没有整板一键**（UR-08）。

```powershell
node pcb-agent.mjs suggest --task <任务>.json --request <请求>.json
```

请求可带 `count`、`gridMil`、`rings`、`exitLengthMil`(20..500)、`probeTop`(0..5)。`probeTop>0` 会对前几条候选用实际路径候选和统一规则做虚拟板局部试走；`searchBudget` 使用原有 `maxShapes` / `maxDurationMs` 字段。`requireAllReachable` 要求完整相关网络、声明出口及端点连接都有证据。预算耗尽、网络遗漏或不支持几何保持未验证；地网按铺铜和接入空间策略单列，不以普通地线代替。

先读 `target.role`：角色按**真实网络关系**判定（去耦 = 一端接地 + 一端接电源轨且该轨连到多脚器件），不靠位号；判不出给 `UNKNOWN` + `unknownReason`，不会猜。

再看候选的**软硬分列**：

| 字段 | 含义 |
|---|---|
| `hardChecks`/`hardStatus` | 准入结果；候选能出现就说明全过了 |
| `soft.connectionDistanceMil` | 同网最近焊盘距离之和 |
| `soft.anchorDistanceMil` | 到角色锚点的距离；去耦件锚**被服务 IC 的电源脚**，不是全板重心 |
| `soft.exitClearRatio`/`exits.blockers` | 引脚出口没被挡的比例、被谁挡（UR-19「放得下不等于布得通」） |
| `notes` | 取舍说明，如「连接距离最短，但 3/8 个出口被 U1 遮挡」 |
| `weights`/`weightNote` | 权重连同「未经工程基准调校」声明一起返回，不是工程门槛 |

候选只是建议：选定后可直接执行返回的 `executeCommand`，并追加 `--reason "选择依据"`。候选已经带完整动作文件、版本与几何哈希，不必手抄坐标。多段连接另带 `firstSegment.executeCommand`，可只写第一条线，成功后根据新版本继续；不得提前假定后续版本。自定义坐标与候选走同一套检查。`exits.scope` 明确说明它不证明可布通，当前出口指标只检查器件焊盘遮挡。

`create_segment.parameters.anchorMode` 支持 `both`（默认）、`start`、`end`，至少一端必须锚在当前同网铜箔或焊盘上；单端引出保留连通待检。批准文件带 `budget.maxGeometryActions` 和 `budget.deadline` 时执行器在原生派发前检查；`maxDurationMs` 若设置，取更早到期时间。拒绝/去重不消耗几何次数，已派发的失败、未知和撤回均计数。到期不再写新几何，可保存和对账。

2026-10-28 逐命令真实小板测试停在 `RECOVERY_REQUIRED`：EDA 把邻近同网线吸附并合并，R4 请求线偏移 2.1 mil；未冒充成功，也未放宽判据。已保存并冷开核对失败现场，详见根目录 `INTERACTIVE-START-HERE.md` 和第五阶段报告。当前没有任意吸附合并的自动补偿；删除合并后新 ID 会破坏旧铜，必须拒绝假撤回。该任务不是完成样例，禁止继续写或分支绕过恢复状态。

### 整板大范围动作不是主线

`plan_layout`/`apply_layout`/`plan_route`/`apply_route` 存在但**不在首版动作表内**（UR-26 禁止悄悄退回整板全自动；计划 §2 要求 hybrid route 不当黑盒、不向模型开放文件补丁）。它们的 `act` 返回带 `scope`：`largeScope`、`beyondBaseline`、`deliveryMainline:false`；`apply_route` 另带 `riskLevel:"HIGH"`。实测 `plan_route` 在 F407 上 4 次全败、`apply_route` 从未执行。当诊断兜底用，不要据此声称整板能力完成。

### 撤回

```powershell
node pcb-agent.mjs undo --task <任务>.json --operation op-000004
```

撤回用**补偿动作**（移回原位 / 删除本次创建且读回确认过 ID 的图元），不是回滚文件。撤回后必须重新读回核对，核对不过会进入 `RECOVERY_REQUIRED` 并报告实际残留。`revision` 只前进不回退，历史不删除。默认 `undo` 在存在后续已提交动作时拒绝。

显式 `undo --operation <id> --preserve-later` 只对完整记录的纯新增线/孔开放：目标及后续均无合并、拆分或删除，当前源证明对象未锁定，完整快照和哈希链连续。执行器跳过目标后，用当前必需规则重放后续请求及实际对象；后续接触或依赖目标铜箔、存在 POUR/FILL 或复杂历史时拒绝。删除后整板必须严格等于完整投影。中断或未知结果先 `reconcile --resolve`，只有执行已停止且整板严格等于写前板或目标投影才结算，部分状态继续阻断；不重复派发。该标志不能与 `--restore-uncertain` 合用，有限边界见 [孔距与历史撤回维护报告](../../06-docs/reports/PCB-hole-clearance-preserved-undo-2026-11-10.md)。

### 保存与收尾的边界

`save` 保存的是**部分工程**：可能仍有未连网络，这正常。`finalize` 走 保存 → 关闭写会话 → 新会话冷开 → 读回 → 原生 DRC 的完整链路，并返回：

- `verified`：真的取到证据的项（含 `COLD_OPEN_CONSISTENCY`、取到明细时的 `NATIVE_DRC_READ`）
- `notRun`：本轮没实现的检查，如实列出
- `drc.byType`：原生 DRC 的**类型与数量**（例如 `Connection Error: 7`），不只是一个总数
- `unfinished.unconnectedNets`：仍未连的网络及分组数
- `readIntegrity`：铜箔对象是否读全；`complete: false` 时会把 `finalStatus` 降级为 `READBACK_INCOMPLETE`、`verified` 只保留 `BOARD_READABLE`，因为此时未连数字不可信

默认 `--target partial` 的 `finalStatus` 保留 `PARTIAL_VERIFIED` 部分保存语义。请求 `--target pcb` 后，只有共享完成评估器的全部适用必需项通过才返回 `PCB_VERIFIED`；否则返回 `NOT_VERIFIED` 和具体阻断并保留失败证据，不升级历史收据。完成判定绑定关闭后的原生文件集合与哈希、当前输入/验证器、冷开、独立网表、器件身份、原生 DRC、全连通、必需地铜/泪滴、项目硬约束和当前布线批准。差分/等长未声明则不适用，已声明但缺参数或验证器则阻断。

GND 铺铜已开放两层或四层、单独立地网、单一闭合简单正交板框的分项，允许凹口，但拒绝斜边、曲线、多环及内缩塌陷、分裂或自交。必须通过 `plan_ground` / `apply_pours` 和冷开原生 DRC 后才列入 verified；未执行时仍为 `NOT_RUN`，凹形板的离线回归不能代替原生验收。计划中的 `accessLines` 只预留接入空间，禁止写普通地线；旧计划缺少 `accessMode:"reservation-only"` 时重新规划。已有铺铜仅允许版本绑定、明确 `padKeys` 的 `repair_ground_access` 增孔及原生重建，保护信号铜、器件与铺铜边界；无法合法接入时停止。地孔数量不证明连通，每项必须有当前工程的读回、重建结束和冷开证据。`ripup_local` 仅规划，`replace_copper` 只替换有归属记录的一个完整信号网、一个明确区域内的有限导线，失败补偿须经实际读回。`finish_copper` 已开放实心 FILL 等效泪滴，必须独立复算实际铜形覆盖、项目净空及完整多边形板内覆盖并冷开验证。次序为信号连接及局部替换 → GND 铺铜 → 泪滴 → finalize。用法与当前验收边界见 [INTERACTIVE-START-HERE.md](../../INTERACTIVE-START-HERE.md)。

普通任务可用 `plan_ground` 的 `repairOnly:true`、`viaAccess` 显式增加有限接地孔和锚定 FILL；自动 groundAccess 保持原声明。全部信号返工完成后再执行，尺寸沿用项目 groundPour。其后收尾会重放接地历史以核对每个既有 FILL 的归属、保留实际铜形为障碍并只追加已验证泪滴；任意既有 FILL、缺失历史或重建凭证仍拒绝。历史归属通过不等于接地连通通过，最终仍需完整修复/收尾链和当前冷开零原生 DRC。重建副本暂不支持显式新增地孔或带既有 FILL 的收尾。

`manufacture` 在当前冷开收据、独立网表、器件身份、项目约束、零原生 DRC、零未连网络及必需铜箔检查通过后，使用官方 CLI 导出到独立目录；先确认导出会话关闭，再核对工程和制造文件哈希。它不修改几何、不替代布局或布线授权。核对 Gerber 铜层、单一闭合简单直线板框（包括凹口）、圆通孔及源字段完整的直线长圆槽、BOM/PnP 内容和导出 PCB 网表；槽孔必须核对宽长、方向、端点和金属化声明，未知项不得替成中心圆孔。额外/开放板框边、曲线或多环板框、独立 HOLE、多边形焊盘孔心、非零焊盘角与孔偏移组合均停止。PnP 仅接受明确统一的 mm/mil 单位、原生绝对坐标及原点与盘外廓中心重合的装配中心，偏置中心/原点平移/额外底面镜像不作推断；未支持项保留 `NOT_VERIFIED`。`MANUFACTURING_FILES_VERIFIED` 仅表示这些文件检查通过，`productionReady:false`，完整 Gerber 铜箔等价、实际镀孔/加工补偿/叠层、DFM 和其他未运行工程检查仍列在 `pendingChecks`。不得仅凭导出成功宣称投产验收；详见 [交互入口制造导出](../../INTERACTIVE-START-HERE.md#受控制造文件导出)。

收到不确定写入或进程中止后：先 `reconcile`；会话丢失则 `resume`；再 `reconcile --resolve` 结算。`resume` 不清除悬空写入。运行中的 EDA 修改、部分写入或未知结果仍会阻断写入、撤回、分支及 finalize；不要自行删锁或改收据。`status` 会复核交付 SHA-256 和输入哈希，旧文件变更后旧验证失效。

## 读取结果

以 status、真实收据和实际文件为准：`LAYOUT_VERIFIED` 仅代表布局，`PCB_VERIFIED` 才代表已实现范围内的 PCB 验收。源设计电气待审项、载流/阻抗/机械限制仍分别报告。

`EXPERIMENTAL_PCB_REGRESSION_VERIFIED` 是维护试验状态，不能改写成 `PCB_VERIFIED`，也不证明从空 PCB 的受控入口可重复生成。不要因某个实验工程原生 DRC 为零，就自行调用混合路由或关闭文件适配器绕过任务入口；这些模块的接入状态以 WORKFLOW.md 为准。

区分三种产物：原生布局副本、离线候选 JSON、已写入且通过冷开验收的 PCB。路径必须真实存在；收据中的计划交付路径不证明文件已生成。`checkpointFinishing` 只说明离线收尾，`summary.unconnected` 不能代替 `ENDPOINT_CONNECTIVITY`，铺铜和孔数量不能代替 GND 连通证据。

给用户报告最终状态、失败阶段、实际工程/证据路径、原生 DRC 对象数及类型、冷开是否执行，以及 `sourceFindings`、`pendingChecks`、`verificationScope`。未执行写为 NOT_RUN；没有证据写为 NOT_VERIFIED，不能填 0。

## 维护工作流

源分析默认输出服务清单和未归组项；共用电源/地不能推定服务归属。布局前检查按键阻容、接口保护、电源转换的输入/开关/反馈/输出回路，以及串联件实际两端。`pcb.layoutServices` 明确端点和最大距离，`escapeCorridors` 区分必需直线段和优选外部空间；晶振等局部例外只针对明确引脚及原因，不豁免邻脚。正交姿态加当前姿态为两脚件默认比较；斜放须显式请求。局部试走最多前3候选、每个500ms/300形状，超限未验证。

在已保存且关闭的无铜布局中修复整组时，使用 `bind-layout-service-plan --request <json>`，绑定当前版本/几何/约束、完整实际板证据和严格通过的最终单件姿态。仍逐件 `act`，只允许绑定旧位或终位；中间丝印整理可保持器件原姿态。碰撞/板边/身份不延期，最终保存审阅重新严格检查服务与出口。不得手改状态哈希或在输入中伪造过渡字段。

紧凑排版先建立完整服务清单，特别检查手动跳帽、电源选择排针和调试口。依据真实用途区分外围操作件和内部配置件；同类接口携配套件归组，改变成员后重算外廓居中。芯片出口与局部电气回路优先，不能用对齐率替代可布性。使用 `audit-layout-arrangement` 核查明确排版要求；用户变更已绑定的顶插接口板边用 `revise-layout-requirements` 留存修订证据。参数及边界详见 WORKFLOW.md。复用已绑定资料和重复组，内存预演后有界逐件执行，只返回差异摘要；最后统一冷开/DRC，共享修改仍完整回归。

仅在用户明确要求维护时修改共享实现。先从失败证据复现，修复通用几何、拓扑或执行逻辑；具体器件和机械参数放项目输入，禁止写入算法。保留 GND 铺铜策略、目标线宽、批准短颈范围、强制扇出、泪滴及原生验收。

每次候选保留旧连通关系和保护铜箔，独立检查净空、线宽、连通及必需项，较差结果回滚。执行 `05-tests/run-all.ps1`；离线通过后再用新名称实跑。EDA 操作使用既有 `lceda.mjs` 封装，超时先对账，写会话确认关闭后才冷开。最终以实际原生 DRC 和冷开证据判断，不能用程序计数或截图代替。

## 融合能力（布局 / 布线）

所有新增计算已接入 `pcb-agent.mjs suggest --task <task.json> --request <request.json>`。
新增 kind：`layout_program`（LiangShun 原语/分区/宏候选）、`routing_grid`（网格路由）、
`relation`、`geometry_audit`、`service_axis`、`corridor_capacity`、`pair_audit`。
请求和合成示例见 [融合入口](../../docs/FUSION.md)。算法只提供数据，AI 选择下一步；实际写入仍由原受控入口执行。

- [布局方法](references/liangshun/placement-method.md)、[读板](references/liangshun/board-reading.md)、[布局](references/liangshun/layout.md)
- [算法选择](references/liangshun/algorithm-triggers.md)、[约束原语](references/liangshun/constraint-primitives.md)
- [布线](references/liangshun/routing.md)、[方法论](references/liangshun/methodology.md)、[失败处理](references/liangshun/failure-playbook.md)

这些文件是来源参考，其中旧 CLI、参考板比较、任意重布和固定阈值不能覆盖主工作流约束。
Python 3 仅用于网格路由，以 `PCB_PYTHON` 指定解释器；缺依赖明确失败，其他 Node 功能可独立使用。

本仓库在 A 的交互主线之上，融合了 LiangShun 三份 Skill 的可用能力（来源路径与 SHA-256 见 `docs/SOURCE-MAP.md`）。
全部为**纯计算**：只返回数据，不写板、不读 EDA、不改工程；候选与自定义动作仍走同一套 `guard`。

| 能力 | 模块 | 什么时候用 |
| --- | --- | --- |
| 几何约定校验 | `02-pcb-generator/assets/runtime/interactive/geometry-convention.mjs` | 任何间距/候选计算之前；板上有底层器件时必做 |
| 服务组轴线诊断 | `02-pcb-generator/assets/runtime/interactive/service-axis.mjs` | 判断一组服务成员是否成行/成列、谁偏离基线 |
| 关系驱动局部候选 | `02-pcb-generator/assets/runtime/interactive/relation-candidates.mjs` | 只声明"谁贴谁哪只脚、最远多少、允许哪些角度"，需要候选时 |
| 通道容量与拥塞 | `02-pcb-generator/assets/runtime/interactive/corridor-capacity.mjs` | 判断一条通道放不放得下声明的线宽与间距 |
| 差分配对与等长 | `02-pcb-generator/assets/runtime/interactive/pair-constraints.mjs` | 声明了差分对或等长组，要核对铜长与偏斜时 |

判断准则与检查清单（不增加执行权限、不另起写板入口）：

- [references/layout-checklist.md](references/layout-checklist.md) —— 五阶段、底线与跑偏信号
- [references/geometry-conventions.md](references/geometry-conventions.md) —— 约定声明与非对称样本规则
- [references/routing-judgment.md](references/routing-judgment.md) —— 布线判断次序与两个核算模块

冲突规则：以上能力与 `AGENTS.md` 及本文件既有规则冲突时，**以既有规则为准**；
候选不是已执行，诊断不是验收；长度一致不等于差分或阻抗合格。
