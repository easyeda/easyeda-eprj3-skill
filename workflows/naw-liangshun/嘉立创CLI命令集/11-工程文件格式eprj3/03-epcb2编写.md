# .epcb2 编写

> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

## 1. .epcb2 的结构

`.epcb2` 相比 `.esch2` 多了一层**焊盘网络映射**（`PAD_NET`），其结构如下：

```text
SYMBOL × N        ← 器件符号（渲染用）
FOOTPRINT × N     ← 封装（焊盘定义）
DEVICE × N        ← 器件
PCB               ← 板子文档
   ├─ 板级样板：LAYER(60) / LAYER_PHYS / RULE / PREFERENCE / PRIMITIVE / PANELIZE / D3_ATTRIBUTE …
   └─ 业务记录：NET / COMPONENT / ATTR / PAD_NET / POLY(板框) / LINE(走线)
```

`.epcb2` 与 `.esch2`、`.epan2` 采用统一的记录格式（见 [01-记录格式](01-记录格式.md)），PCB 常见记录类型为：`DOCHEAD` `META` `COMPONENT` `ATTR` `PAD_NET` `NET` `POLY` `LINE` `LAYER` `RULE`。

## 2. 业务记录编写示例

业务记录的编写方式如下（Python dict 完整示例，摘自官方文档）：

```python
# NET：一个网络一条记录
{"type": "NET", "id": '["NET","VCC"]', "body": {"netType": None, "specialColor": None,
  "retLine": True, "differentialName": None, "isPositiveNet": False, "equalLengthGroupName": None}}

# COMPONENT：器件实例（角度使用 PCB 约定）
{"type": "COMPONENT", "id": cid, "body": {
  "partitionId": "", "groupId": 0, "layerId": 1,            # layerId 1 = 顶层
  "x": 307.15, "y": -222.71, "angle": 270,
  "attrs": {"Reuse Block": "", "Group ID": "", "Channel ID": "$1I5", "Unique ID": "gge1",
           "DeviceName": '{"name":"0603WAF1001T5E","source":"","uuid":"<DEVICE uuid>"}'},
  "locked": False, "zIndex": -1, "pinSwap": False,
  "pinSwapInfo": {cid + "e7": {"pinClass": "", "differentialPairClass": ""},
                  cid + "e8": {"pinClass": "", "differentialPairClass": ""}},
  "footprintPrimitives": True}}

# ATTR：复合 id = 元件 id + 局部 id
{"type": "ATTR", "id": cid + "e15", "body": {"parentId": cid, "layerId": 3, "key": "Footprint",
  "value": "<FOOTPRINT uuid>"}}
{"type": "ATTR", "id": cid + "e16", "body": {"parentId": cid, "layerId": 3, "key": "Designator",
  "value": "R1", "x": 341.16, "y": -165.18, "angle": 270}}

# PAD_NET：焊盘到网络的映射（id 为数组串）
{"type": "PAD_NET", "id": '["PAD_NET","<cid>","2","e7"]',
 "body": {"partitionId": "", "padNet": "VCC", "padLen": None, "propagationDelay": None, "attrsMap": {}}}

# POLY：板框（layerId = 11 = BOARD_OUTLINE）
{"type": "POLY", "id": pid, "body": {"partitionId": "", "groupId": 0, "netName": "",
  "layerId": 11, "width": 10, "path": [40, -340, "L", 400, -340, 400, -120, 40, -120, 40, -340],
  "locked": False, "zIndex": -1, "polyType": "NORMAL"}}

# LINE：走线
{"type": "LINE", "id": lid, "body": {"partitionId": "", "groupId": 0, "netName": "VCC",
  "layerId": 1, "startX": 307.15, "startY": -193.05, "endX": 339.49, "endY": -225.39,
  "width": 10, "locked": False, "zIndex": -1}}
```

## 3. 各类 id 的对应关系

- `PAD_NET` 的 id 为 `["PAD_NET", <元件id>, <焊盘号>, <焊盘局部id>]`，其中**最后一个字段必须与 `FOOTPRINT` 文档中对应 `PAD` 行的 id 一致**；
- `pinSwapInfo` 的键为 `<元件id><焊盘局部id>`；
- `ATTR` 的 id 为 `<元件id><局部id>`（复合 id），局部 id 沿用编辑器的 `e0` `e15` `e16` 等命名；
- 板框 `POLY` 使用 `layerId: 11`（即 `EPCB_LayerId.BOARD_OUTLINE`）。

PCB 单位为 mil；`COMPONENT` 的 `angle` 与 API 角度同向（与原理图文件内 `COMPONENT.rotation` 的 `(360 - API 角度) % 360` 换算不同）。

## 4. 编写 PCB 文件的建议

1. 板级样板（`LAYER` `RULE` `PREFERENCE` `PRIMITIVE` 等）沿用编辑器生成的记录，**不要手写**；
2. 库文档（`SYMBOL` `FOOTPRINT` `DEVICE`）从编辑器导出中采集；
3. 业务记录（`NET` `COMPONENT` `ATTR` `PAD_NET` `POLY` `LINE`）手写，并进行引用完整性校验；
4. 写入后复核**器件数量、走线条数、`PCB_Net.getAllNetsName()`、PCB DRC 与渲染截图**。

## 5. 关于 PCB DRC

`PCB_Drc.check()` 除几何规则外，还会执行**原理图与 PCB 之间的网表比对**——只要保证 PCB 上的器件与焊盘网络和原理图一致，比对即可通过。

## 6. 相关文档

- 记录格式与写盘三条规则：[01-记录格式](01-记录格式.md)
- 工程目录结构与 `.esch2` 的采集 / 校验 / 复核流程：[02-多文档结构与esch2编写](02-多文档结构与esch2编写.md)
- 通过扩展 API 设计 PCB 的完整流程：[01-PCB全流程实战](../12-实战流程与速查/01-PCB全流程实战.md)
