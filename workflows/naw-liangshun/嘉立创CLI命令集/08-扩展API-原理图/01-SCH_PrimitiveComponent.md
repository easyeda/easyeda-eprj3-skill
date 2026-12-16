> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# SCH_PrimitiveComponent（原理图器件图元）

## 定位与调用路径

- 所属：`SCH_` 前缀原理图图元类（官方前缀表中 Component 列于首位）。
- 调用路径：`eda.sch_PrimitiveComponent.<方法>()`。
- 职责：在原理图图页上放置器件、读取与修改器件属性、读取引脚绝对坐标、放置网络标识（Power / Ground 等）。
- 官方速查表列出的常用方法：`create` `createNetFlag` `modify` `getAllPinsByPrimitiveId`。

> 完整方法列表用 `lceda-pro doc api --class-name SCH_PrimitiveComponent` 查询；单个方法加 `--method-name <方法>` 可看到完整签名与可直接运行的示例。

## 方法速查表

| 方法 | 用途 | 文档出处 |
| --- | --- | --- |
| `create(lib, x, y, undefined, rotation, false, true, true)` | 放置器件 | 工作流「放置器件」示例 |
| `get(id)` | 读取器件属性快照（配合 `getState_OtherProperty()`） | 同上 |
| `modify(id, { designator, otherProperty })` | 一次写入位号与全部器件属性 | 同上 |
| `getAllPinsByPrimitiveId(id)` | 读取引脚号与引脚绝对坐标 | 同上 |
| `createNetFlag(type, name, x, y, 0, false)` | 放置网络标识 | 工作流「放置网络标识」示例 |
| `getAll()` | 列出全部器件图元（复核用） | 工作流 B「复核脚本」示例 |

## 关键方法详解

### create —— 放置器件

签名（按官方示例的实参形态）：

```javascript
const c = await eda.sch_PrimitiveComponent.create(lib, x, y, undefined, rotation, false, true, true);
```

| 位置 | 形参 | 文档说明 |
| --- | --- | --- |
| 1 | lib | 器件库定位对象 `{ libraryType: '3', libraryUuid: <库uuid>, uuid: <器件uuid> }`；官方提示 `lib_Device.search()` 的返回项可以直接用于放置接口 |
| 2 | x | 放置点 X 坐标，单位 10mil |
| 3 | y | 放置点 Y 坐标，单位 10mil |
| 4 | — | 示例中传 `undefined`，文档未说明 |
| 5 | rotation | 旋转角，为 **API 角度**（逆时针为正；示例中传 90） |
| 6–8 | — | 示例中分别传 `false` `true` `true`，文档未说明 |

返回值：图元对象；示例通过 `c.getState_PrimitiveId()` 获取图元 id。

源文档示例摘抄（step3_place.js 循环体）：

```javascript
// 1. 放置器件（坐标单位 10mil，rotation 为 API 角度）
const c = await eda.sch_PrimitiveComponent.create(lib, x, y, undefined, 90, false, true, true);
const id = c.getState_PrimitiveId();
```

### 推荐流程：create → get 快照 → modify 一次成型

官方推荐做法：`create()` 之后先读取器件的属性快照，再将 `designator` 与 `otherProperty` 在同一次 `modify()` 调用中一并写回，这样位号与全部器件属性可以**一次成型**；随后用 `getAllPinsByPrimitiveId()` 读取引脚绝对坐标，供后续布线使用。

完整示例（step3_place.js，源文档原文）：

```javascript
// step3_place.js
const pageUuid = '429e4af1f4a665c3'; // 上一步返回的 page
await eda.dmt_EditorControl.openDocument(pageUuid);
await new Promise((r) => setTimeout(r, 2500));

const LIB = '0819f05c4eef4c71ace90d822a990e87';
const R1K = { libraryType: '3', libraryUuid: LIB, uuid: '18db11499a04403ba8c98e2f7a687fbc' };
const R10K = { libraryType: '3', libraryUuid: LIB, uuid: 'b948db94476e4027ac8953235755ec96' };
const C100 = { libraryType: '3', libraryUuid: LIB, uuid: '96b39256cc3f4d80bd3b503deb4f3328' };

const out = [];
for (const [ref, lib, x, y] of [
	['R1', R1K, 400, 610],
	['R2', R10K, 400, 510],
	['C1', C100, 650, 510],
	['R3', R1K, 150, 610]
]) {
	// 1. 放置器件（坐标单位 10mil，rotation 为 API 角度）
	const c = await eda.sch_PrimitiveComponent.create(lib, x, y, undefined, 90, false, true, true);
	const id = c.getState_PrimitiveId();

	// 2. 先读取属性快照
	const pre = (await eda.sch_PrimitiveComponent.get(id)).getState_OtherProperty();

	// 3. 将位号与属性一并写回
	await eda.sch_PrimitiveComponent.modify(id, { designator: ref, otherProperty: pre });

	// 4. 读取引脚绝对坐标，供后续布线使用
	const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
	out.push({
		ref,
		id,
		value: pre.Value,
		pins: pins.map((p) => ({ n: p.pinNumber, x: p.x, y: p.y }))
	});
}
return out;
```

样例返回（源文档原文，含四个器件的引脚绝对坐标，即 02 篇布线 plan 的数据来源）：

```json
[
	{
		"ref": "R1",
		"id": "4dc7d7c4967a383f",
		"value": "1kΩ",
		"pins": [
			{ "n": "2", "x": 400, "y": 590 },
			{ "n": "1", "x": 400, "y": 630 }
		]
	},
	{
		"ref": "R2",
		"id": "054e84ce1932ae79",
		"value": "10kΩ",
		"pins": [
			{ "n": "2", "x": 400, "y": 490 },
			{ "n": "1", "x": 400, "y": 530 }
		]
	},
	{
		"ref": "C1",
		"id": "6942169cfa200a6f",
		"value": "100nF",
		"pins": [
			{ "n": "1", "x": 650, "y": 530 },
			{ "n": "2", "x": 650, "y": 490 }
		]
	},
	{
		"ref": "R3",
		"id": "3acfabe56d603ec8",
		"value": "1kΩ",
		"pins": [
			{ "n": "2", "x": 150, "y": 590 },
			{ "n": "1", "x": 150, "y": 630 }
		]
	}
]
```

### get —— 读取属性快照

```javascript
const pre = (await eda.sch_PrimitiveComponent.get(id)).getState_OtherProperty();
```

入参为 `create` 返回的图元 id；返回属性快照对象，示例中读取了 `pre.Value`（如 `"1kΩ"`）。其余属性键文档未逐一列出。

### modify —— 一次写入位号与属性

```javascript
await eda.sch_PrimitiveComponent.modify(id, { designator: ref, otherProperty: pre });
```

- 第 1 参：图元 id。
- 第 2 参：属性对象，示例键为 `designator`（位号）与 `otherProperty`（`get()` 读回的属性快照整体写回）。
- 返回值：文档未说明（示例未使用返回值）。

### getAllPinsByPrimitiveId —— 引脚绝对坐标（布线唯一依据）

```javascript
const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
// pins.map((p) => ({ n: p.pinNumber, x: p.x, y: p.y }))
```

返回数组，每项含 `pinNumber`（引脚号）与 `x` / `y`（图页坐标系下的绝对坐标，原理图坐标系单位为 10mil）。

官方 TIP 原文：**每个器件都应先 `create()` 再通过 `getAllPinsByPrimitiveId()` 读回引脚坐标，不要自行推算，引脚坐标是后续布线的唯一依据。**（For AI 文档同样将「Never compute pin coordinates yourself」列为硬性规则。）

### createNetFlag —— 放置网络标识

签名（按官方示例的实参形态）：`createNetFlag(type, name, x, y, 0, false)`。

| 位置 | 形参 | 文档说明 |
| --- | --- | --- |
| 1 | type | 网络标识类型，支持的类型为 `Power` `Ground` `AnalogGround` `ProtectGround` |
| 2 | name | 网络名（示例：`'VCC'`、`'GND'`） |
| 3–4 | x, y | 放置坐标（单位 10mil） |
| 5 | — | 示例中传 `0`，文档未说明 |
| 6 | — | 示例中传 `false`，文档未说明 |

返回值：图元对象，可用 `getState_PrimitiveId()` 取图元 id、`getState_Net()` 取网络名。

源文档示例（step4_flags.js 原文）：

```javascript
// step4_flags.js
const vcc = await eda.sch_PrimitiveComponent.createNetFlag('Power', 'VCC', 400, 660, 0, false);
const gnd = await eda.sch_PrimitiveComponent.createNetFlag('Ground', 'GND', 650, 410, 0, false);
return {
	vcc: vcc.getState_PrimitiveId(),
	gnd: gnd.getState_PrimitiveId(),
	vccNet: vcc.getState_Net(),
	gndNet: gnd.getState_Net()
};
```

```json
{
	"vcc": "e6fc4f9698692111",
	"gnd": "2535215168c2bb20",
	"vccNet": "VCC",
	"gndNet": "GND"
}
```

### getAll —— 复核器件

工作流 B（手写 `.esch2` 后复核）中的用法：

```javascript
const comps = (await eda.sch_PrimitiveComponent.getAll())
	.map((c) => c.getState_Designator() || c.getState_ComponentType());
```

样例返回：

```json
["sheet", "netflag", "netflag", "R2", "R3", "C1", "R1"]
```

可见 `getAll()` 的结果中也包含图框（`sheet`）与网络标识（`netflag`）图元；示例以 `getState_Designator()`（无位号时回退 `getState_ComponentType()`）提取标识后复核对象数量。

## 注意事项

1. **引脚坐标必须通过 `getAllPinsByPrimitiveId()` 读取，禁止自行推算**——这是后续布线的唯一依据。
2. 位号与器件属性遵循「`create()` → 读取属性快照 → `modify(designator + otherProperty)`」一次成型，避免多次零散修改。
3. 放置前先 `dmt_EditorControl.openDocument(pageUuid)` 打开图页并等待约 2.5 秒（官方示例节奏）。
4. 器件较多时分批 `invoke`（每批 20–25 个），为超时预算留出余量。
5. 坐标单位为 10mil，`rotation` 传 API 角度（逆时针为正）；只有手写 `.esch2` 文件时才按 `(360 - API 角度) % 360` 换算文件内角度。
6. `create` 与 `createNetFlag` 的部分位置参数（第 4、6–8 位 / 第 5–6 位）文档未说明含义，照抄示例取值即可。
