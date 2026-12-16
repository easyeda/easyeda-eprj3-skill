# Naw-Codex-Code · AI 交互式 PCB 工作流

本融合版的实际入口与示例见 [Naw + LiangShun 布局布线融合](docs/FUSION.md)。
新增能力已接 `pcb-agent suggest`；完整可移植回归：`node 05-tests/run-workflow.mjs`。

本工作区只保留 PCB 生成相关内容。DSH 插件、插件安装、插件 UI、插件打包和技能同步逻辑已经移除。

新版交互主线使用 [交互工作流入口](INTERACTIVE-START-HERE.md)：AI 每次决定一个器件位置或一段导线，算法提供候选，执行器逐动作检查并读回。布局完成后保存在嘉立创 EDA 原生工程中，告知用户查看；用户确认布局并明确要求布线后，AI 才开始布线。用户提出局部修改时，继续使用当前任务的版本与几何读回。

```powershell
node pcb-agent.mjs analyze --task tasks/agent/my-board.json
node pcb-agent.mjs observe --task tasks/agent/my-board.json
node pcb-agent.mjs suggest --task tasks/agent/my-board.json --request placement-request.json
node pcb-agent.mjs act --task tasks/agent/my-board.json --request action-request.json --reason "本步取舍"
```

以上是命令形态，完整的新建、范围确认、导入和保存步骤见交互入口。不得用旧整板入口跳过逐步操作与布局确认。每个新工程提供自己的源文件、独立网表、板框和约束，不复制样板位号、坐标、通道或电源网名。

`pcb-task.mjs` 保留旧客户端与整板任务兼容；已有任务继续使用其声明的布局引擎，不自动迁移。使用该入口时先读 [DSH 工作区使用入口](DSH-START-HERE.md)，命令保持：

```powershell
node pcb-task.mjs plan --task tasks/my-board-001.json
node pcb-task.mjs run --task tasks/my-board-001.json
node pcb-task.mjs status --task tasks/my-board-001.json
```

任务文件只描述本工程输入与目标，入口负责内部步骤和证据复核；不要求模型自己拼接各阶段 CLI。它提供普通终端兼容方式，不依赖 DSH 插件。

首轮客户端任务 `tasks/dsh-smoke-filter-001.json` 已完成，可用 `status` 复核，重新生成需复制任务并换新 `name`。结果见 [DSH 首轮客户端复核](06-docs/reports/DSH-首轮客户端复核-2026-10-22.md)；目标线宽、局部修复和维护者双层/四层回归见 [P1 验证报告](06-docs/reports/P1-目标线宽与自动修复-2026-10-22.md)。

## 目录

| 目录 | 内容 |
|---|---|
| `01-workflow-engine/` | 设计规则编译与离线门禁 |
| `02-pcb-generator/` | 原理图、PCB、DRC、制造资料的生成器 |
| `03-github-sources/` | 带 .git 的 GitHub 规则/格式/封装来源 |
| `04-rule-merge/` | 把多来源规则合并成统一规则集 |
| `05-tests/` | 一键自测入口 |
| `06-docs/` | 架构、设计、审查和迁移文档 |

## 一键自检

```powershell
powershell -ExecutionPolicy Bypass -File 05-tests\run-all.ps1
```

自检通过 `05-tests/run-all.ps1` 运行规则编译、离线门禁、注入脚本、静态扫描、可移植测试、拒绝路径、来源清单和离线模拟。仅在本机客户端路径已显式配置且可读时运行 CLI 契约检查；否则标注 NOT_RUN，不启动 EDA。历史工程/报告验收通过 `-Historical` 单独执行，缺材料记为 NOT_RUN。离线通过不代表本次完成原生写入、DRC 或冷开验收。

2026-10-29 通用修复将几何、间距规则和器件角色集中到共享模块，区分固定坐标、用户偏好和算法初值。固定板框放不下会停止并给出诊断；未知外廓阻止执行。器件间距缺省 40 mil、板边缺省 12 mil，属于可按工程覆盖的保守默认值。实现与多工程离线证据见 [通用性修复报告](06-docs/reports/PCB工作流通用性修复与离线验证报告-2026-10-29.md)。

## 三种跑法

### 一、离线模拟跑（不启动嘉立创 EDA）

```powershell
node 02-pcb-generator\scripts\simulate-run.mjs --input 02-pcb-generator\references\examples\two-channel-filter.json
```

在不动 EDA 的前提下真跑纯 Node 部分：输入契约、自动布局、连线与标签计划、规则预检，
以及纯 Node 迷宫布线和本地 DRC。适合在开 EDA 之前先筛掉结构性问题。

报告分两级，不混为一谈：

- **权威检查**：纯 Node 数据链路的事实，真跑必然同样成立（输入契约、布局、连线计划、规则预检）。
- **参考检查**：用代理布线器 + 推导焊盘几何得到的结果，只作趋势判断，不作验收依据。

### 二、真实跑（启动嘉立创 EDA，产出工程）

```powershell
node 02-pcb-generator\scripts\run-eda.mjs --check
node 02-pcb-generator\scripts\run-eda.mjs --input 02-pcb-generator\references\examples\two-channel-filter.json --dry-run
node 02-pcb-generator\scripts\run-eda.mjs --input 02-pcb-generator\references\examples\two-channel-filter.json
```

### 三、从已有原理图跑 PCB（在独立副本中生成）

```powershell
node 02-pcb-generator\scripts\from-project.mjs --source "<源工程目录>" --netlist "<独立Protel2网表>" --name <新工程名> --constraints "<PCB约束JSON>" --upto 06
node 02-pcb-generator\scripts\from-project.mjs --source "<源工程目录>" --name <新工程名> --dry-run
```

适用：原理图已经画好了，只需要在它上面把 PCB 做出来。流程是
只读预检 → 复制并隔离文档 UUID → 导出原理图网表并核对独立网表 → 创建/关联缺少的 PCB → 原生导入器件 → 布局/布线/铺铜 → 关闭写会话后冷开验收 → 哈希核对后复制到交付目录。省略任务 `output` 或 CLI `--output` 时使用机器配置的 `outputDir`，本机为 `D:\lceda-pro\LCEDA-Pro\projects`；显式路径仍优先。

**不改动源工程**；反推的契约只来自网表真值，不读旧工程的坐标或布线数据。

`--dry-run` 不复制工程、不建立 EDA 会话、不写收据。它检查路径、工程结构和独立网表格式，不能代替真实原理图导出比对。入口当前要求单个原理图、至多一个 Board/PCB；目录内只允许一个 EPRJ3 索引。`--upto 05` 只生成 PCB，`06` 同时生成并核对制造资料。

2026-10-21 已参考外部规则仓库补充项目策略、地网保护、差分/等长读回与验收。当前层数执行范围为 2/4；层数推荐属于启发式规划。天线净空、安装孔自动生成、多地网分区铺铜、电源区铺铜和阻抗验算尚无完整实现，输入这些要求会阻断或列为未验证，不能凭 DRC 零错误宣称全部完成。使用方式与能力边界见 `02-pcb-generator/WORKFLOW.md`；来源版本和文件哈希见 `02-pcb-generator/references/design-rules/adopted-sources.json`。

## CLI 契约核对

```powershell
node 02-pcb-generator\scripts\cli-contract.mjs
```

对照官方《命令行客户端》文档核对本机客户端，确认工作流用到的每条子命令和选项确实存在。
只读磁盘、不建立会话，因此只能证明「选项在实现里存在」，端点响应仍需真跑 `doctor` 确认。

## 通用性

最小输入只有器件选型和网络连接：`components` + `nets`。器件位置、板框和走线折点不要求填写，
由算法根据网表和封装生成。

生成器内不保存具体工程的位置表或布线表。新增电路只需要新增输入 JSON，不修改生成器源码。

详见 [通用工作流](06-docs/architecture/通用PCB生成工作流.md) 和 [通用性审查](06-docs/audits/通用性审查.md)。
