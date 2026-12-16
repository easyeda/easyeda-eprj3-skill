> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# lceda-pro doc api

`doc api` 子命令用于查询 `eda` 命名空间（编辑器静态 API），官方帮助描述：`api  Query the eda namespace (static editor API)`。本文件按渐进式披露的顺序收录其四种用法：列出全部类 → 查看类方法 → 查看方法完整签名 → 查看枚举。命令族定位与类名领域前缀表见 [00-doc命令族总览.md](00-doc命令族总览.md)。

# 命令名：doc api（列出全部类）

## 用途

不带选项执行 `doc api`，列出扩展 API 的全部类。该命令返回 `{ name, comment }` 形式的数组，类名以领域前缀分组（`DMT_` / `SCH_` / `PCB_` / `LIB_` / `SYS_` / `E*_`，完整前缀表见总览文件）。

## 语法

```shell
lceda-pro doc api
```

## 选项/参数

本用法不附加选项。官方文档未展示 `doc api` 的 `--help` 完整选项表。

| 选项 | 说明 |
| --- | --- |
| （无） | 列出全部类；可选项见下文三种用法 |

## 示例

```shell
lceda-pro doc api
```

源文档说明：该命令返回 `{ name, comment }` 形式的数组（文档未展示该命令的完整返回 JSON 样例）。

## 返回值说明

| 字段 | 说明 |
| --- | --- |
| `name` | 类名，以领域前缀分组 |
| `comment` | 类说明文字 |

最外层为统一 JSON 信封（`ok` / `value` / `logs` / `durationMs`），仅需判断最外层 `ok` 字段。

## 注意事项

- 扩展 API 拥有数百个类，`doc api` 是渐进式披露的第一级。
- `DMT_Board`、`PCB_Drc`、`PCB_ManufactureData` 等类中还提供了网络类、差分对、等长组、铺铜、Gerber、坐标文件、IPC-2581、ODB++、交互式 BOM 导出等大量能力，可以通过 `doc api` 逐个查阅。

# 命令名：doc api --class-name（查看类的方法）

## 用途

查看指定类的方法列表，以及该类在 `eda` 对象上的属性名（`callPath`）。这是渐进式披露的第二级：先列出全部类，再查看某个类的方法。

## 语法

```shell
lceda-pro doc api --class-name <类名>
```

## 选项/参数

| 选项 | 说明 |
| --- | --- |
| `--class-name <类名>` | 要查看的类名，如 `DMT_Project` |

## 示例

```shell
lceda-pro doc api --class-name DMT_Project
```

返回 JSON（源文档原样）：

```json
{
	"ok": true,
	"value": {
		"title": "文档树 / 工程管理类",
		"methods": [
			{ "name": "createProject", "comment": "创建工程" },
			{ "name": "openProject", "comment": "打开工程" },
			{ "name": "getCurrentProjectInfo", "comment": "获取当前工程的详细属性" }
		],
		"callPath": "dmt_Project"
	}
}
```

## 返回值说明

| 字段 | 说明 |
| --- | --- |
| `title` | 类的标题说明 |
| `methods` | 方法数组，每项含 `name`（方法名）与 `comment`（方法说明） |
| `callPath` | 该类在 `eda` 对象上的属性名 |

## 注意事项

- 返回值中的 `callPath` 即该类在 `eda` 对象上的属性名，因此 `DMT_Project` 类的方法调用形式为 `eda.dmt_Project.createProject(...)`。先查 `callPath` 再拼调用路径，可避免在脚本中写错属性名。

# 命令名：doc api --class-name --method-name（查看方法的完整签名）

## 用途

查看单个方法的完整签名，包括参数、返回值、是否异步与可运行示例代码。这是渐进式披露的第三级（最后一级）。

## 语法

```shell
lceda-pro doc api --class-name <类名> --method-name <方法名>
```

## 选项/参数

| 选项 | 说明 |
| --- | --- |
| `--class-name <类名>` | 类名，如 `DMT_Project` |
| `--method-name <方法名>` | 方法名，如 `createProject` |

## 示例

```shell
lceda-pro doc api --class-name DMT_Project --method-name createProject
```

返回 JSON（源文档原样）：

```json
{
	"ok": true,
	"value": {
		"title": "创建工程",
		"params": [
			{ "name": "projectFriendlyName", "type": "string", "description": "工程友好名称", "required": true },
			{ "name": "projectName", "type": "string", "description": "工程名称，不可重复，仅支持字母/数字/中划线", "required": false },
			{ "name": "teamUuid", "type": "string" },
			{ "name": "fileFormat", "type": "EDMT_ProjectFileFormat", "description": "工程文件格式，默认为 EPRJ3；仅在客户端半离线/全离线模式生效" }
		],
		"returns": { "type": "string | undefined", "description": "工程 UUID，如若为 undefined 则创建失败" },
		"isAsync": true,
		"example": "...(可直接运行的示例代码)..."
	}
}
```

## 返回值说明

| 字段 | 说明 |
| --- | --- |
| `title` | 方法的标题说明 |
| `params` | 参数数组，每项含 `name`（参数名）、`type`（类型）、`description`（说明）、`required`（是否必填） |
| `returns` | 返回值，含 `type`（类型）与 `description`（说明） |
| `isAsync` | 是否为异步方法（示例中 `DMT_Project.createProject` 为 `true`） |
| `example` | 可直接运行的示例代码 |

## 注意事项

- **每个方法均附带可直接运行的示例代码，这是了解方法用法的最高效途径。**
- `params` 中并非每个参数都带 `description` / `required` 字段：如示例中 `teamUuid` 仅有 `name` 与 `type` 两项，其含义文档未说明。
- 需要异步调用的方法在脚本中以 `await` 调用（如 `await eda.dmt_Project.createProject(...)`）。

# 命令名：doc api --class-name（查看枚举）

## 用途

查看枚举定义。枚举与类使用同一个 `--class-name` 选项查询，传入枚举名（以 `E` 开头，如 `EPCB_LayerId`）即返回枚举值列表。官方速查表将此用法记作「查看枚举：`lceda-pro doc api --class-name <E枚举>`」。

## 语法

```shell
lceda-pro doc api --class-name <E枚举名>
```

## 选项/参数

| 选项 | 说明 |
| --- | --- |
| `--class-name <E枚举名>` | 枚举名，如 `EPCB_LayerId` |

## 示例

```shell
lceda-pro doc api --class-name EPCB_LayerId
```

返回 JSON（源文档原样）：

```json
{
	"ok": true,
	"value": {
		"name": "EPCB_LayerId",
		"comment": "图层 ID",
		"values": [
			{ "name": "TOP", "value": 1, "description": "顶层" },
			{ "name": "BOARD_OUTLINE", "value": 11, "description": "板框层" }
		]
	}
}
```

## 返回值说明

| 字段 | 说明 |
| --- | --- |
| `name` | 枚举名 |
| `comment` | 枚举说明（如「图层 ID」） |
| `values` | 枚举值数组，每项含 `name`（值名）、`value`（数值）、`description`（说明） |

## 注意事项

- 查询类时返回 `methods` + `callPath`，查询枚举时返回 `values`，二者均通过 `--class-name` 指定名称。
- 枚举值可直接在脚本中引用，例如板框层 `EPCB_LayerId.BOARD_OUTLINE = 11`、顶层为 `1`（PCB 侧 `layerId` 为 `1` 表示顶层、`11` 表示板框层）。
