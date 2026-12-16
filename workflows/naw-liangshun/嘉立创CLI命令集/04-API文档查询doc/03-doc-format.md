> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# 命令名：lceda-pro doc format

## 用途

查询 `format` 命名空间（设计文件格式规范），官方帮助描述：`format  Query the format namespace (design format reference)`。「查询扩展 API 参考文档与设计文件格式规范」是命令行客户端的基本能力之一。

`doc format` 用于查询各类设计文件记录的字段定义，服务于直接编写 `.eprj3` 工程文件的工作流（`.esch2` / `.epcb2` / `.epan2` 文件均采用统一的逐行 JSON 记录格式）。

## 语法

```shell
lceda-pro doc format
lceda-pro doc format --class-name <类型>
```

官方速查表记作：`lceda-pro doc format [--class-name <类型>]`（`--class-name` 为可选）。

## 选项/参数

| 选项 | 说明 |
| --- | --- |
| `--class-name <类型>` | 可选。要查询的类型名，官方示例：`TMSchComponent`、`TSchAttr`、`TWire`、`TSchLine` |

官方文档未展示 `doc format` 的 `--help` 完整选项表。

## 示例

官方文档在「查询格式规范」一节给出的调用形式（源文档原样）：

```shell
lceda-pro doc format
lceda-pro doc format --class-name TMSchComponent
lceda-pro doc format --class-name TSchAttr
lceda-pro doc format --class-name TWire
lceda-pro doc format --class-name TSchLine
```

不带 `--class-name` 执行时的返回内容，源文档未展示。

## 返回值说明

不带 `--class-name` 时的返回值文档未说明。`doc format` 遵循命令行客户端的统一 JSON 返回信封（`ok` / `value` / `logs` / `durationMs`），处理时仅需判断最外层 `ok` 字段。带 `--class-name` 时的返回结构见下一条命令。

## 注意事项

- 设计文件格式规范的查询与直接编写 `.eprj3` 工程文件（含 `.esch2` / `.epcb2` / `.epan2`）配套使用；编写文件前建议先通过 `doc format` 逐字段阅读相关类型（见下文官方 TIP）。
- `.eprj3` 工程文件结构、记录格式（外壳 `||` 载荷、行尾 `|` + `LF`）与书写规则属于「直接生成工程文件」工作流的内容，本文件不展开。

# 命令名：lceda-pro doc format --class-name（查询指定类型的字段定义）

## 用途

查询设计文件中指定类型的字段定义（`fields`），即该类型对应的记录载荷包含哪些字段、字段类型与是否必填。

## 语法

```shell
lceda-pro doc format --class-name <类型>
```

## 选项/参数

| 选项 | 说明 |
| --- | --- |
| `--class-name <类型>` | 类型名。官方示例：`TMSchComponent`、`TSchAttr`、`TWire`、`TSchLine`；常用类型对照表见下文「返回值说明」 |

## 示例

```shell
lceda-pro doc format --class-name TMSchComponent
```

返回 JSON（源文档原样，`TMSchComponent` 的完整字段定义）：

```json
{
	"ok": true,
	"value": {
		"name": "TMSchComponent",
		"comment": "元件（COMPONENT 图元的线格式）",
		"fields": [
			{ "name": "partId", "type": "TPartId", "required": true },
			{ "name": "x", "type": "number", "required": true },
			{ "name": "y", "type": "number", "required": true },
			{ "name": "rotation", "type": "number", "required": true },
			{ "name": "isMirror", "type": "boolean", "required": true },
			{
				"name": "attrs",
				"type": "{ DeviceName: string; Devices: string; FootprintName: string; Footprints: string; SymbolName: string; Symbols: string }",
				"required": true
			},
			{ "name": "zIndex", "type": "null | number", "required": true }
		]
	}
}
```

## 返回值说明

| 字段 | 说明 |
| --- | --- |
| `name` | 类型名（如 `TMSchComponent`） |
| `comment` | 类型说明（如「元件（COMPONENT 图元的线格式）」） |
| `fields` | 字段定义数组，每项含 `name`（字段名）、`type`（字段类型）、`required`（是否必填） |

编写设计文件时的常用类型对照表（照源文档抄录）：

| 需要编写的内容 | 对应类型 |
| --- | --- |
| 原理图器件实例 | `TMSchComponent` |
| 原理图属性（位号 / 值 / 网络名等） | `TSchAttr` |
| 原理图导线组 / 单线段 | `TWire` / `TSchLine` |
| PCB 器件实例 | `TMPcbComponent` |
| PCB 属性 | `TPcbAttr` |
| PCB 焊盘网络映射 | `TPadNetWire` |
| PCB 走线 / 板框折线 | `TPcbLine` / `TPcbPoly` + `TPcbBoard` |
| 图元 id 的各种形态 | `TElementId` / `TSingletonElementId` / `TKeyedElementId` / `TCompositeElementId` |
| PART id | `TPartId` |

## 注意事项

官方 TIP（原文）：**`doc format` 的字段说明较为详尽，写文件前建议逐字段阅读，这比从真机样本反推更为准确。**

- 官方实践建议中同样强调：编写文件前先通过 `doc format` 逐字段阅读相关类型。
- 对照表中的类型均可作为 `--class-name` 的取值传入 `doc format` 查询其字段定义。
