# 多文档结构与 .esch2 编写

> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

## 1. .esch2 的多文档结构

`.esch2` 文件并非对应单张图页，而是由**一串文档**组成，每段以 `DOCHEAD` 开头：

```text
DOCHEAD  docType=SYMBOL    uuid=<图框符号>       ← 图框（Drawing-Symbol_A4）
DOCHEAD  docType=SYMBOL    uuid=<器件符号1>      ← 1kΩ 电阻符号
DOCHEAD  docType=SYMBOL    uuid=<器件符号2>
DOCHEAD  docType=FOOTPRINT uuid=<封装1>          ← R0603
DOCHEAD  docType=DEVICE    uuid=<器件1>          ← 仅包含 DOCHEAD 与 META
...
DOCHEAD  docType=BLOB      uuid=BLOB
DOCHEAD  docType=SCH_PAGE  uuid=<图页uuid>       ← 图页的实际内容
```

要点：

- **器件库（符号、封装、器件）内嵌于同一个文件之中**，`.eprj3` 不存在独立的工程库，器件均为文件内的独立文档；
- 书写顺序建议与编辑器实际输出的顺序保持一致：**`SYMBOL` → `FOOTPRINT` → `DEVICE` → `BLOB` → `SCH_PAGE`**（即 SYMBOL × N → FOOTPRINT × N → DEVICE × N → BLOB → SCH_PAGE）。

## 2. 查询格式规范

使用 `doc format` 可以查询各类设计文件记录的字段定义：

```shell
lceda-pro doc format
lceda-pro doc format --class-name TMSchComponent
lceda-pro doc format --class-name TSchAttr
lceda-pro doc format --class-name TWire
lceda-pro doc format --class-name TSchLine
```

返回示例（`TMSchComponent`）：

```json
{
	"ok": true,
	"value": {
		"name": "TMSchComponent",
		"comment": "元件（COMPONENT 图元的线格式）",
		"fields": [
			{ "name": "partId", "type": "TPartId", "required": true },
			{ "name": "x", "type": "number", "required": true },
			{ "name": "y", "type": "number", "required": true },
			{ "name": "rotation", "type": "number", "required": true },
			{ "name": "isMirror", "type": "boolean", "required": true },
			{
				"name": "attrs",
				"type": "{ DeviceName: string; Devices: string; FootprintName: string; Footprints: string; SymbolName: string; Symbols: string }",
				"required": true
			},
			{ "name": "zIndex", "type": "null | number", "required": true }
		]
	}
}
```

> TIP：`doc format` 的字段说明较为详尽，写文件前建议逐字段阅读，这比从真机样本反推更为准确。

常用类型对照：

| 需要编写的内容 | 对应类型 |
| --- | --- |
| 原理图器件实例 | `TMSchComponent` |
| 原理图属性（位号 / 值 / 网络名等） | `TSchAttr` |
| 原理图导线组 / 单线段 | `TWire` / `TSchLine` |
| PCB 器件实例 | `TMPcbComponent` |
| PCB 属性 | `TPcbAttr` |
| PCB 焊盘网络映射 | `TPadNetWire` |
| PCB 走线 / 板框折线 | `TPcbLine` / `TPcbPoly` + `TPcbBoard` |
| 图元 id 的各种形态 | `TElementId` / `TSingletonElementId` / `TKeyedElementId` / `TCompositeElementId` |
| PART id | `TPartId` |

## 3. 编写流程（五步）

以下示例将官方的分压与滤波电路示例直接书写为 `P1.esch2`。

### 3.1 使用 API 创建工程骨架

首先通过 API 创建工程并打开，以获得正确的目录结构，省去手写索引文件的工作：

```shell
lceda-pro open
lceda-pro invoke --session $S --ext-uuid eda --code "$(cat step1_create_proj.js)"
```

此时 `P1.esch2` 内包含 A4 图框的 `SYMBOL` 文档、`DEVICE` 文档、`BLOB` 文档以及空的 `SCH_PAGE` 文档。

### 3.2 采集库文档

符号文档包含 `PART` `PIN` `LINE` `POLY` `ATTR` 等一整套图形定义，**手写并不现实，必须来自编辑器的实际导出**。

推荐的做法是：先使用 API 放置一遍器件并保存，随后读取磁盘上的 `.esch2` 文件，将其中 `SYMBOL` `FOOTPRINT` `DEVICE` 文档段原样取出备用。

```shell
# 使用 API 放置器件并保存
lceda-pro invoke --session $S --ext-uuid eda --code "$(cat place_and_save.js)"
# 保存后文件立即更新，可直接读取磁盘
```

### 3.3 编写 SCH_PAGE 文档段

`SCH_PAGE` 文档段中只编写**业务记录**，即器件实例、属性与导线。完整 Python dict 示例如下：

```python
# COMPONENT：partId 指向 SYMBOL 文档中 PART 行的 id
#            ATTR 的 Symbol 指向 SYMBOL 文档 uuid，Device 指向 DEVICE 文档 uuid
comp = {
    "type": "COMPONENT", "ticket": tk, "id": cid,
    "body": {
        "partId": "0603WAF1001T5E.1",           # 符号文档中 PART 行的 id
        "x": 400, "y": 610,
        "rotation": 270,                         # 文件角度 = (360 - API 角度) % 360
        "isMirror": False,
        "attrs": {"Footprints": "[]", "Devices": "[]", "DeviceName": None,
                  "FootprintName": None, "pinClass": {}, "differentialPairClass": {},
                  "Symbols": "[]"},
        "zIndex": 4, "yAxisDirection": "up"
    }
}

# ATTR：一行一个键值对，parentId 指回元件
def attr(cid, key, value, x=None, y=None, z=0):
    return {"type": "ATTR", "ticket": tk, "id": new_id(), "body": {
        "x": x, "y": y, "rotation": 0, "color": None, "fontFamily": None,
        "fontSize": None, "fontWeight": None, "italic": None, "underline": None,
        "align": None, "value": value, "keyVisible": None, "valueVisible": None,
        "key": key, "fillColor": None, "parentId": cid, "zIndex": z,
        "yAxisDirection": "up"}}

attrs = [
    attr(cid, "Symbol", "c828663d1111a8cf"),          # → SYMBOL 文档 uuid
    attr(cid, "Device", "e16440afb3ce936d"),          # → DEVICE 文档 uuid
    attr(cid, "Designator", "R1", x=410, y=610, z=2),
    attr(cid, "Name", "={Value}", x=410, y=600, z=30),
    attr(cid, "Manufacturer", "UNI-ROYAL(厚声)"),
    attr(cid, "Manufacturer Part", "0603WAF1001T5E"),
    attr(cid, "Supplier", "LCSC"),
    attr(cid, "Supplier Part", "C21190"),
    attr(cid, "Value", "1kΩ"),
    # 其余属性略
]

# WIRE（导线组）+ LINE（单线段）
wire = {"type": "WIRE", "ticket": tk, "id": wid, "body": {"zIndex": 10}}
line = {"type": "LINE", "ticket": tk, "id": new_id(), "body": {
    "fillColor": None, "fillStyle": None, "strokeColor": None, "strokeStyle": None,
    "strokeWidth": None, "startX": 400, "startY": 630, "endX": 400, "endY": 660,
    "lineGroup": wid, "yAxisDirection": "up"}}
```

注意三处引用关系：

- `rotation` 的换算：**文件角度 = (360 - API 角度) % 360**；
- `ATTR` 的 `parentId` 指回其所属元件的 id；
- `LINE` 的 `lineGroup` 指向其所属 `WIRE`（导线组）的 id。

编写时需遵循写盘三条规则（详见 [01-记录格式](01-记录格式.md)）：

1. `partId` 必须是其所引用的 `SYMBOL` 文档中 `PART` 行的 id（形如 `0603WAF1001T5E.1`）；
2. `id` 使用随机的 16 位小写十六进制字符串，且在文档内唯一；
3. `ticket` 在文档内唯一，且组件的 `ticket` 应小于其自身属性的 `ticket`。

### 3.4 校验引用完整性

写入磁盘前，应先进行静态校验：

```python
# 每个 COMPONENT 的 partId 必须能在某个 SYMBOL 文档的 PART 行中找到
part_ids = {rec.id for doc in docs if doc.docType == 'SYMBOL'
            for rec in doc.recs if rec.type == 'PART'}
doc_uuids = {d.uuid for d in docs}

for c in components:
    assert c.partId in part_ids or c.partId.startswith('pid'), c
    a = attrs_of(c)
    assert a['Symbol'] in doc_uuids
    assert a['Device'] in doc_uuids

# 导线：每段必须正交，lineGroup 必须指向已存在的 WIRE
for l in lines:
    assert l.startX == l.endX or l.startY == l.endY
    assert l.lineGroup in wire_ids
```

校验覆盖四点：`partId` 必须在 `PART` 集合中、`Symbol` / `Device` 属性的 uuid 必须存在、每条线段必须正交、`lineGroup` 必须指向已存在的 `WIRE`。

### 3.5 写入与复核

将文件写入工程目录后，等待编辑器重新加载，再进行复核：

```shell
cp build/P1.esch2 "C:\Users\username\Documents\LCEDA-Pro\projects\MyBoard\sch\Schematic1\P1.esch2"
```

落盘后等待 10 至 15 秒，运行复核脚本（对象数量 + DRC + 截图三个条件）：

```javascript
// 复核脚本：对象数量 + DRC + 截图
const comps = (await eda.sch_PrimitiveComponent.getAll()).map((c) => c.getState_Designator() || c.getState_ComponentType());
const wires = await eda.sch_PrimitiveWire.getAllPrimitiveId();
const drc = await eda.sch_Drc.check(true, false, false);
await eda.sch_ManufactureData.getPngFile('check', { width: 1400 }); // 顺带出图
return { comps, wireCount: wires.length, drcPassed: drc };
```

```json
{
	"ok": true,
	"value": {
		"comps": ["sheet", "netflag", "netflag", "R2", "R3", "C1", "R1"],
		"wireCount": 3,
		"drcPassed": true
	}
}
```

**对象数量符合预期、DRC 通过、截图目视正常，三者均满足方可视为编写完成。**

> TIP：手写文件后务必复核对象数量。若发现数量不符，可将文件重新写入一次，编辑器会重新完整加载。

## 4. Workflow B 检查清单（工程文件直接生成）

1. 工程骨架使用 API 创建（`createProject()` + `openProject()`），避免手写索引文件；
2. 库文档从编辑器导出中采集，业务记录手写；
3. 编写文件前先通过 `doc format` 逐字段阅读相关类型；
4. 遵循写盘三条规则：`partId` 指向 `PART` 行、`id` 使用随机 16 位十六进制、`ticket` 在文档内唯一；
5. 行尾使用 `|` 加 `LF`，外壳与载荷之间使用 `||` 分隔；
6. 写入前先进行静态校验（引用完整性、正交性、id 与 ticket 的唯一性），再落盘；
7. 落盘后等待 10 至 15 秒，复核对象数量、DRC 与截图，数量不符时可将文件重新写入一次；
8. `.eprj3` 的双向同步是即时的，编辑器保存后磁盘文件会立即更新，可以直接读回作为标准答案进行比对。
