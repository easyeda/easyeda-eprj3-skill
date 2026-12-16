# PCB 全流程实战

> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

PCB 侧的流程与原理图类似：**绘制板框 → 从原理图导入变更 → 自动布局 → 自动布线**。本文基于 [00-原理图全流程实战](00-原理图全流程实战.md) 中创建的 `MyBoard` 工程（PCB uuid 为 `509258b8ebfffb42`）。

## 1. 完整脚本（step10_pcb.js）

```javascript
// step10_pcb.js
const pcbUuid = '509258b8ebfffb42';

// 1. 打开 PCB
await eda.dmt_EditorControl.openDocument(pcbUuid);
await new Promise((r) => setTimeout(r, 2500));

// 2. 绘制板框：板框层 EPCB_LayerId.BOARD_OUTLINE = 11
//    使用折线图元配合显式顶点，最不容易出错
const poly = eda.pcb_MathPolygon.createPolygon([40, -340, 'L', 400, -340, 400, -120, 40, -120, 40, -340]);
const outline = await eda.pcb_PrimitivePolyline.create('', 11, poly, 10, false);

// 3. 从原理图导入变更（相当于 GUI 内的「设计 - 导入变更」）
await eda.pcb_Document.importChanges();
await new Promise((r) => setTimeout(r, 5000));

// 4. 自动布局
const layout = await eda.pcb_Document.autoLayout();

// 5. 自动布线
const route = await eda.pcb_Document.autoRouting();

// 6. 缩放至板框并截图
await eda.pcb_Document.zoomToBoardOutline();
const tabId = '509258b8ebfffb42@<项目uuid>';
const img = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId);
await eda.sys_FileSystem.saveFileToFileSystem(DIR + 'pcb.png', img, undefined, true);

await eda.pcb_Document.save();
return { outline: outline.getState_PrimitiveId(), layout, route, imgSize: img.size };
```

## 2. 关键返回值

```json
{
	"ok": true,
	"value": {
		"outline": "24275a39b9fc526f",
		"layout": {
			"success": true,
			"totalComponentsCount": 4,
			"successComponentsCount": 4,
			"failedComponents": [],
			"duration": 974
		},
		"route": {
			"success": true,
			"totalNetsCount": 3,
			"successNetsCount": 3,
			"failedNets": [],
			"duration": 1405
		},
		"imgSize": 124914
	}
}
```

返回结构说明：

- **layout（`autoLayout()`）**：`success`、`totalComponentsCount`（总器件数）、`successComponentsCount`（成功布局数）、`failedComponents`（失败列表）、`duration`（耗时）；
- **route（`autoRouting()`）**：`success`、`totalNetsCount`（总网络数）、`successNetsCount`（成功布线数）、`failedNets`（失败列表）、`duration`（耗时）。

## 3. 各步骤要点

| 步骤 | API | 说明 |
| --- | --- | --- |
| 打开 PCB | `dmt_EditorControl.openDocument(pcbUuid)` | 打开后等待约 2.5 s |
| 画板框 | `pcb_MathPolygon.createPolygon([...])` + `pcb_PrimitivePolyline.create('', 11, poly, 10, false)` | `layerId 11` 为板框层（`EPCB_LayerId.BOARD_OUTLINE`）；单位为 mil；使用折线图元配合显式顶点最不容易出错 |
| 导入变更 | `pcb_Document.importChanges()` | 相当于 GUI 内的「设计 - 导入变更」，之后等待 5 s |
| 自动布局 | `pcb_Document.autoLayout()` | — |
| 自动布线 | `pcb_Document.autoRouting()` | 见下节指定网络参数 |
| 缩放至板框 | `pcb_Document.zoomToBoardOutline()` | 截图前先缩放，`getCurrentRenderedAreaImage(tabId)` 的 `tabId` 形如 `'<PCB uuid>@<项目uuid>'` |
| 保存 | `pcb_Document.save()` | `.eprj3` 双向同步，保存后磁盘 `.epcb2` 立即更新 |

`EPCB_LayerId` 枚举可通过 `doc api` 查询（`lceda-pro doc api --class-name EPCB_LayerId`），其中 `TOP = 1`（顶层）、`BOARD_OUTLINE = 11`（板框层）。

## 4. 指定网络布线

`PCB_Document.autoRouting()` 支持通过参数指定需要布线的网络：

```javascript
await eda.pcb_Document.autoRouting({ RoutingNets: ['VCC'], optimization: 1 });
```

批量操作或自动布线等耗时任务应适当调大 `--timeout`（单次调用默认 `60000` ms，最大 `1800000` ms）。

## 5. 布线后确认连通（PCB_Drc.check）

布线完成后，可以执行 `PCB_Drc.check()` 确认连通性：

```javascript
const passed = await eda.pcb_Drc.check(true, false, false); // true 表示全部通过
```

`PCB_Drc.check()` 除几何规则外，还会执行**原理图与 PCB 之间的网表比对**——只要保证 PCB 上的器件与焊盘网络和原理图一致，比对即可通过。

## 6. 更多能力

`DMT_Board`、`PCB_Drc`、`PCB_ManufactureData` 等类中还提供了**网络类、差分对、等长组、铺铜、Gerber、坐标文件、IPC-2581、ODB++、交互式 BOM 导出**等大量能力，可以通过 `doc api` 逐个查阅：

```shell
lceda-pro doc api --class-name DMT_Board
lceda-pro doc api --class-name PCB_Drc
lceda-pro doc api --class-name PCB_ManufactureData
```

## 7. 相关文档

- 前置原理图流程：[00-原理图全流程实战](00-原理图全流程实战.md)
- 直接编写 `.epcb2` 文件：[03-epcb2编写](../11-工程文件格式eprj3/03-epcb2编写.md)
- 命令与 API 速查：[02-速查表与最佳实践](02-速查表与最佳实践.md)
