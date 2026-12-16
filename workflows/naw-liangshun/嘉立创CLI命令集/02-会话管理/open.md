> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# lceda-pro open

## 用途

打开一个工程并返回其会话 ID。`.eprj3` 文件夹工程与编辑器保持双向同步（磁盘修改自动重新加载，编辑器保存自动落盘）；不带 `--path` 时打开一个空白编辑器（bare editor，可见窗口；配合 `--headless` 则为隐藏渲染）。

## 语法

```shell
lceda-pro open [--path <undefined>] [--headless <boolean>]
```

（`Usage` 中的 `<undefined>` 为帮助原文的占位写法，表示该参数需要调用者自行传入。）

## 选项/参数

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `--path` | string | 工程文件路径（支持 `.eprj` / `.eprj2` / `.eprj3` / `.elib`）；省略时打开一个空白编辑器 |
| `--headless` | boolean | 不显示可见窗口打开（隐藏渲染）；默认打开 GUI 窗口 |

## 示例

打开一个新的编辑器窗口，并返回其会话 ID：

```shell
lceda-pro open
```

```json
{
	"ok": true,
	"value": {
		"sessionId": "9aca2242-79bb-4e2b-9d03-754316927f96",
		"renderId": 1,
		"path": "",
		"headless": false
	},
	"logs": [],
	"durationMs": 1381
}
```

指定工程路径打开（`.eprj3` 文件夹工程会自动双向同步）：

```shell
# 打开指定工程（.eprj3 文件夹工程会自动双向同步）
lceda-pro open --path "C:\Users\username\Documents\LCEDA-Pro\projects\MyBoard\MyBoard.eprj3"
```

以隐藏窗口方式打开：

```shell
# 隐藏窗口（无 GUI 渲染）
lceda-pro open --headless true
```

在工作流中保存会话 ID 供后续命令使用：

```shell
lceda-pro open
export S=9aca2242-79bb-4e2b-9d03-754316927f96
```

在脚本中从返回 JSON 里提取会话 ID：

```bash
S=$($L open | python -c "import sys,json;print(json.load(sys.stdin)['value']['sessionId'])")
```

## 返回值说明

| 字段 | 说明 |
| --- | --- |
| `value.sessionId` | 新会话的会话 ID，后续所有需要会话的命令（如 `invoke`、`session close`）都要用到 |
| `value.renderId` | 渲染窗口编号（示例中为 1） |
| `value.path` | 打开的工程路径；未指定 `--path` 时为空字符串 |
| `value.headless` | 是否以隐藏窗口方式打开 |

## 注意事项

- 一个编辑器窗口对应一个会话；每次执行 `open` 都会新开一个编辑器窗口并获得新的会话 ID。
- `.eprj3` 是文件夹工程格式，与编辑器之间保持双向同步：编辑器保存后磁盘上的 `.esch2` / `.epcb2` 文件会立即更新；反之，直接修改磁盘上的文件，编辑器也会很快重新读取。
- 建议在脚本内将 `open` 创建的会话使用完毕后，统一执行 `session close --destroy` 关闭，以免窗口堆积。
- 执行后检查返回值最外层的 `ok` 字段，并将关键返回值保存为 JSON 留档。
- 工程相关路径写入前请确认目标位于 `APP_PROJECT_DIR` 目录内（见 [总览与快速上手](../01-CLI基础与全局/00-总览与快速上手.md)）。
