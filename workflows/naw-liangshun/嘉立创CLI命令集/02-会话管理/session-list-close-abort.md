> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# lceda-pro session list

## 用途

查看当前存在的所有会话，包含来源（cli/user）、工程路径与窗口标题（帮助原文：List sessions (origin cli/user, project path, window title)）。

## 语法

```shell
lceda-pro session list
```

## 选项/参数

文档未说明（帮助中未列出本命令的选项）。

## 示例

```shell
lceda-pro session list
```

```json
{
	"ok": true,
	"value": [
		{
			"sessionId": "9aca…",
			"renderId": 1,
			"status": "alive",
			"headless": false,
			"origin": "cli",
			"path": null,
			"title": "嘉立创EDA(专业版) - V4.1.x"
		},
		{
			"sessionId": "3c66…",
			"renderId": 4,
			"status": "alive",
			"headless": false,
			"origin": "cli",
			"path": "C:\\…\\FMT_Test\\FMT_Test.eprj3",
			"title": "FMT_Test | 嘉立创EDA(专业版)"
		}
	]
}
```

## 返回值说明

`value` 为会话对象数组，每个对象包含以下字段：

| 字段 | 说明 |
| --- | --- |
| `sessionId` | 会话 ID |
| `renderId` | 渲染窗口编号 |
| `status` | 会话状态，示例中为 `alive`；其余取值文档未说明 |
| `headless` | 是否以隐藏窗口方式打开 |
| `origin` | 会话来源；帮助描述中取值为 `cli` 或 `user`（示例中均为 `cli`） |
| `path` | 关联的工程路径；空白编辑器（未指定 `--path`）时为 `null` |
| `title` | 编辑器窗口标题 |

## 注意事项

- 在多会话场景下，先用本命令确认目标会话 ID，再传给 `invoke`、`session close` 等命令。

---

# lceda-pro session close

## 用途

关闭由命令行客户端打开的会话（帮助原文：Close a session this CLI opened）。附加 `--destroy` 参数将会连同窗口一并关闭。

## 语法

```shell
lceda-pro session close --session <id> [--destroy]
```

## 选项/参数

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `--session` | 会话 ID（文档示例中为 UUID 字符串） | 要关闭的会话 ID |
| `--destroy` | 标志（flag） | 附加后连同编辑器窗口一并关闭 |

## 示例

```shell
lceda-pro session close --session 9aca2242-79bb-4e2b-9d03-754316927f96 --destroy
```

## 返回值说明

文档未提供本命令的返回值示例（所有命令遵循统一的 JSON 返回值结构，`value` 具体内容文档未展开）。

## 注意事项

- **TIP（官方原文）**：建议在脚本内将 `open` 创建的会话使用完毕后，统一执行 `session close --destroy` 关闭，以免窗口堆积。
- 本命令关闭的是「由本 CLI 打开」的会话（帮助原文：Close a session this CLI opened）。
- 官方完整脚本示例的最后一步即为本命令：`$L session close --session $S --destroy`。

---

# lceda-pro session abort

## 用途

强制结束一个会话（帮助原文：Force-kill a session (last resort)），属于最后手段。

## 语法

```shell
lceda-pro session abort
```

## 选项/参数

文档未说明（帮助中仅提供一句话描述；调用时所需的会话指定方式可执行 `lceda-pro session abort --help` 查看）。

## 示例

文档未提供本命令的运行示例与返回值 JSON。

## 返回值说明

文档未说明（所有命令遵循统一的 JSON 返回值结构，本命令的 `value` 具体内容文档未展开）。

## 注意事项

- 帮助文本明确将 `abort` 标注为「最后手段（last resort）」；常规的会话清理应优先使用 `session close`。
