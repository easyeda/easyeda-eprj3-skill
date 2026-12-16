> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# DMT_Project（文档树 / 工程管理类）

## 定位与调用路径

- 类名 `DMT_Project`，`doc api` 查询结果中的 title 为「文档树 / 工程管理类」。
- 通过 `lceda-pro doc api --class-name DMT_Project` 查询该类时，返回值中的 `callPath` 字段为 `dmt_Project`，即该类在 `eda` 对象上的属性名，因此方法调用形式为 `eda.dmt_Project.xxx(...)`。
- 调用环境：通过 `lceda-pro invoke --session <会话ID> --ext-uuid eda --code "<JS代码>"` 在编辑器会话内执行 JavaScript；`--ext-uuid eda` 用于以编辑器内置扩展身份运行，获得完整的外部交互权限。
- 完整方法列表请用 `lceda-pro doc api --class-name DMT_Project` 查询；官方文档说明每个方法均附带可直接运行的示例代码，这是了解方法用法的最高效途径。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| createProject | 创建工程 | 是（`doc api` 签名示例 + 官方工作流完整示例） |
| openProject | 打开工程 | 是（工作流示例中紧跟 createProject 调用） |
| getCurrentProjectInfo | 获取当前工程的详细属性 | 是（工作流示例） |
| getAllProjectsUuid | 获取全部工程 UUID 列表（源文档未单独给出文字注释，示例中以 `.length` 统计数量） | 是（probe.js 探测脚本） |

## 关键方法详解

### createProject — 创建工程

**签名**（摘自 `lceda-pro doc api --class-name DMT_Project --method-name createProject` 返回的 JSON，`isAsync: true`）：

| 参数 | 类型 | 说明 | required |
| --- | --- | --- | --- |
| projectFriendlyName | string | 工程友好名称 | true |
| projectName | string | 工程名称，不可重复，仅支持字母/数字/中划线 | false |
| teamUuid | string | （源文档该行未附 description） | — |
| fileFormat | EDMT_ProjectFileFormat | 工程文件格式，默认为 EPRJ3；仅在客户端半离线/全离线模式生效 | — |

**返回值**：`string | undefined` —— 工程 UUID，如若为 undefined 则创建失败。

> 官方工作流示例按位置传入 7 个参数：友好名、工程名、团队、文件夹、描述、协作模式、文件格式。其中第 4–6 个参数（文件夹 / 描述 / 协作模式）在上述签名摘录中未列出，参数含义以示例内注释为准。

**示例代码摘抄**（官方工作流 step1_create_proj.js）：

```javascript
// step1_create_proj.js
const uuid = await eda.dmt_Project.createProject(
	'MyBoard', // 友好名称
	'my-board', // 工程名（字母 / 数字 / 中划线）
	undefined, // 团队，留空为个人
	undefined, // 文件夹，留空为根目录
	'教程示例工程', // 描述
	undefined, // 协作模式
	EDMT_ProjectFileFormat.EPRJ3 // 文件夹工程格式
);
await eda.dmt_Project.openProject(uuid);
await new Promise((r) => setTimeout(r, 3000));
```

**执行命令**：

```shell
lceda-pro invoke --session $S --ext-uuid eda --code "$(cat step1_create_proj.js)"
```

### openProject — 打开工程

- 源文档未展示该方法的完整签名；工作流示例中以 `await eda.dmt_Project.openProject(uuid);` 调用，参数为 createProject 返回的工程 UUID。
- 返回值：文档未说明。

### getCurrentProjectInfo — 获取当前工程的详细属性

**示例代码摘抄**（官方工作流）：

```javascript
const p = await eda.dmt_Project.getCurrentProjectInfo();
return {
	uuid: p.uuid,
	board: p.data[0].name,
	schematic: p.data[0].schematic.name,
	page: p.data[0].schematic.page[0].uuid,
	pcb: p.data[0].pcb.uuid
};
```

**返回值结构**（依据上述官方示例的取值路径；示例运行结果一并给出）：

| 取值路径 | 示例结果 | 示例键名含义 |
| --- | --- | --- |
| `p.uuid` | `"5d3ca5e2…"` | 工程 uuid |
| `p.data[0].name` | `"Board1"` | board |
| `p.data[0].schematic.name` | `"Schematic1"` | schematic 名称 |
| `p.data[0].schematic.page[0].uuid` | `"429e4af1f4a665c3"` | page（图页）uuid |
| `p.data[0].pcb.uuid` | `"509258b8ebfffb42"` | pcb uuid |

### getAllProjectsUuid — 获取全部工程 UUID

**示例代码摘抄**（probe.js 探测脚本）：

```javascript
const out = {};
out.projectCount = (await eda.dmt_Project.getAllProjectsUuid()).length;
return out;
```

返回值为列表（示例中以 `.length` 统计工程数量）；其余说明文档未给出。

## 创建后的磁盘文件结构

以 EPRJ3 文件夹工程格式创建工程后，磁盘上出现以下文件：

```
projects/MyBoard/
├── MyBoard.eprj3
├── sch/Schematic1/P1.esch2
├── sch/Schematic1/Schematic1.ecfg
├── pcb/PCB1.epcb2
└── panel/Panel1.epan2
```

## EDMT_ProjectFileFormat 枚举

- createProject 的第 7 个参数（签名中的 `fileFormat`）类型为 `EDMT_ProjectFileFormat`：工程文件格式，默认为 EPRJ3；**仅在客户端半离线/全离线模式生效**。
- 源文档中出现的取值为 `EDMT_ProjectFileFormat.EPRJ3` —— 文件夹工程格式。
- `.eprj3` 是文件夹化工程格式，与编辑器保持双向同步：编辑器保存后磁盘上的 `.esch2` / `.epcb2` 文件会立即更新；反之，直接修改磁盘上的文件，编辑器也会很快重新读取。
- 枚举完整取值可通过 `lceda-pro doc api --class-name EDMT_ProjectFileFormat` 查询（查看枚举的通用方式见官方文档 `doc api --class-name <E枚举>`）。

## 注意事项

- 官方工作流的顺序是 `createProject()` → `openProject(uuid)` → 等待 3000ms → 再调用 `getCurrentProjectInfo()` 查询工程结构。
- 修改类操作完成后建议等待 5–10 秒再查询状态（DRC / 网表 / 渲染），以获取最终结果。
- `projectName` 不可重复，仅支持字母 / 数字 / 中划线（示例为 `my-board`）；官方 For-AI 文档要求：工程友好名称、工程名称、描述等需要用户决策的值应向用户确认，不要自行编造。
- 也可不经 API 直接用 CLI 打开已有工程：`lceda-pro open --path "C:\Users\username\Documents\LCEDA-Pro\projects\MyBoard\MyBoard.eprj3"`（`.eprj3` 文件夹工程会自动双向同步）。
- 完整方法列表用 `lceda-pro doc api --class-name DMT_Project` 查询；每个方法附带可运行示例。
