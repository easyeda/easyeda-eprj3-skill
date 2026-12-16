> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# 原理图扩展 API 总览与坐标约定

本篇汇总嘉立创 EDA 专业版命令行客户端（`lceda-pro`）官方文档中与原理图相关的扩展 API 类、坐标系约定与推荐工作流。所有方法均通过 `lceda-pro invoke` 在编辑器会话内执行 JavaScript 调用，执行时始终附加 `--ext-uuid eda` 以获得完整的外部交互权限。

## SCH_ 类清单

`lceda-pro doc api` 返回的类按领域前缀分组，其中 `SCH_` 前缀为**原理图图元**类：Component / Wire / Pin / Text / Drc / Netlist / ManufactureData；速查表另列出**原理图文档**类 SCH_Document。各原理图类在文档示例中一律以 `eda.sch_Xxx` 形式调用。

| 类名 | 调用路径（eda 对象属性） | 文档中的分类 | 文档中出现的常用方法 |
| --- | --- | --- | --- |
| SCH_PrimitiveComponent | `eda.sch_PrimitiveComponent` | 原理图图元 | `create` `createNetFlag` `modify` `getAllPinsByPrimitiveId` |
| SCH_PrimitiveWire | `eda.sch_PrimitiveWire` | 原理图图元 | `create` `getAll`；复核另用 `getAllPrimitiveId` |
| SCH_Drc | `eda.sch_Drc` | 原理图检查 | `check` |
| SCH_Netlist | `eda.sch_Netlist` | 原理图检查 | 文档未说明（速查表与 SCH_Drc、SCH_ManufactureData 同列于「原理图检查」，未单独给出其方法） |
| SCH_ManufactureData | `eda.sch_ManufactureData` | 原理图检查 | `getNetlistFile` `getBomFile` `getPngFile` |
| SCH_Document | `eda.sch_Document` | 原理图文档 | `save` `getPrimitiveAtPoint` `getPrimitivesInRegion` |
| SCH_Pin | 文档未说明 | 原理图图元（`SCH_` 前缀说明中提及） | 文档未说明 |
| SCH_Text | 文档未说明 | 原理图图元（`SCH_` 前缀说明中提及） | 文档未说明 |

> 调用路径的来历：`doc api --class-name <类>` 返回值中的 `callPath` 字段即该类在 `eda` 对象上的属性名（官方示例：`DMT_Project` 的 `callPath` 为 `dmt_Project`，方法调用形式为 `eda.dmt_Project.createProject(...)`）。
>
> 完整方法列表用 `lceda-pro doc api --class-name <类>` 查询；单个方法的完整签名与可直接运行示例用 `lceda-pro doc api --class-name <类> --method-name <方法>` 查询（每个方法均附带可直接运行的示例代码）。

## 坐标系与单位约定

官方文档「坐标系与单位」速查表中关于原理图侧的约定：

| 项 | 约定 |
| --- | --- |
| 单位 | 10mil |
| 原点 | 图纸左下角 |
| Y 轴方向 | 向上 |
| A4 图纸尺寸 | 1170 × 825 |

即原理图上任何一点的坐标 `(x, y)` 都以 10mil 为单位，`(0, 0)` 位于图纸左下角，y 值越大越靠上。A4 图页的可用范围为 x ∈ [0, 1170]、y ∈ [0, 825]（官方分压电路示例中所有放置坐标，如 R1(400, 610)、C1(650, 510)，均落在该范围内）。

### 角度约定

- **API 逆时针为正**。通过扩展 API 放置器件时（如 `sch_PrimitiveComponent.create()` 的 rotation 参数），直接传 API 角度（官方示例传 90）。
- 只有**直接编写 `.esch2` 文件**时才需要换算：原理图文件内 `COMPONENT.rotation` 为 `(360 - API 角度) % 360`（官方示例：API 角度 90 → 文件内 `rotation: 270`）。
- 对比参考：PCB 侧 `COMPONENT.angle` 与 API 角度同向，无需换算。

## 推荐工作流概述

官方「通过扩展 API 绘制原理图」工作流（以分压 + 滤波电路为例）的步骤骨架如下：

1. **建立会话**：`lceda-pro open`，保存返回的 `sessionId`，后续所有 `invoke` 都要带上 `--session`。
2. **新建工程**：`eda.dmt_Project.createProject()` + `openProject()`（格式 `EDMT_ProjectFileFormat.EPRJ3`），等待约 3 秒后用 `getCurrentProjectInfo()` 取原理图图页 uuid。
3. **打开图页**：`eda.dmt_EditorControl.openDocument(pageUuid)`，等待约 2.5 秒。
4. **放置器件**：`sch_PrimitiveComponent.create()` → 读属性快照 → `modify()` 一次写入位号与属性 → `getAllPinsByPrimitiveId()` 读引脚绝对坐标（禁止自行推算）。器件较多时每批 20–25 个分批 `invoke`。
5. **放置网络标识**：`sch_PrimitiveComponent.createNetFlag()` 放置 Power / Ground 等网络标识。
6. **绘制导线**：`sch_PrimitiveWire.create()` 按引脚绝对坐标连线（正交折线，坐标精确落在引脚上才连通）。
7. **保存**：`eda.sch_Document.save()`。
8. **等待 8–10 秒**：让编辑器完成拓扑计算。
9. **DRC**：`eda.sch_Drc.check(true, false, true)`（明细）与 `check(true, false, false)`（布尔）。
10. **导出**：`sch_ManufactureData.getNetlistFile()`（网表）、`getBomFile()`（BOM）、`getPngFile()`（整页 PNG）。

### 通用纪律（For AI 文档的规则与校验点）

- 每个 `invoke` 返回统一 JSON 信封，处理结果时只需检查最外层 `ok` 字段。
- 修改完成后等待 5–10 秒再查询状态（DRC / 网表 / 渲染），以获取最终结果。
- 将每一步的关键返回值保存为 JSON 留档；收尾时执行 `save()` 并在磁盘上核对产物。
- 会话使用完毕执行 `session close --destroy` 关闭，以免窗口堆积。
- 路径统一使用正斜杠（`C:/Users/...`），写入前确认目标位于 `APP_PROJECT_DIR` 目录内。

## 本目录其余篇章

| 文件 | 内容 |
| --- | --- |
| `01-SCH_PrimitiveComponent.md` | 器件放置、属性修改、引脚坐标、网络标识 |
| `02-SCH_PrimitiveWire.md` | 导线绘制与复核 |
| `03-SCH_Document与SCH_Drc.md` | 保存文档与设计规则检查 |
| `04-SCH_ManufactureData.md` | 网表 / BOM / PNG 导出与落盘 |
