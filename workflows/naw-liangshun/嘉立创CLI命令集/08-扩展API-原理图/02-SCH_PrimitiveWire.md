> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# SCH_PrimitiveWire（原理图导线图元）

## 定位与调用路径

- 所属：`SCH_` 前缀原理图图元类。
- 调用路径：`eda.sch_PrimitiveWire.<方法>()`。
- 职责：在原理图图页上绘制导线（正交折线）、读取导线所属网络、复核导线数量。
- 官方速查表列出的常用方法：`create` `getAll`；工作流 B 复核脚本另演示了 `getAllPrimitiveId`。

> 完整方法列表用 `lceda-pro doc api --class-name SCH_PrimitiveWire` 查询；单个方法加 `--method-name <方法>` 可看到完整签名与可直接运行的示例。

## 方法速查表

| 方法 | 用途 | 文档出处 |
| --- | --- | --- |
| `create(line)` | 绘制导线（一次可绘制多段正交折线） | 工作流「绘制导线」示例 |
| `getAllPrimitiveId()` | 列出全部导线图元 id，用于复核导线数 | 工作流 B「复核脚本」示例 |
| `getAll` | 速查表「原理图图元」行列出 | 文档未给出调用示例 |

返回的图元对象上，示例中出现了两个状态读取方法：`getState_Net()`（导线所属网络）与 `getState_PrimitiveId()`（图元 id）。

## 关键方法详解

### create(line) —— 绘制导线

官方规则（原文要点）：

- 导线为**正交折线**；
- 一次 `create()` 调用可以绘制**多段**；
- 段与段之间必须**首尾相连**；
- 每一段都必须是**水平的或垂直的**。

`line` 的形态（由示例归纳）：外层数组的每个元素为一条折线的坐标序列，如 `[x1, y1, x2, y2]`（一段两点），或 `[x1, y1, x2, y2, x3, y3]`（首尾相连的两段三点）。坐标为图页绝对坐标（单位 10mil），**必须精确落在引脚上**才能正确连通——引脚坐标来自 `sch_PrimitiveComponent.getAllPinsByPrimitiveId()`，不要自行推算。

分压电路 plan 数组完整示例（step5_wire.js，源文档原文）：

```javascript
// step5_wire.js
const plan = [
	['VCC->R1.1', [[400, 660, 400, 630]]],
	['R1.2->R2.1', [[400, 590, 400, 530]]],
	['C1.1->MID', [[650, 530, 400, 530]]],
	['C1.2->GND', [[650, 490, 650, 410]]],
	['R2.2->GND', [[400, 490, 400, 410, 650, 410]]],
	['R3.1->VCC', [[150, 630, 150, 660, 400, 660]]],
	['R3.2->GND', [[150, 590, 150, 410, 400, 410]]]
];
const made = [];
for (const [tag, line] of plan) {
	const w = await eda.sch_PrimitiveWire.create(line);
	made.push({ tag, net: w.getState_Net(), id: w.getState_PrimitiveId() });
}
return made;
```

说明：plan 中每个元素为 `[标签, line]`，标签仅用于脚本内留档，不传给 API；所有坐标均来自上一步 `getAllPinsByPrimitiveId()` 读回的引脚绝对坐标，以及网络标识（VCC 400,660 / GND 650,410）的放置点。注意 `'R2.2->GND'`、`'R3.1->VCC'`、`'R3.2->GND'` 三条各含一次直角拐弯，用一条折线的连续坐标表达。

返回值：图元对象；示例通过 `getState_Net()` 取网络、`getState_PrimitiveId()` 取图元 id。样例输出（源文档为摘录，仅列出前 3 条）：

```json
[
	{ "tag": "VCC->R1.1", "id": "11b3075f364b1790" },
	{ "tag": "R1.2->R2.1", "id": "2d6fcb2792dae43f" },
	{ "tag": "C1.1->MID", "id": "2d6fcb2792dae43f" }
]
```

### 相邻线段自动合并为 WIRE 图元组（正常行为）

官方 TIP 原文：**相邻的线段会被编辑器自动合并为一个 `WIRE` 图元组，这是正常行为。只要坐标精确落在引脚上，导线即可正确连通。**

上例输出中，「R1.2->R2.1」与「C1.1->MID」两次 `create()` 返回了同一个 id（`2d6fcb2792dae43f`），即合并现象在样例中的直接体现。因此不能拿 `create()` 返回 id 的个数当作导线图元数，复核导线数量应使用 `getAllPrimitiveId()`。

### getAllPrimitiveId() —— 复核导线数

工作流 B（手写 `.esch2` 后复核）中的用法：

```javascript
const wires = await eda.sch_PrimitiveWire.getAllPrimitiveId();
// ...
return { comps, wireCount: wires.length, drcPassed: drc };
```

样例输出中 `wireCount: 3`。配合器件复核（`sch_PrimitiveComponent.getAll()`）与 DRC 一起构成「对象数量符合预期、DRC 通过」的完整复核手段。

### getState_Net —— 读取导线网络

`create()` 返回的图元对象上调用 `w.getState_Net()`，示例将其随标签、id 一并收入返回数组留档（样例输出的摘录部分未展示 net 字段值）。

## 注意事项

1. 每一段必须水平或垂直，段间首尾相连；不存在斜导线。
2. 坐标必须精确落在引脚上才连通；引脚坐标一律取自 `sch_PrimitiveComponent.getAllPinsByPrimitiveId()`，禁止自行推算。
3. 相邻线段被编辑器自动合并为一个 `WIRE` 图元组属正常行为，不代表绘制失败。
4. 布线前确认已放置网络标识并已放置全部器件（导线常需要连到网络标识的放置点）。
5. 修改后等待 5–10 秒再查询状态，以获取最终结果。
