> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# PCB_Document（PCB 文档类）

## 定位与调用路径

`PCB_Document` 是 PCB 文档操作类，承载 PCB 自动化流程的核心动作：导入变更、自动布局、自动布线、缩放至板框与保存。调用路径为 `eda.pcb_Document`（源文档 `step10_pcb.js` 示例确认）。

所有调用通过 `lceda-pro invoke` 在会话内执行：

```shell
lceda-pro invoke --session <SESSION_ID> --ext-uuid eda --code "$(cat step10_pcb.js)"
```

> 提示：完整方法列表用 `lceda-pro doc api --class-name PCB_Document` 查询；单个方法用 `lceda-pro doc api --class-name PCB_Document --method-name <方法>` 查看完整签名与可运行示例。

## 方法速查表

| 方法 | 源文档中的用途 | 参数（按源文档示例） |
| --- | --- | --- |
| `importChanges` | 从原理图导入变更（相当于 GUI 内的「设计 - 导入变更」） | 无参调用 |
| `autoLayout` | 自动布局 | 无参调用 |
| `autoRouting` | 自动布线；支持通过参数指定需要布线的网络 | 无参，或 `{ RoutingNets: ['VCC'], optimization: 1 }` |
| `zoomToBoardOutline` | 缩放至板框 | 无参调用 |
| `save` | 保存 PCB 文档 | 无参调用 |

其余方法源文档未提及，以 `doc api` 查询结果为准。

## 关键方法详解

### 前置步骤：打开 PCB 文档（DMT_EditorControl.openDocument）

打开 PCB 本身属于 `DMT_EditorControl` 类（调用路径 `eda.dmt_EditorControl`）。打开后需等待约 2.5 秒再继续操作（源文档示例 `setTimeout(r, 2500)`）：

```javascript
const pcbUuid = '509258b8ebfffb42';

// 1. 打开 PCB
await eda.dmt_EditorControl.openDocument(pcbUuid);
await new Promise((r) => setTimeout(r, 2500));
```

### importChanges（导入变更）

```javascript
// 3. 从原理图导入变更（相当于 GUI 内的「设计 - 导入变更」）
await eda.pcb_Document.importChanges();
await new Promise((r) => setTimeout(r, 5000));
```

- 完成后等待 5 秒（源文档示例）再进行后续布局、布线操作；
- 返回值：源文档未展示（示例未接收返回值）。

### autoLayout（自动布局）

```javascript
// 4. 自动布局
const layout = await eda.pcb_Document.autoLayout();
```

返回值（源文档 `step10_pcb.js` 返回样例）：

```json
{
	"success": true,
	"totalComponentsCount": 4,
	"successComponentsCount": 4,
	"failedComponents": [],
	"duration": 974
}
```

| 字段 | 说明 |
| --- | --- |
| `success` | 是否成功 |
| `totalComponentsCount` | 器件总数（示例 4） |
| `successComponentsCount` | 布局成功数（示例 4） |
| `failedComponents` | 失败器件列表（示例为空数组） |
| `duration` | 耗时（单位文档未说明；示例值 974） |

### autoRouting（自动布线）

```javascript
// 5. 自动布线
const route = await eda.pcb_Document.autoRouting();
```

返回值（源文档 `step10_pcb.js` 返回样例）：

```json
{
	"success": true,
	"totalNetsCount": 3,
	"successNetsCount": 3,
	"failedNets": [],
	"duration": 1405
}
```

| 字段 | 说明 |
| --- | --- |
| `success` | 是否成功 |
| `totalNetsCount` | 网络总数（示例 3） |
| `successNetsCount` | 布线成功网络数（示例 3） |
| `failedNets` | 失败网络列表（示例为空数组） |
| `duration` | 耗时（单位文档未说明；示例值 1405） |

支持通过参数指定需要布线的网络（源文档原文示例）：

```javascript
await eda.pcb_Document.autoRouting({ RoutingNets: ['VCC'], optimization: 1 });
```

- `RoutingNets`：指定需要布线的网络名数组；
- `optimization: 1`：取值含义文档未说明，示例传 `1`；
- 自动布线属耗时任务，应适当调大 `invoke` 的 `--timeout`（默认 `60000`，最大 `1800000`）。

### zoomToBoardOutline（缩放至板框）

```javascript
// 6. 缩放至板框并截图
await eda.pcb_Document.zoomToBoardOutline();
```

与 `DMT_EditorControl.getCurrentRenderedAreaImage(tabId)` 配合可实现「缩放至板框 + 截图」：

```javascript
const tabId = '509258b8ebfffb42@<项目uuid>';
const img = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId);
await eda.sys_FileSystem.saveFileToFileSystem(DIR + 'pcb.png', img, undefined, true);
```

- 示例中 PCB 侧截图所用的 `tabId` 写作 `'<PCB uuid>@<项目uuid>'` 形态；原理图侧示例则以 `openDocument()` 的返回值作为 `tabId`。PCB 侧 `tabId` 的构造规则源文档未详细说明；
- 返回值：`zoomToBoardOutline` 的返回值源文档未展示。

### save（保存）

```javascript
await eda.pcb_Document.save();
```

- 原理图与 PCB 文档分别通过对应的 `Document` 类保存（原理图为 `eda.sch_Document.save()`，PCB 为 `eda.pcb_Document.save()`）；
- 收尾时应执行 `save()` 并在磁盘上核对产物；编辑器保存后磁盘上的 `.epcb2` 文件立即更新（`.eprj3` 双向同步）。

## 完整流程示例：step10_pcb.js

源文档原样摘抄（PCB 自动化全流程）：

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

运行返回样例（源文档原样）：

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

> 示例中的 `DIR` 为工程目录路径变量（源文档前置步骤中定义，形如 `C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/`），写入目标必须位于 `APP_PROJECT_DIR` 内。

## 注意事项

- `pcbUuid` 可在新建工程时由 `dmt_Project.getCurrentProjectInfo()` 返回值中的 `p.data[0].pcb.uuid` 获得（源文档 step1 示例）。
- 节奏约定：打开 PCB 后等约 2.5s；`importChanges()` 后等 5s；修改完成后等待 5 至 10 秒再查询状态（DRC / 网表 / 渲染）。
- 建议将每一步的关键返回值保存为 JSON 留档，便于核对（源文档实践建议）。
- `importChanges` 前需已完成原理图侧设计（源文档流程为：画板框 → 从原理图导入变更 → 自动布局 → 自动布线）。
- 布线完成后可执行 `pcb_Drc.check(true, false, false)` 确认连通性，详见 [03-PCB_Drc与PCB_Net.md](03-PCB_Drc与PCB_Net.md)。
- 除上述方法外，`PCB_Document` 的其余方法源文档未提及，请用 `doc api --class-name PCB_Document` 查询完整方法列表。
