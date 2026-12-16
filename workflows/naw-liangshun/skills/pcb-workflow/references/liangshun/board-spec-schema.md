# board_spec.json 字段

模板在 `templates/board_spec.template.json`（允许整行 `//` 注释）。`cli spec` 校验。示例：`examples/z1/board_spec.json`。

| 字段 | 类型 | 说明 |
|---|---|---|
| `target` / `forbid` | 字符串 / 数组 | 目标板名；禁读板名（没有则 `[]`） |
| `use_board_silk_as_constraints` | 布尔 | 是否把板上已有丝印/尺寸标注当约束（可能继承自人工板）。为 true 时必须在 assumptions 登记 |
| `macros` | 位号数组 | 大器件。与小器件之间、彼此之间间距用 `MACRO_GAP` |
| `edge_parts` | 数组 | 板边件：`{ref, edge: top/bottom/left/right, face: -Y/+Y/-X/+X（封装本地插口面）, overhang: 伸出板边 mil（负=内缩）, face_offset?, plug_margin?: 与同边其它插座的最小本体间距（默认 PLUG_MARGIN 60，给插头外壳）, why}`。只查焊盘到板边 ≥ EDGE_PAD |
| `mounting_holes` | 对象 | `{refs:[…], keepout_diameter: 315, why}`：两面圆形禁布（M3 垫片/铜柱默认 8 mm）；孔的板边余量按圆算 |
| `net_classes` | 对象 | `ground/power/hs/clock/switch/analog` → 正则数组。影响飞线着色、指标、去耦覆盖统计 |
| `diff_pairs` | `"auto"` 或 `[[P,N],…]` | 差分对；auto 按后缀配对（含 `_<编号>P/_<编号>N`），检查 `cli spec` 打印的结果 |
| `keepouts` | 数组 | `{name, box:[x0,y0,x1,y1]}` 或 `{name, of:位号, local:[…]或 use:"doc", grow, layer: 0两面/1顶/2底, except:[位号], why}` |
| `allow_cover` | 数组 | `{label: 丝印名, by:[位号], why}`：允许这些器件盖住该丝印 |
| `inside_ok` | 对象 | `{小器件: 大器件}`：允许小器件放在大器件外形内 |
| `bottom_side` | 对象 | **翻面策略，缺省关闭**：`{enabled, decaps: true, min_hub_pins: 20, forbid: [], why}`。启用后 `L.rest()` 把 ≥`min_hub_pins` 脚枢纽的去耦（2 脚、电源+地）放到枢纽**另一面**正下方（顶面 IC → 底面）：电源环路只经过一个过孔；`forbid` 里的位号永不翻面。引擎按目标层做全部合法性检查（同层本体/焊盘/扇出带/板上丝印），目标层放不下时自动回退原面并告警。写回同时改 `COMPONENT.layerId` 与位号 ATTR 层（顶层 3 / 底层 4）；check、位号、渲染、指标、EDA 回读全部按 placement 的 `layer` 复核。**双面贴片多一次回流焊/钢网成本**——只在电源完整性或顶面空间确有收益时启用，并在报告里列出翻面清单与收益 |
| `mounting_holes` | 对象 | `{refs, keepout_diameter, why, corners?, mechanical?}`。**按封装几何识别到的装配孔必须全部列入**（`cli spec` 会校验；确认不是装配孔的写 `not_mounting_holes: {位号: 理由}`）。禁布圆取焊盘直径 + 少量余量。位置不必写在规格里：`L.holes()` 让引擎推（尺寸标注 → 板角对称内缩）；`corners` 可指定 `['bl','br','tl','tr','bm','tm','lm','rm']`（孔数不是 2/3/4 或板形特殊时）；有机械图依据时写 `mechanical:true` 并用 `L.at` 逐个给坐标（此时不再做 E8 扎堆检查） |
| `body_from` | 对象 | `{位号: "shape"}`：本体包络取 焊盘∪元件外形层(48)，不含丝印。用于丝印画了对插模块/排线外形的连接器（如金手指座） |
| `clearance` | 对象 | 覆盖默认门限（mil）：`BODY_MIN 8, BODY_PREF（小件之间优先保持的间距；不填则按板面利用率自适应 30/22/15/8）, MACRO_GAP 20, PAD_MIN 10, TH_SMD_GAP 25（贴片焊盘对别人的通孔焊盘）, EDGE_MIN 20, EDGE_PAD 12, FIXPAD_GROW 20, LABEL_GROW 8, FANOUT 50（细间距 IC 扇出带深度，0=关闭）, FAR_WARN 450, FAR_NET 900, AT_SNAP 60（小器件 at 的自动吸附半径）, DECAP_WARN 120, ROW_GAP_WARN 30, PLUG_MARGIN 60`。改了要在报告说明 |
| `assembly_rules` | 数组 | `{type:"outside", refs, of, use:"doc"/"body"}`；`{type:"adjacent_label", ref, label, max}`；`{type:"min_distance", a:"U1.3", b:"U2.5", min}`；`{type:"pitch", a:"U1.1", b:"U2.1", axis:"x"/"y", grid:100, equal?, tol?}`（机械网格）；`{type:"group", refs:[…], min_pitch, max_span}`（测试点等成组） |
| `near_rules` | 数组 | `["C8", "U1", 上限mil, 说明]`——**只写位号**，焊盘由引擎按两器件的共用网络（不含地）确定；共用多个网络（晶振两脚）每个网络各一条；某一端在该网络上有多个焊盘时 `cli spec` 报错并列出候选，再写成 `"U1.4"`。也可直接写 `[焊盘, 焊盘, 上限mil, 说明]`，或模板 `{template:["{c}.2","{u}.1",100,"去耦"], vars:[…]}`。**焊盘边到边**距离 |
| `missing_parts` | 数组 | 原理图有、PCB 无：`{ref, package, why}`（配合决策文件 `reserve`） |
| `silk` | 对象 | 位号：`{char_w:0.62, wide_w:0.90, sizes:[45,36,30,24]}` |
| `assumptions` | 数组 | `{text, basis, if_wrong, confirm}`。confirm=true 的进入报告首屏 "需要你确认" |

## 填写要点

- `edge_parts.face` 必须看封装图定；`why` 写看到了什么。
- 多脚 IC 的去耦覆盖由检查器自动统计（W3），`near_rules` 只写去耦以外真有讲究的：开关节点、晶振、天线、反馈、采样、串阻。它们不只是事后检查：引擎在摆放时就按规则择优，所以**规则写全了，决策文件就可以只写 `near(ref,{why})`**。上限（边距）经验值：去耦/负载电容 100，开关节点 80，串阻 120。
- 网表分不出归属的（同网络多只电容）只能靠原理图位置/位号顺序——登记假设。
- 机械尺寸（排针中心距、孔距、插座位置）没有机械图时，优先取 100 mil 网格/整数毫米/板上已有标记，并 confirm=true 让用户确认。
