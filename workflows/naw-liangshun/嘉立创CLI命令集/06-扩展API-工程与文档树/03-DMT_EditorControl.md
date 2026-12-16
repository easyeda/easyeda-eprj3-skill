> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# DMT_EditorControl（编辑器控制）

## 定位与调用路径

- 官方「常用 API」速查表将 `DMT_EditorControl` 归入「编辑器」领域；`DMT_` 前缀领域说明为「文档树 / 工程 / 板 / 原理图 / PCB / 编辑器控制」。
- 源文档未展示该类的 `callPath` 字段，可用 `lceda-pro doc api --class-name DMT_EditorControl` 查询（返回值中的 `callPath` 即该类在 `eda` 对象上的属性名）。
- 官方示例中的调用形式为 `eda.dmt_EditorControl.xxx(...)`。
- 完整方法列表请用 `lceda-pro doc api --class-name DMT_EditorControl` 查询；每个方法均附带可直接运行的示例代码。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| openDocument | 打开图页 / PCB 文档（官方工作流文字：「首先通过 `DMT_EditorControl.openDocument()` 打开原理图图页」；示例中亦用于打开 PCB） | 是 |
| zoomToAllPrimitives | 源文档未附文字说明；示例中在截图前调用（缩放至全部图元） | 是 |
| getCurrentRenderedAreaImage | 获取当前渲染区域的图像 | 是 |

## 关键方法详解

### openDocument — 打开图页 / PCB

**用法摘抄**（打开原理图图页，step3_place.js）：

```javascript
// step3_place.js
const pageUuid = '429e4af1f4a665c3'; // 上一步返回的 page
await eda.dmt_EditorControl.openDocument(pageUuid);
await new Promise((r) => setTimeout(r, 2500));
```

**用法摘抄**（打开 PCB，step10_pcb.js）：

```javascript
// step10_pcb.js
const pcbUuid = '509258b8ebfffb42';

// 1. 打开 PCB
await eda.dmt_EditorControl.openDocument(pcbUuid);
await new Promise((r) => setTimeout(r, 2500));
```

**用法摘抄**（截图前打开并接收返回值，step9_shot.js）：

```javascript
// step9_shot.js
const tabId = await eda.dmt_EditorControl.openDocument('429e4af1f4a665c3');
```

- 参数：文档 UUID（示例中分别为原理图图页 uuid 与 PCB uuid）。
- 返回值：示例将其接收为 `tabId`，用于后续 `getCurrentRenderedAreaImage(tabId)`；文档未单独说明返回值类型。
- 注意：打开后需等待约 2.5 秒（示例中 `setTimeout(r, 2500)`）再进行后续操作。

### zoomToAllPrimitives — 缩放至全部图元

**用法摘抄**（step9_shot.js）：

```javascript
// step9_shot.js
const tabId = await eda.dmt_EditorControl.openDocument('429e4af1f4a665c3');
await eda.dmt_EditorControl.zoomToAllPrimitives();
await new Promise((r) => setTimeout(r, 2000));

const blob = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId);
```

- 源文档未附文字说明、参数与返回值；示例中在 `openDocument()` 之后、截图之前调用，随后等待 2000ms。从名称与用法看，用于在截图前将视图缩放至全部图元。

### getCurrentRenderedAreaImage(tabId) — 获取当前渲染区域的图像

官方说明（中文版原文）：`DMT_EditorControl.getCurrentRenderedAreaImage()` 用于获取当前渲染区域的图像。

**示例代码摘抄**（原理图截图并落盘，step9_shot.js）：

```javascript
// step9_shot.js
const blob = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId);
await eda.sys_FileSystem.saveFileToFileSystem('C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/sch.png', blob, undefined, true);
return { saved: true, size: blob.size };
```

**示例代码摘抄**（PCB 截图，step10_pcb.js）：

```javascript
// step10_pcb.js
// 6. 缩放至板框并截图
await eda.pcb_Document.zoomToBoardOutline();
const tabId = '509258b8ebfffb42@<项目uuid>';
const img = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId);
await eda.sys_FileSystem.saveFileToFileSystem(DIR + 'pcb.png', img, undefined, true);
```

- 参数：`tabId`。原理图示例中来自 `openDocument()` 的返回值；PCB 示例中写作 `'509258b8ebfffb42@<项目uuid>'`（`<PCB uuid>@<项目uuid>` 的拼接写法，源文档未解释其构造规则）。
- 返回值：Blob 对象（示例读取 `blob.size`，并直接交给 `eda.sys_FileSystem.saveFileToFileSystem()` 落盘；PCB 示例运行结果 `imgSize: 124914`）。

## 注意事项

- 时间节奏：`openDocument()` 后等待约 2.5s；`zoomToAllPrimitives()` 后等待约 2s 再截图。
- `getCurrentRenderedAreaImage` 截取的是「当前渲染区域」；如需导出整张图页，官方建议改用 `SCH_ManufactureData.getPngFile()` 并指定分辨率。
- 返回的 Blob / File 若要通过 JSON 回传，需先转 Base64（官方提供 FileReader 方案）；直接落盘则用 `SYS_FileSystem` 系列接口更省事。
- 修改完成后建议等待 5–10 秒再查询状态（DRC / 网表 / 渲染），以获取最终结果。
- 完整方法列表用 `lceda-pro doc api --class-name DMT_EditorControl` 查询；每个方法附带可运行示例。
