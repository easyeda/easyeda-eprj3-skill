# 嘉立创原生自动布线优化 API

## 规范来源

实现与字段说明以以下目录为准：

- `D:\Naw-PCB-work\AutoRoutingOptimization-API\AGENTS.md`
- `D:\Naw-PCB-work\AutoRoutingOptimization-API\docs\01-api-map.md`
- `D:\Naw-PCB-work\AutoRoutingOptimization-API\docs\02-parameter-strategies.md`
- `D:\Naw-PCB-work\AutoRoutingOptimization-API\docs\03-job-vs-sync.md`
- `D:\Naw-PCB-work\AutoRoutingOptimization-API\docs\04-results-and-validation.md`
- `D:\Naw-PCB-work\AutoRoutingOptimization-API\docs\08-ultra-fast-engine.md`
- `D:\Naw-PCB-work\AutoRoutingOptimization-API\docs\09-ai-integration.md`
- `D:\Naw-PCB-work\AutoRoutingOptimization-API\api\auto-routing-optimization-request.schema.json`

本机核验版本：EDA 4.1.117.0 / API 类型包 0.3.93。API 仍为 BETA。

## 受控入口

实际 EDA 调用统一走：

```powershell
node D:\Naw-PCB-work\Naw-Codex-Code\02-pcb-generator\scripts\auto-routing-optimization.mjs --check
```

计划：

```powershell
node D:\Naw-PCB-work\Naw-Codex-Code\02-pcb-generator\scripts\auto-routing-optimization.mjs `
  --project <当前任务工作副本工程目录或 .eprj3> `
  --request <请求.json> `
  --dry-run
```

执行：

```powershell
node D:\Naw-PCB-work\Naw-Codex-Code\02-pcb-generator\scripts\auto-routing-optimization.mjs `
  --project <当前任务工作副本工程目录或 .eprj3> `
  --task <任务.json> --operation <唯一操作号> `
  --request <请求.json> `
  --confirm-write
```

执行前用 `node pcb-agent.mjs approve --task <任务.json> --stage routing --decision <批准.json>` 记录真实用户确认。批准文件包含 `approved:true`、`approvedBy:"user"`、当前 `reviewId`、用户原文 `source`、`scope:["native-routing-trial"]`、有效 `budget` 和 `plannedActions`。每个计划元素为 `{operationId, requestSha256, observedRevision, geometryHash, pcbUuid}`，绑定本轮操作号、参数预检的请求哈希、当前任务修订和几何、工作板 UUID。`source` 与请求的 `authorization.instruction` 完全相同。不要把示例占位文本用作批准。

沙箱实现：

`D:\Naw-PCB-work\Naw-Codex-Code\02-pcb-generator\assets\runtime\workflow\code\pcb-auto-routing-optimization.js`

## 调用前门禁

- `--dry-run` 只检查参数，不核对试布授权。实写以已冷开审阅的纯布局工作板为基线，只写独立 UUID 的副本。
- 实写仅限常规 `keep`、45°、显式启用信号层、1 至 8 条普通信号网；不试布地、电源、时钟、差分、等长或显式收颈网。
- `ULTRA_FAST` 和 `remove` 只检查参数，不开放实际写入；不暴露 `clearRouting`。
- 未知结果用同一入口 `--reconcile --task <任务.json> --operation <操作号>` 查关闭凭证；不重发，不把取消请求当成已取消。

## 请求格式

Schema：

`D:\Naw-PCB-work\AutoRoutingOptimization-API\api\auto-routing-optimization-request.schema.json`

常规示例：

`D:\Naw-PCB-work\AutoRoutingOptimization-API\examples\06-auto-routing-request.json`

极速示例：

`D:\Naw-PCB-work\AutoRoutingOptimization-API\examples\07-ultra-fast-request.json`

请求必须包含用户授权原文：

```json
{
  "authorization": {
    "confirmed": true,
    "authorizedBy": "user",
    "instruction": "用户明确授权布线的原文或等义记录"
  }
}
```

不得伪造该字段。

## 结果解释

- 作业完成并保存后，先关闭 writer，再冷开复核线/孔、保护对象、线宽、选中网络连通、独立网表及原生 DRC。
- `ISOLATED_TRIAL_READBACK / NOT_VERIFIED` 只代表有限试布结果。工作板几何和 revision 不变，不导入试布铜。GND 铺铜、泪滴和制造保持 `NOT_RUN`。
