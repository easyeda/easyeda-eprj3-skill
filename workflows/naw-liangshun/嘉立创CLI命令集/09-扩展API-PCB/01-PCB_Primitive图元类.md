> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# PCB_Primitive 图元类（PCB 图元家族）

## 定位与调用路径

`PCB_Primitive*` 系列是官方前缀表中 `PCB_` 域下的「PCB 图元」类族，涵盖 Component（器件）/ Pad（焊盘）/ Line（走线）/ Via（过孔）/ Polyline（折线）/ Pour（铺铜）等。调用方式为在 `lceda-pro invoke` 的会话内执行 `eda.pcb_*` 方法：

```shell
lceda-pro invoke --session <SESSION_ID> --ext-uuid eda --code "$(cat xxx.js)"
```

> 提示：本家族各类的完整方法列表与单方法完整签名（含可运行示例），用 `lceda-pro doc api --class-name <类>` 与 `lceda-pro doc api --class-name <类> --method-name <方法>` 查询。

# PCB_PrimitivePolyline（PCB 折线图元）

## 定位与调用路径

用于绘制 PCB 折线，源文档中最重要的用途是**绘制板框**。调用路径为 `eda.pcb_PrimitivePolyline`（源文档 `step10_pcb.js` 示例确认）。

## 方法速查表

| 方法 | 源文档中的用途 | 说明 |
| --- | --- | --- |
| `create` | 绘制板框折线（配合 `pcb_MathPolygon.createPolygon` 的顶点数组） | 官方常用 API 表记「`create` 等」；其余方法源文档未提及 |

## 关键方法详解：create（画板框）

### 签名（依据源文档示例调用形态）

```javascript
eda.pcb_PrimitivePolyline.create('', 11, poly, 10, false)
```

| 位置 | 示例实参 | 说明 |
| --- | --- | --- |
| 第 1 参 | `''`（空字符串） | 参数名与含义文档未说明，示例传空字符串 |
| 第 2 参 | `11` | 图层 ID；板框层 `EPCB_LayerId.BOARD_OUTLINE = 11` |
| 第 3 参 | `poly` | `pcb_MathPolygon.createPolygon(...)` 返回的多边形对象 |
| 第 4 参 | `10` | 含义文档未说明；示例传 `10`，与 `.epcb2` 板框 `POLY` 记录中的 `width: 10` 相对应（PCB 单位为 mil） |
| 第 5 参 | `false` | 含义文档未说明，示例传 `false` |

### 源文档示例代码摘抄（step10_pcb.js 节选）

```javascript
// 2. 绘制板框：板框层 EPCB_LayerId.BOARD_OUTLINE = 11
//    使用折线图元配合显式顶点，最不容易出错
const poly = eda.pcb_MathPolygon.createPolygon([40, -340, 'L', 400, -340, 400, -120, 40, -120, 40, -340]);
const outline = await eda.pcb_PrimitivePolyline.create('', 11, poly, 10, false);
```

### 返回值

返回图元对象；示例通过 `outline.getState_PrimitiveId()` 取得图元 ID（示例返回值中 `"outline": "24275a39b9fc526f"`）。`create` 是否异步、其余 `getState_*` 取值器，源文档未逐一说明。

# PCB_MathPolygon（PCB 数学多边形工具类）

## 定位与调用路径

配合 `PCB_PrimitivePolyline.create` 构造多边形顶点数组。调用路径为 `eda.pcb_MathPolygon`（源文档示例确认）。

## 方法速查表

| 方法 | 源文档中的用途 |
| --- | --- |
| `createPolygon` | 由顶点数组构造多边形对象，供画板框使用 |

## 关键方法详解：createPolygon

### 签名（依据源文档示例调用形态）

```javascript
eda.pcb_MathPolygon.createPolygon([40, -340, 'L', 400, -340, 400, -120, 40, -120, 40, -340])
```

- 入参为顶点数组：元素为数字坐标（PCB 单位 mil）与 `'L'` 标记交替出现；
- 源文档未说明数组元素（数字与 `'L'` 标记）的编排语法细节，**建议直接照抄示例形态使用**；
- 该数组形态与直接编写 `.epcb2` 工程文件时板框 `POLY` 记录的 `path` 字段完全一致：

```python
# POLY：板框（layerId = 11 = BOARD_OUTLINE）
{"type": "POLY", "id": pid, "body": {"partitionId": "", "groupId": 0, "netName": "",
  "layerId": 11, "width": 10, "path": [40, -340, "L", 400, -340, 400, -120, 40, -120, 40, -340],
  "locked": False, "zIndex": -1, "polyType": "NORMAL"}}
```

### 返回值

返回多边形对象，直接作为 `pcb_PrimitivePolyline.create` 的第 3 参使用。详细类型信息文档未说明，可用 `doc api --class-name PCB_MathPolygon --method-name createPolygon` 查询。

## 注意事项

- 画板框必须使用板框层 `layerId = 11`（`EPCB_LayerId.BOARD_OUTLINE`），不要传 `1`（顶层）。
- 源文档经验：「使用折线图元配合显式顶点，最不容易出错」——板框推荐用 `createPolygon` + `create` 的显式顶点方式，而非其他推断方式。
- 坐标单位为 mil（示例板框为 `40,-340` 至 `400,-120` 的矩形回路，首尾顶点闭合）。

# 其余 PCB 图元类（Component / Pad / Line / Via / Pour）

## 源文档中的记载

以下类在源文档中被提及，但**未给出任何方法签名或示例代码**：

| 类名 | 源文档出处 | 已知信息 |
| --- | --- | --- |
| `PCB_PrimitiveComponent` | doc api 前缀表（Component）；官方常用 API 表「PCB 图元」行 | 常用方法记作「`create` 等」，具体列表文档未展示 |
| `PCB_PrimitiveLine` | doc api 前缀表（Line）；官方常用 API 表「PCB 图元」行 | 同上；手写 `.epcb2` 场景中走线对应 `LINE` 记录（含 `netName` `layerId` `startX/startY/endX/endY` `width` 等字段，属文件格式而非 API 签名） |
| PCB_PrimitiveVia（类名待确认） | doc api 前缀表（Via） | 仅领域条目，无示例 |
| PCB_PrimitivePour（类名待确认） | doc api 前缀表（Pour） | 仅领域条目；源文档另提到「铺铜」属于 `DMT_Board` `PCB_Drc` `PCB_ManufactureData` 等类提供的能力之一 |
| PCB_PrimitivePad（类名待确认） | doc api 前缀表（Pad） | 仅领域条目；焊盘与网络的映射在文件格式中对应 `PAD_NET` 记录 |

## 注意事项

- 上表中「类名待确认」的条目：源文档前缀表只列出领域关键词，未展示精确类名，请用 `lceda-pro doc api` 列出全部类后确认。
- 这些类的详细签名一律用 `lceda-pro doc api --class-name <类>` 查询方法列表，再用 `lceda-pro doc api --class-name <类> --method-name <方法>` 查看完整签名；**每个方法均附带可直接运行的示例代码，这是了解方法用法的最高效途径**（源文档原话）。
- 源文档明确提示：`DMT_Board`、`PCB_Drc`、`PCB_ManufactureData` 等类中还提供了网络类、差分对、等长组、铺铜、Gerber、坐标文件、IPC-2581、ODB++、交互式 BOM 导出等大量能力，可以通过 `doc api` 逐个查阅。
