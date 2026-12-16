# F2 布局操作手册

前置：F1 reasoning card 已落盘。所有命令在 work 目录执行；
`S=<sessionId>`、`P=PCB_7021`（目标板）、工程副本路径已知。

## 步骤

### 1. 提取 + 渲染基线
```powershell
node pcb-fable/scripts/extract_model.js --session $S --pcb $P --out work/model_ai.json
python pcb-fable/scripts/render_board.py work/model_ai.json work/lay_top.png --title "AI top"
python pcb-fable/scripts/render_board.py work/model_ai.json work/lay_bot.png --bottom --title "AI bottom"
```
人工参照板同样提取渲染（只读，绝不改）。**看渲染图**再动手。

### 2. 写布局计划（AI 逐项给常量 + 理由）
`work/layout-plan.json`：
```json
{ "pcb": "PCB_7021",
  "components": [ {"refdes":"U7","x":1210,"y":1530,"angle":0,"layerId":1}, ... ] }
```
顺序与理由（写进 reasoning card）：
1. **机械锚点**：安装孔（若有）、边缘连接器（CN1/CN2/CN3/USB1）——
   贴边、朝向按插拔方向；连接器放哪条边由 reasoning card 的边缘选择决定。
2. **重力中心**：U7 居中；U5 DDR 紧邻其侧、字节组焊盘相对。
3. **功能模块**：重复电源模块按相同骨架做阵列（origin + 相对 dx/dy/angle/side
   一致）；每路 IC/电感/电容相对位置照骨架。
4. **卫星件**：去耦电容贴各自电源脚（BGA 去耦放底面正下方）；
   晶振贴 IC；端接/LED/按键按功能就近 + 边缘可达。

**坐标怎么来**：从板框尺寸 + 模块包络 + 通道宽度**算**，不猜。
BGA 扇出通道：焊盘间隙 vs (线宽+2×clearance) 先算清楚（0.8mm BGA：
间隙≈15.8mil，4mil 线+5mil clearance×2=14mil 可过）。
模块间距留出布线通道（主芯片–DDR 间、阵列间）。

### 3. 落盘 + 回读
```powershell
node pcb-fable/scripts/apply_layout.js --session $S --plan work/layout-plan.json --out work/lay-apply.json
```
回读不一致 = 硬失败，修计划重跑，不手工拖。

### 4. 视觉闭环（Fable 原则 4/5）
重新提取 + 渲染顶/底 → **看图**：
- 模块骨架是否一致？重力中心是否居中？边缘件朝向对不对？
- 飞线是否混乱（`gate.js --ignore-gnd` 看非 GND 飞线数；渲染 `--ratline`）？
- 去耦是否贴脚？BGA 背面电容是否就位？
不满意 → 改计划重落盘。**视觉混乱到布不通 = 回退布局**，不是硬布。

### 5. 出口门禁
- apply 回读一致（mismatches=0, missing=0）
- `compare_layout.py --ai ... --manual ...`：0 本体重叠、0 出板框
- 飞线 MST 总长 / 交叉数接近或优于人工板（同网表口径）
- 关键对邻接距离合理（U7–U5、晶振–IC、去耦–IC）
- 顶/底渲染图视觉合理（主代理亲自看）

## 迭代规则
- 每轮只改一类决策（一个模块/一组间距），重跑同口径对比，记录变化。
- 回退必须进 reasoning card 回退记录表（触发/改了什么/为什么）。
- 重复模块改一路骨架要同步所有同模块，除非有证据说明差异。
- 不锁定器件；连接器贴边是结果不是锁定理由。

## 禁止
- 跳过回读/门禁宣布完成。
- 从人工板抄坐标（板框不同，抄了也错；对标的是功能语法）。
- 把示例布局语法当规则套到别的板。