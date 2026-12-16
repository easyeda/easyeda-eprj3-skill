# 在 DSH 中使用 PCB 工作区

在 DSH 打开本工作区 `D:\Naw-PCB-work\Codex-Code-2`。使用已有的 Node.js 和嘉立创 EDA Pro，凭据继续由 DSH 管理；本工作流不需要 DeepSeek API Key，也不需要安装 DSH 插件。

可复用操作 skill 位于 `skills/pcb-workflow/SKILL.md`。宿主支持工作区 skill 时可按其设置加载；尚未确认 DSH 的自动发现行为，通用做法是在起始提示词中明确要求读取该文件。

`tasks/dsh-smoke-filter-001.json` 已于 2026-10-22 完成首轮 DSH 四层试跑与独立复验，保留为已完成记录，可用 `status` 只读核对。再次生成时复制任务文件并使用新的 `name`，不要直接重跑 001。它指向工作区内完整的小板原理图与独立网表；配套 20/12mil 约束仅用于测试工作流机制，不能当成电气设计依据。输入说明见 `05-tests/fixtures/eprj3/README.md`，本次结果见 `06-docs/reports/DSH-首轮客户端复核-2026-10-22.md`。

## 每个工程只准备两份 JSON

复制 `tasks/board.example.json` 为新的任务文件，例如 `tasks/my-board-001.json`，填写完整源 EPRJ3 文件夹、独立网表和本工程约束文件。路径相对于任务 JSON 所在目录解析，也支持绝对路径、中文和空格。

```json
{
  "schema": "pcb-workflow-task/v1",
  "name": "my-board-001",
  "source": "D:/inputs/my-board",
  "netlist": "D:/inputs/my-board.enet",
  "constraints": "my-board-constraints.json",
  "mode": "layout",
  "layers": "auto",
  "runtime": "../runtime"
}
```

`name` 是本次运行名，使用小写英文、数字、`-` 或 `_`，每次实际执行用新名称。`mode` 必须明确：`layout` 只布局；`route` 生成并验收 PCB；`manufacture` 额外导出并核对制造文件。`layers` 可省略，或使用 `auto`、`2`、`4`。此字段优先于约束文件中的层数。

新任务省略 `output` 时使用机器配置 `workflow/config.json` 的 `outputDir`；本机为 `D:\lceda-pro\LCEDA-Pro\projects`。任务显式 `output` 仍优先，并相对任务文件解析。既有任务和工程不自动迁移。

源工程必须保留整个文件夹，只有一个 `.eprj3` 索引；网表支持 `.enet` JSON、Protel2 文本及已定义的网络 JSON。不要手工修改源网表来迎合布线器。

本工程的约束放在另一份 JSON。可从 `02-pcb-generator/references/project-constraints/basic.json` 起步。板框未固定时允许估算；实际机械配合、接口方向、固定孔位、叠层、线宽、差分/等长容差应来自当前工程。完整字段和能力范围见 `02-pcb-generator/WORKFLOW.md`。不要把格式示例的位号、坐标、USB 线宽或容差直接用于新工程。

## 固定的三个命令

从工作区根目录执行：

```powershell
node pcb-task.mjs plan --task tasks/my-board-001.json
node pcb-task.mjs run --task tasks/my-board-001.json
node pcb-task.mjs status --task tasks/my-board-001.json
```

`plan` 只读预检，不启动 EDA、不复制工程、不写收据。发现路径、结构或输入问题时先修正本工程输入。用户已经授权执行的目标，预检通过后可直接 `run`，无需重复询问同一授权。

`run` 委托已有官方 CLI 工作流：隔离副本 → 网表核对 → 导入器件 → 布局/目标线宽布线/铺铜/泪滴 → 原生 DRC → 关闭写会话 → 新会话冷开 → 验收与交付。成功后入口还会重新核对收据、网表/约束哈希、交付清单，并对布线结果运行当前必需铜箔验收器。

`status` 只读核对已有收据和交付文件，不重新生成或启动 EDA。它会拒绝缺失/失败收据、模式不符、交付文件变化、网表/约束变化，以及当前必需铜箔复验失败。它不是对已改动源原理图的新一轮生成；源设计改变后须使用新任务名重新执行。

真实执行时保持 EDA 打开，避免手动切换、关闭或重启测试工程。工作流只修改独立副本。执行失败后保留日志、失败副本和 `runtime/evidence/from-project/<name>/receipt.json`，先查看原因；CLI 超时不能当成操作取消，不要自动连续重试写命令。

布线超时可能留下已经收尾的候选 JSON，但收尾不等于布通或写入 EDA。读取 `report.checkpointFinishing`、完整必需项和阶段错误；不能只看 `summary.unconnected`。当前受控入口未提供从 JSON 检查点自动续跑的命令，不自行跳到阶段 05；需要重新生成时另用新任务名，保留旧证据。

## 给 DSH 模型的起始提示词

将下面文字和本次任务 JSON 路径发给模型即可。工作区是否自动加载 `AGENTS.md` 由宿主决定，所以提示词显式要求阅读。

```text
先读 skills/pcb-workflow/SKILL.md、AGENTS.md 和 DSH-START-HERE.md；输入字段按需查 02-pcb-generator/WORKFLOW.md。
本次任务文件是 tasks/my-board-001.json，请按其中 mode 完成用户已授权的目标。
只通过 node pcb-task.mjs plan/run/status --task <任务文件> 操作此任务。
工程差异写入本次任务与约束 JSON，不修改共享规则、生成器、验收器或源工程。
不要自行补写 EDA invoke、跳阶段、关闭必需规则或编辑收据。
先 plan；预检通过后 run；结束后 status，读取程序生成的收据和待检查项。
GND 默认铺铜，普通地线为零；按工程目标线宽布线；所有适用交界必须有合格泪滴。
失败时停止并报告实际错误和证据路径，不得缩线、删检查项或宣称完成。
仅以 status 成功和收据中的对应目标状态报告已验证范围；布局完成不代表已布线。
缺少工程电气/机械依据时说明具体缺项，不用另一块板的参数猜测填充。
```

## 怎样判断完成

| 收据状态 | 可报告的结果 |
|---|---|
| `LAYOUT_VERIFIED` | 已布局并通过已实现的布局/机械约束检查；尚未布线和铺铜 |
| `PCB_VERIFIED` | 已完成已实现范围内的布线、铜箔、网表、原生 DRC 与冷开验收 |
| `GENERATION_VERIFIED` | 在 PCB 验收基础上完成制造文件导出及清单核对 |
| `FAILED` / `NOT_VERIFIED` / 无收据 | 未完成对应目标，保留失败证据 |

必须同时报告 `sourceFindings`、`pendingChecks` 和 `verificationScope`。DRC 零错误不证明载流、阻抗、RF、回流连续性、机械干涉或板厂 DFM。制造文件存在也不证明可直接生产。

布线器可在已授权的预算内执行有限邻网重布、恢复可用分支及铜岛补桥，DSH 不需要手工指定折点或自行调用 EDA 补线。修复失败时仍以原始程序收据和保存的候选证据为准，不能只凭 `summary.unconnected:0` 宣称通过；端点连通、实际地铜、线宽、泪滴和原生冷开 DRC 都要核对。新的 `pcb.groundAccess` 为可选空间规划，缺省关闭；接入孔存在不证明地网连通，当前真实工程仍有地铜断点待解决。

目前支持的重点是矩形板框、2/4 层以及已实现铜形。复杂多边形铜形、任意蛇形等长、多地网自动分区、天线和完整电源区铺铜等仍有明确限制；输入声明为硬要求且缺验证器时会停止。该版本提供固定 CLI 兼容入口；DSH 的原生工具权限、文件只读和防绕过隔离尚未配置或实测。模型若拥有无限终端和工作流写权限，仍可绕过提示词，这需要宿主的工具权限配合，不能仅靠本文件保证。

## 交互式逐步操作（另一套入口）

需要逐步布局/布线、每步读回时使用 `pcb-agent.mjs`。它与 `pcb-task.mjs` 是**两套协议**：旧入口一次跑完整板，新入口一次一个动作。两者共用同一份共享实现与验收器，不各写一套。

```powershell
node pcb-agent.mjs analyze  --task tasks/agent/<任务>.json
node pcb-agent.mjs prepare  --task tasks/agent/<任务>.json
node pcb-agent.mjs observe  --task tasks/agent/<任务>.json            # 或 --ref R2 / --net GND
node pcb-agent.mjs suggest  --task tasks/agent/<任务>.json --request <请求>.json
node pcb-agent.mjs act      --task tasks/agent/<任务>.json --request <动作>.json
node pcb-agent.mjs check    --task tasks/agent/<任务>.json --scope local
node pcb-agent.mjs save     --task tasks/agent/<任务>.json
node pcb-agent.mjs finalize --task tasks/agent/<任务>.json
```

任务文件用 `schema: "pcb-interactive-task/v1"` 与唯一 `taskId`，示例见 `tasks/agent/`。字段、错误码与动作白名单以 `02-pcb-generator/assets/runtime/interactive/protocol.mjs` 为准。

三条必须记住的：

1. `act` 必须带 `observedRevision`（来自上次 `observe`/`act`）。过期会返回 `STALE_STATE`，要求重新观察——这是防止基于过时坐标改板的机制，不是故障。
2. 同一个 `operationId` 重复提交返回 `DEDUPLICATED`，不会重复建铜箔；换成不同参数会报 `OPERATION_CONFLICT`。要重做同一位置请换新号。
3. 收到 `WRITE_UNCERTAIN` / `READBACK_MISMATCH` / `SESSION_LOST` / `RECOVERY_REQUIRED` 时先跑 `reconcile`，不要重发写命令，不要自行删锁或改 `.epcb2`。

`finalize` 会走 保存 → 关闭写会话 → 冷开 → 读回 → 原生 DRC，并分别给出 `verified`、`notRun`、`notVerified`、`drc.byType`、`unfinished.unconnectedNets`。默认 `--target partial` 保留部分工程语义，冷开一致可得到 `PARTIAL_VERIFIED`。明确使用 `--target pcb` 时，共享完成评估器要求独立网表、器件身份、项目硬约束、完整连通、零原生 DRC、必需地铜/泪滴及当前批准和文件证据全部通过，才返回 `PCB_VERIFIED`；缺证返回 `NOT_VERIFIED` 与具体阻断，历史收据不升级。差分/等长未声明时不适用，声明后缺参数或验证器时阻断。当前使用范围见 `INTERACTIVE-START-HERE.md`。

`reconcile` 默认只读；`reconcile --resolve` 根据完整写前快照、执行结束凭证与实际对象结算写入，绝不重发原生修改。`resume` 不会自动清除悬空写入。部分执行或未知结果仍阻断后续写入、分支及 finalize。`status` 核对原生交付哈希和输入哈希；文件变化后旧验证失效。
