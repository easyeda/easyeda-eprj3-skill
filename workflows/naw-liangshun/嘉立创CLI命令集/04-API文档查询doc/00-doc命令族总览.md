> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# doc/ 命令族总览

## 定位

`doc/` 是嘉立创 EDA 专业版命令行客户端（`lceda-pro`）内置的子命令族，官方帮助输出中对它的定位是**查询编辑器 API 参考**：

```text
doc/              Query the editor API reference (eda / external / format)
    api             Query the eda namespace (static editor API)
    external        Query the external namespace (extension-injected API)
    format          Query the format namespace (design format reference)
```

即 `doc/` 命令族覆盖三个命名空间：

| 子命令 | 官方帮助描述 | 含义 |
| --- | --- | --- |
| `doc api` | Query the eda namespace (static editor API) | 查询 `eda` 命名空间（编辑器静态 API） |
| `doc external` | Query the external namespace (extension-injected API) | 查询 `external` 命名空间（扩展注入的 API） |
| `doc format` | Query the format namespace (design format reference) | 查询 `format` 命名空间（设计文件格式规范） |

「查询扩展 API 参考文档与设计文件格式规范」是命令行客户端提供的基本能力之一（命令行客户端的其他能力为：打开、新建工程并在多个编辑器窗口（会话）之间管理；在编辑器内执行 JavaScript 代码从而调用任意扩展 API；以统一的 JSON 格式返回执行结果；以 MCP 服务器模式运行）。

## 渐进式披露的组织方式

扩展 API 拥有数百个类，其文档采用**渐进式披露**的方式组织：先列出全部类，再查看某个类的方法，最后查看单个方法的完整签名。对应到命令即三级查询：

1. `lceda-pro doc api` —— 列出全部类，返回 `{ name, comment }` 形式的数组；
2. `lceda-pro doc api --class-name <类名>` —— 查看某个类的方法列表，以及该类在 `eda` 对象上的属性名（`callPath`）；
3. `lceda-pro doc api --class-name <类名> --method-name <方法名>` —— 查看单个方法的完整签名（参数、返回值、是否异步、可运行示例代码）。

设计文件格式规范（`.esch2` / `.epcb2` / `.epan2` 各类记录的字段定义）则通过 `doc format` 子命令查询，服务于直接编写 `.eprj3` 工程文件的工作流。

## 类名领域前缀表

`doc api` 返回的类名以领域前缀分组。六个前缀各自的领域如下（照源文档抄录）：

| 前缀 | 领域 |
| --- | --- |
| `DMT_` | 文档树 / 工程 / 板 / 原理图 / PCB / 编辑器控制 |
| `SCH_` | 原理图图元（Component / Wire / Pin / Text / Drc / Netlist / ManufactureData） |
| `PCB_` | PCB 图元（Component / Pad / Line / Via / Polyline / Pour / Drc / ManufactureData / Layer / Net） |
| `LIB_` | 器件库（Device / Symbol / Footprint / Classification） |
| `SYS_` | 系统（FileSystem / Dialog / Window / Setting / Environment / MessageBus） |
| `E*_` | 枚举 |

## 命令一览

官方速查表中与 `doc/` 命令族相关的条目：

| 目的 | 命令 |
| --- | --- |
| 列出类 | `lceda-pro doc api` |
| 列出方法 | `lceda-pro doc api --class-name <类>` |
| 查看方法 | `lceda-pro doc api --class-name <类> --method-name <方法>` |
| 查看枚举 | `lceda-pro doc api --class-name <E枚举>` |
| 查看格式 | `lceda-pro doc format [--class-name <类型>]` |

`doc external` 未在速查表中单独列出，其帮助描述见上文「三个命名空间」表。

## 查看子命令帮助与模糊搜索

- 任意命令均可通过 `--help` 查看其用法；官方文档给出的示例中包括 `lceda-pro doc api --help`（`doc api --help` 的输出内容文档未展示）。
- 不确定命令名称时，可使用 `--search` 模糊搜索；文档说明搜索关键词为英文词汇，如 `session` `invoke` `doc` `permission` `BoardOutline` 等。

## 返回值结构

`doc/` 命令族遵循命令行客户端的统一 JSON 返回结构（与所有 CLI 命令一致）：

```json
{
	"ok": true,
	"value": {},
	"logs": [],
	"durationMs": 12
}
```

当执行失败时，返回结构如下：

```json
{
	"ok": false,
	"error": {
		"code": "EXECUTION_ERROR",
		"message": "..."
	}
}
```

在脚本内处理返回值时，仅需判断最外层的 `ok` 字段即可。

## 注意事项

- 命令行客户端内置于嘉立创 EDA 专业版客户端中（版本 V4.1.60 及以上），无需单独安装。大陆版可执行文件为 `lceda-pro`，国际版为 `easyeda-pro`（For-AI 文档示例以 `easyeda-pro` 演示，大陆版替换为 `lceda-pro` 即可）。
- 命令行客户端要求使用客户端版本的嘉立创 EDA 专业版，浏览器 / 在线版本不支持会话与桥接功能。
- 本命令族各分册：
  - [01-doc-api.md](01-doc-api.md) —— `eda` 命名空间：列出全部类 / 查看类方法 / 查看方法完整签名 / 查看枚举；
  - [02-doc-external.md](02-doc-external.md) —— `external` 命名空间（扩展注入的 API）；
  - [03-doc-format.md](03-doc-format.md) —— `format` 命名空间（设计文件格式规范）。
