# F3–F5 布线与铺铜操作手册

前置：F2 布局门禁已过。`S=<sessionId>`、`P=PCB_7021`。

## F3 布线准备（决策书落盘 work/routing-decisions.md）

### 1. 网分类与优先级（Fable：critical first）
| 类 | 识别 | 线宽(mil) | clearance | 优先级 |
|---|---|---|---|---|
| gnd | GND/VSS | **不布线** | — | 铺铜（强制） |
| ddr | DDR_* | 4（0.8mm BGA 颈缩，全类默认） | 4 | 1 |
| diff | *_P/*_N、USB DP/DM | 6 | 6（对内间距按阻抗） | 1 |
| clk | *CLK*/OSC/晶振 | 6 | 8（敏感网加间距=Fable 改路由器同款） | 1 |
| pwr | 1V0/1V5/1V8/3V3/5V/VCC* | 15（主干）/10（支线） | 6 | 2 |
| sig | 其余 | 6 | 5 | 3 |

线宽表以板 DRC 规则为准（`model.rules`），上表是默认；
**永不发出低于制造下限的线宽/间距**（JLC 常规：线宽/间距 ≥5mil，过孔孔 ≥8mil）。

### 2. 铺铜决策书（每个电源网必须论证）
**GND：强制铺铜，不走走线。** 理由（写进决策书）：
- GND 是回流参考面，走线会割裂参考平面、增大回路电感；
- 全板铺铜提供低阻抗回流 + 屏蔽 + 散热；
- 本板 6 层含 地1/地2 两个内层地，铺铜成平面是叠层设计意图。
铺铜范围：顶/底 GND pour + 内层 地1/地2 整层平面；BGA 下底面 GND pour
连接背面去耦电容。铺铜后 `rebuildCopperRegion` + 复查飞线。

**其它电源网：默认走宽线；选铺铜必须给理由。** 论证维度：
- 电流大小与路径长度（大电流短路径 → 铺铜降阻降热）；
- 该网焊盘分布（分散多负载 → 铺铜比树状走线更短更均匀）；
- 层资源（内层电源层是否空闲；铺铜会不会割裂信号参考面）；
- 去耦环路（铺铜能否缩小电容–IC 环路）；
- 与 GND 铺铜的间距/优先级（避免铜皮细丝、孤岛）。
**无论证不铺铜。** 例：3V3 若负载分散全板且电流中等，可论证顶/底局部铺铜；
1V0 若只供 U7 单负载、路径短，走 15mil 宽线即可，不必铺铜。

### 3. 关键网清单与拓扑意图
DDR 字节组（D0-D7/D8-D15/DQS/DM/ADDR/CTRL）：U7↔U5 短平行、同层优先、
组内等长（蛇形补偿在精修步做）；差分对成对布、等长间距；
时钟远离差分/DDR（clearance 8+）。

## F4 布线执行

### 1. 关键网先布并锁定
手工/路由器先布 ddr/diff/clk。锁定 = 后续 rip-up 保留这些网
（router.py pass>1 自动保留 critical 类）。

### 2. 长尾交路由器
```powershell
python pcb-fable/scripts/router.py --model work/model_ai.json --out work/route-plan.json `
  --skip-nets GND --passes 3 --verbose
```
- `--skip-nets GND,<已决定铺铜的电源网>`（铺铜网不走走线）。
- 路由器输出 stats + unrouted 清单。**stats 不是门禁**。
- 调参按板：敏感网加 clearance、BGA 网颈缩、过孔代价、grid 分辨率。
  这就是 Fable "改路由器加 clearance" 的动作。

### 3. 手工补失败网
unrouted 网逐个分析：是布局通道问题（回退 F2）还是拓扑问题（手写 waypoint）。
手写走线直接进 plan 的 tracks/vias（45°、端点落同网焊盘、过孔不刺异网平面）。
**不随机兜底、不降 clearance 硬塞。**

### 4. 端点 snap + 落盘 + 门禁
```powershell
# grid 量化使线端点离 pad 中心留小间隙 → Connection Error；先 snap 到同网 pad 中心
python pcb-fable/scripts/snap_endpoints.py --model work/model_ai.json --plan work/route-plan.json --out work/route-plan-snap.json
node pcb-fable/scripts/apply_routes.js --session $S --plan work/route-plan-snap.json --out work/route-apply.json
# 密集/messy 板用 gate_count（gate.js 详情 >8MB 溢出 + slice 低估 >1000 错误）
node pcb-fable/scripts/gate_count.js --session $S --pcb $P --baseline work/gate-baseline.json --out work/gate-F4.json
```
**F4 出口：connNonGnd = 0 ∧ newOtherErrors = 0 ∧ 回读一致。**
GND 飞线此时允许存在（留给 F5）。DRC 同网 Connection 暴增先怀疑 stale，
重新提取/重算飞线再判（铺铜介导连通性失效坑）。
**via 孔径/线宽以板 DRC 为准**（读 model.rules；本板 Via min hole 11.8 → 用 12，非默认 8）。

### 5. rip-up 循环（Fable 原则 5）
- 视觉混乱/通道死锁 → `apply_routes.js` plan 加 `clearCopper:true` 推倒重布，
  或 router `--passes` 自动 rip-up 非关键网。
- 每次 rip-up 记录触发条件进 reasoning card。Fable 删重布几十次是常态，
  不是失败。
- 布局能解决的拥塞不硬绕：回退 F2 改间距/移模块，重跑门禁。

### 6. 差分对/等长精修（路由器之后）
路由器独立布 P/N，精修步：成对并行、间距按阻抗、蛇形等长
（选段+振幅由 AI 给，几何整形确定性生成）。本测试以全连接为先，
等长精修如实报告做到什么程度。

## F5 铺铜

```powershell
# 生成铺铜几何（决策归 AI：GND 必铺；电源按决策书 --power）
python pcb-fable/scripts/make_pours.py --model work/model_ai.json --out work/pour-plan.json `
  --gnd-layers 1,2,15,18 --inset 20 --power "3V3:1,2"   # --power 仅当决策书论证通过
# GND 缝合过孔（必需！router 跳过 GND→无 GND 孔→四层铺铜成孤岛，connGnd 清不掉）
python pcb-fable/scripts/gnd_stitch.py --model work/model_ai.json --plan work/route-plan-snap.json `
  --pours work/pour-plan.json --out work/pour-plan-stitched.json --grid 150
node pcb-fable/scripts/apply_routes.js --session $S --plan work/pour-plan-stitched.json
node pcb-fable/scripts/gate_count.js --session $S --pcb $P --baseline work/gate-baseline.json --out work/gate-F5.json
```
- pour polygon 用板框内缩（留板边 clearance）；内层地整层矩形。
- **GND 缝合过孔不可省**：网格 ~150mil + 底面 GND pad 环候选，逐孔对全板异网铜
  clearance 校验。密集 BGA 区孔位可能被信号铜挡（拥塞症状，先解信号拥塞）。
- `rebuildCopperRegion` 后**必须复查**：全板飞线 = 0（含 GND）∧ DRC ERROR = 0。
- 铺铜后同网断连暴增 → 先 rebuild 再判（stale 坑）。
- 检查铜皮细丝/孤岛（DFM 分诊：修或写明忽略理由）。
- **PLANE 层禁打异网过孔**（官方缺陷：不挖 anti-pad）；换层走外层。

## 禁止
- GND 走走线（必须铺铜）。
- 电源铺铜无论证。
- 拿路由器 stats / `--no-gate` 当通过。
- 布完不查飞线/DRC 就宣布完成。
- 用换层跳线给死胡同打补丁而不考虑 rip-up / 布局回退。