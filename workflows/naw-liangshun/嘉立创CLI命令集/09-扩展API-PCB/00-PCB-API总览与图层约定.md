> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# PCB 扩展 API 总览与图层约定

## 定位与调用路径

PCB 侧扩展 API 属于 `PCB_` 前缀类族（官方定义为「PCB 图元」领域），通过 `lceda-pro invoke` 在编辑器会话内执行 JavaScript 调用，调用形式为 `eda.pcb_*`。标准调用模板：

```shell
lceda-pro invoke --session <SESSION_ID> --ext-uuid eda --code "$(cat step10_pcb.js)"
```

- `--ext-uuid eda`：以编辑器内置扩展的身份运行，可获得完整的外部交互权限（读写本地文件、访问系统接口等），推荐始终附加；
- 传入的代码被视为一个异步函数体，用 `return` 返回结果（序列化为 JSON 回传），可直接使用 `await`；
- `--timeout <ms>`：批量操作或自动布线等耗时任务应适当调大超时时间（默认 `60000`，最大 `1800000`）。

类名到调用路径的换算规则：`doc api --class-name <类>` 返回值中的 `callPath` 即该类在 `eda` 对象上的属性名（官方示例：`DMT_Project` → `eda.dmt_Project`）。源文档示例中直接确认的 PCB 调用路径有：`eda.pcb_Document`、`eda.pcb_PrimitivePolyline`、`eda.pcb_MathPolygon`、`eda.pcb_Drc`、`eda.pcb_ManufactureData`。

> 提示：PCB 各类的完整方法列表一律用 `lceda-pro doc api --class-name <类>` 查询；单个方法用 `lceda-pro doc api --class-name <类> --method-name <方法>` 查看完整签名与可运行示例代码。

## PCB_ 类清单

官方 `doc api` 前缀表对 `PCB_` 前缀的定义原文为：**PCB 图元（Component / Pad / Line / Via / Polyline / Pour / Drc / ManufactureData / Layer / Net）**。结合源文档其余章节出现的 PCB 类，整理如下（精确类名与完整方法列表以 `doc api` 查询结果为准）：

| 领域条目（前缀表原文） | 源文档中确认的类名 | 源文档中的用途记载 |
| --- | --- | --- |
| Component | `PCB_PrimitiveComponent` | PCB 图元（常用 API 表记「`create` 等」） |
| Pad | 源文档未直接展示类名 | doc api 前缀表列出的 PCB 图元领域 |
| Line | `PCB_PrimitiveLine` | PCB 图元（常用 API 表记「`create` 等」） |
| Via | 源文档未直接展示类名 | doc api 前缀表列出的 PCB 图元领域 |
| Polyline | `PCB_PrimitivePolyline` | 绘制板框折线（`create`） |
| Pour | 源文档未直接展示类名 | doc api 前缀表列出的 PCB 图元领域 |
| Drc | `PCB_Drc` | `check`：设计规则检查 |
| ManufactureData | `PCB_ManufactureData` | `getGerberFile` `get3DFile` 等制造数据导出 |
| Layer | 源文档未直接展示类名 | doc api 前缀表列出的 PCB 领域 |
| Net | `PCB_Net` | `getAllNetsName`：网络名复核 |
| Document | `PCB_Document` | `save` `importChanges` `autoLayout` `autoRouting` `zoomToBoardOutline` |
| MathPolygon | `PCB_MathPolygon`（由示例调用 `eda.pcb_MathPolygon.createPolygon(...)` 确认调用路径） | 构造多边形顶点数组，供画板框使用 |

## 单位与坐标约定

源文档「坐标系与单位」速查表中与 PCB 相关的约定：

| 约定 | 说明 |
| --- | --- |
| 单位 | PCB 单位为 **mil**（原理图侧为 10mil，两者勿混淆） |
| 图层 | `layerId` 为 `1` 表示顶层，`11` 表示板框层 |
| 角度 | API 使用逆时针为正 |

角度换算仅发生在直接编写 `.epcb2` 工程文件的场景：原理图文件内 `COMPONENT.rotation` 为 `(360 - API 角度) % 360`，而 **PCB 侧 `COMPONENT.angle` 与 API 角度同向**（无需换算）。通过扩展 API 操作时直接使用 API 角度即可。

## 图层 ID 与 EPCB_LayerId 枚举

图层 ID 通过枚举 `EPCB_LayerId` 查询与引用：

```shell
lceda-pro doc api --class-name EPCB_LayerId
```

返回 JSON（源文档原样，仅节选两项）：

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

- 顶层：`EPCB_LayerId.TOP = 1`；
- 板框层：`EPCB_LayerId.BOARD_OUTLINE = 11`。画板框（`pcb_PrimitivePolyline.create`）与手写 `.epcb2` 板框 `POLY` 记录均使用 `layerId: 11`；
- 源文档示例仅节选以上两个枚举值，完整取值列表以 `doc api --class-name EPCB_LayerId` 的查询结果为准。

## PCB 工作流概述

源文档给出的 PCB 自动化流程与原理图侧类似：**绘制板框 → 从原理图导入变更 → 自动布局 → 自动布线**，随后检查、导出与保存：

```text
打开 PCB        DMT_EditorControl.openDocument(pcbUuid)，等待约 2.5s
画板框          pcb_MathPolygon.createPolygon(...) + pcb_PrimitivePolyline.create('', 11, poly, 10, false)
导入变更        pcb_Document.importChanges()（相当于 GUI「设计 - 导入变更」），完成后等 5s
自动布局        pcb_Document.autoLayout()
自动布线        pcb_Document.autoRouting()（可指定网络）
DRC 检查        pcb_Drc.check(true, false, false)（确认连通性）
缩放与截图      pcb_Document.zoomToBoardOutline() + dmt_EditorControl.getCurrentRenderedAreaImage(tabId)
导出制造文件    pcb_ManufactureData.getGerberFile / get3DFile 等
保存            pcb_Document.save()
```

完整可运行的流程脚本 `step10_pcb.js` 与各步骤返回值样例见 [02-PCB_Document.md](02-PCB_Document.md)。

## 本目录文件导航

| 文件 | 内容 |
| --- | --- |
| [00-PCB-API总览与图层约定.md](00-PCB-API总览与图层约定.md) | 本文件：类清单、单位、图层与工作流概述 |
| [01-PCB_Primitive图元类.md](01-PCB_Primitive图元类.md) | 画板框：`PCB_PrimitivePolyline.create` + `PCB_MathPolygon.createPolygon`；其余图元类 |
| [02-PCB_Document.md](02-PCB_Document.md) | 导入变更、自动布局、自动布线、缩放至板框、保存 |
| [03-PCB_Drc与PCB_Net.md](03-PCB_Drc与PCB_Net.md) | PCB DRC 检查与网络名复核 |
| [04-PCB_ManufactureData.md](04-PCB_ManufactureData.md) | Gerber / 3D 等制造数据导出 |

## 注意事项

- 执行 `invoke` 时始终附加 `--ext-uuid eda`，以确保获得完整的权限。
- 路径统一使用正斜杠（`C:/Users/...`），写入前确认目标位于 `APP_PROJECT_DIR` 目录内；将导出产物写入 `projects\<工程名>\` 目录下是较为省事的做法。
- 修改完成后等待 5 至 10 秒再查询状态（DRC / 网表 / 渲染），以获取最终结果。
- `.eprj3` 是文件夹工程格式，与编辑器保持双向同步：编辑器保存后磁盘上的 `.epcb2` 文件立即更新；反之直接修改磁盘文件，编辑器也会很快重新读取。
- `DMT_Board`、`PCB_Drc`、`PCB_ManufactureData` 等类中还提供了网络类、差分对、等长组、铺铜、Gerber、坐标文件、IPC-2581、ODB++、交互式 BOM 导出等大量能力，可以通过 `doc api` 逐个查阅。
- 引脚坐标等图元状态不要自行推算，应通过 API 读回（原理图侧的对应做法是 `getAllPinsByPrimitiveId()`，PCB 侧同类需求按各类方法列表查询）。
