> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# lceda-pro doctor

## 用途

探测本地编辑器端点并报告其状态（帮助原文：Probe the endpoint and report its identity）。在执行任何设计操作前，应先通过该命令确认端点连接状态。

## 语法

```shell
lceda-pro doctor
```

## 选项/参数

本命令无选项（文档未说明其他选项）。

## 示例

```shell
lceda-pro doctor
```

返回：

```json
{
	"ok": true,
	"value": {
		"endpoint": "JLCEDAProf126dbc1",
		"connected": false,
		"bridgeVersion": null,
		"versionMatch": null,
		"resultChannel": null
	},
	"logs": [],
	"durationMs": 207
}
```

## 返回值说明

| 字段 | 说明 |
| --- | --- |
| `ok` | 命令执行是否成功 |
| `value.endpoint` | 本地编辑器端点标识（示例值 `JLCEDAProf126dbc1`） |
| `value.connected` | 是否已连接到正在运行的编辑器；`false` 表示当前没有正在运行的编辑器，打开任意一个编辑器窗口后该字段将变为 `true` |
| `value.bridgeVersion` | 桥接服务版本；未连接时为 `null` |
| `value.versionMatch` | 版本匹配状态；未连接时为 `null` |
| `value.resultChannel` | 结果返回通道；未连接时为 `null` |
| `logs` | 日志列表 |
| `durationMs` | 本次命令耗时（毫秒），示例中为 207 |

除 `connected` 外，`bridgeVersion` / `versionMatch` / `resultChannel` 的具体取值与含义，源文档仅在未连接状态下显示为 `null`，文档未进一步说明。

## 注意事项

- `connected: false` 表示当前没有正在运行的编辑器；打开任意一个编辑器窗口后该字段将变为 `true`。
- 若端点始终无法连接（`connected` 一直为 `false`），请手动启动嘉立创 EDA 专业版客户端，然后重试。
- 运行环境属性还可在脚本内通过 `eda.sys_Environment` 查询（`isClient()` / `isHalfOfflineMode()` / `getEditorCurrentVersion()`），详见 [总览与快速上手](00-总览与快速上手.md)。
- 命令行客户端仅支持客户端版本的嘉立创 EDA 专业版，浏览器 / 在线版本不支持会话与桥接功能。
