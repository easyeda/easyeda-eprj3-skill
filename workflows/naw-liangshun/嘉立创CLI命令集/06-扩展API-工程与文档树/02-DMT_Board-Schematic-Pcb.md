> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# DMT_Board（板）

## 定位与调用路径

- 官方「常用 API」速查表原文将 `DMT_Board`、`DMT_Schematic`、`DMT_Pcb` 三个类与 `createBoard`、`createSchematic`、`getAllBoardsInfo` 三个方法并列归入「板 / 图」领域的一行中，**未逐一标注方法与类的归属**。本手册按「DMT_Board → createBoard / getAllBoardsInfo，DMT_Schematic → createSchematic」的惯例归类，确切归属请以 `doc api` 查询结果为准。
- `DMT_` 前缀的领域说明为「文档树 / 工程 / 板 / 原理图 / PCB / 编辑器控制」。
- 源文档未展示该类的 `callPath` 字段。查询方式：`lceda-pro doc api --class-name DMT_Board`，返回值中的 `callPath` 即该类在 `eda` 对象上的属性名（参照 DMT_Project 的查询结果：callPath 为 `dmt_Project`，调用形式 `eda.dmt_Project.xxx()`）。
- 完整方法列表请用 `lceda-pro doc api --class-name DMT_Board` 查询；每个方法均附带可直接运行的示例代码。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| createBoard | 创建板（源文档仅在速查表提及方法名） | 否 |
| getAllBoardsInfo | 获取板信息（源文档仅在速查表提及方法名，详细语义文档未说明） | 否 |

## 关键方法详解

源文档未出现这两个方法的签名、参数、示例代码与返回值——它们仅在「常用 API」速查表以方法名形式被提及。使用前请先查询完整签名（每个方法均附带可直接运行的示例代码）：

```shell
lceda-pro doc api --class-name DMT_Board --method-name createBoard
lceda-pro doc api --class-name DMT_Board --method-name getAllBoardsInfo
```

## 注意事项

- 官方文档提示：`DMT_Board`、`PCB_Drc`、`PCB_ManufactureData` 等类中还提供了网络类、差分对、等长组、铺铜、Gerber、坐标文件、IPC-2581、ODB++、交互式 BOM 导出等大量能力，可以通过 `doc api` 逐个查阅。
- 完整方法列表用 `lceda-pro doc api --class-name DMT_Board` 查询。

---

# DMT_Schematic（原理图）

## 定位与调用路径

- 与 DMT_Board 同属速查表「板 / 图」领域一行；源文档未展示该类的 `callPath` 字段，请用 `lceda-pro doc api --class-name DMT_Schematic` 查询。
- 完整方法列表请用 `lceda-pro doc api --class-name DMT_Schematic` 查询；每个方法均附带可直接运行的示例代码。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| createSchematic | 创建原理图（源文档仅在速查表提及方法名，且未逐一标注其类归属） | 否 |

## 关键方法详解

源文档未出现该方法的签名、参数、示例代码与返回值。使用前请先查询：

```shell
lceda-pro doc api --class-name DMT_Schematic --method-name createSchematic
```

## 注意事项

- 完整方法列表用 `lceda-pro doc api --class-name DMT_Schematic` 查询；每个方法附带可运行示例。

---

# DMT_Pcb（PCB）

## 定位与调用路径

- 与 DMT_Board 同属速查表「板 / 图」领域一行；源文档未展示该类的 `callPath` 字段，也未单独列出该类的方法名。
- 完整方法列表请用 `lceda-pro doc api --class-name DMT_Pcb` 查询；每个方法均附带可直接运行的示例代码。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| （源文档未单独列出 DMT_Pcb 的方法名） | — | — |

## 关键方法详解

源文档未出现 DMT_Pcb 的任何方法。请用 `lceda-pro doc api --class-name DMT_Pcb` 查询该类的完整方法列表与各方法的可运行示例。

## 注意事项

- PCB 侧的常用操作（保存、导入变更、自动布局、自动布线、板框缩放、DRC、制造数据导出等）在源文档中通过 `PCB_Document`、`PCB_Primitive*`、`PCB_Drc`、`PCB_ManufactureData` 等类实现，详见本仓库「09-扩展API-PCB」目录。
- 完整方法列表用 `lceda-pro doc api --class-name DMT_Pcb` 查询；每个方法附带可运行示例。
