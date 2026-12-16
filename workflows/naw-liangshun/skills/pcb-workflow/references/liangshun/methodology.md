# Fable 5.2 电路设计方法论 — 提炼与出处

正本：Anthropic Research, *Claude electronics design*
(https://www.anthropic.com/research/claude-electronics-design)。
Anthropic 与 Diode Computers（电路板设计制造公司）合作，让 Fable 5.2 设计三个设备：
USB 扬声器电话（speakerphone）、语音助手 Hub、掌上电子宠物（virtual pet）。
提示极简、只给方向（如 "clean up the schematic"、"continue"）。
Diode 组装板子并在 Claude 指导下跑固件。**三块原型全部工作、无需电路修复**，
连续使用数周仍正常；工厂直接按 Claude 的文件生产、**零修订轮次**
（Diode 团队说这出乎意料——工厂通常要多轮迭代）。

基准：Diode PCB Gym（剥去布局的板上做元件摆放/重布）Fable 5.2 = **69%** vs Fable 5 = 25%；
BenchCAD 2.1 = 83.5%（约为 Fable 5.1 的两倍）。

## 一、端到端流程（每个设备都走）

1. 写设备规格（device specifications）
2. 画可视化原理图
3. 选元件在 PCB 上的位置
4. 布铜连接
5. 设计 3D 打印外壳（写 CAD 建模代码）
6. 写固件
7. 准备零件清单

→ **迁移**：本 skill 的 F1（规格/读板）→ F2（布局）→ F4/F5（布线/铺铜）→ F6（验收）。
先规格后动手是 Fable 与早期模型的分水岭之一。

## 二、布局布线方法（原文要点）

- **优先级布线**："Routed critical connections first—high-speed signals, high
  currents, and noise-sensitive nets." → 本 skill F3 网分类 + F4 关键网先行。
- **差分对**：Hub 的 USB/以太网，一次布一对，等长、间距正确，加蛇形（zigzag）
  补偿同步信号到达。→ router 之外的人工精修步骤（routing.md §差分对）。
- **电源布局**：电源器件按效率摆放。→ 读板时推导电源域与电流路径。
- **四层板策略**（speakerphone）：地层、网格地/电源、背面触摸轮电极；
  触摸轮下所有信号走同一层（过孔会刺穿电极）；**选芯片引脚分配使走线不交叉**；
  蓝牙天线区在**每一层**都禁铜禁孔。→ keepout 全层铁律；层分配约束跟踪。
- **回流路径**（Hub）：背面高速走线对应的电源层上加接地铜区，给信号就近回流、
  降干扰。→ 铺铜决策不只是连通，还要考虑回流（routing.md §铺铜决策）。

## 三、迭代与自我修正（最关键的差异）

早期模型产出 "95% complete but still unusable" 的板且很少修正。
Fable 5.2 **无需提示就改变路线**：

- speakerphone：把两颗芯片的信号重分配到不同引脚，让触摸控制下走线 staying on
  one layer；后来**交换可互换引脚、重摆整个板角**，而不是用换层跳线打补丁。
- Hub：看到走线 "getting too tangled to trace visually"，决定
  **"rip these traces [tracks] and start fresh"**——删除重布**几十次**。
-  stated reasoning："That's risky placement under a bottom-port MEMS mic, even if
  clearance is technically fine"——于是重布两个相同麦克风封装的走线。
  → **几何合规 ≠ 工程合理**；DRC 过了也可能要重做。

→ **迁移**：原则 5（敢于推倒重来）+ 布局↔布线协同回退 + rip-up 触发记录。
本 skill 的 `apply_routes.js clearCopper` 与 `router.py --passes` 是机制化支撑。
注意：本测试网表固定，**不做引脚重分配**（Fable 的引脚交换自由度在此不可用），
等价自由度是：元件位置/朝向/层分配/拓扑/铺铜。

## 四、工具（自写路由器）

- 起步用 Diode 提供的 KiCad 内置路由器：**一步一条线**，对 Hub 的 100-pin
  连接器长走线太慢。
- Claude **约半小时自写 grid-based 搜索算法**；之后每条长走线 ~1 秒。
- 发现音频时钟线离以太网线太近 → **改路由器**给敏感网更大 clearance。
- 查制造商 datasheet 做器件级决策（宠物无电池问题：读充电器 datasheet，
  判断 USB 供电可行、预测充电 LED 会闪——因为充电器持续给代替电池的电容充电）。

→ **迁移**：原则 6。`router.py` 是该思路的工程化：8 连通 45° A*、过孔代价、
按网类 clearance/线宽、rip-up 多轮。**参数按板调**（敏感网加 clearance 就是
Fable 改路由器的同款动作）。datasheet 决策 → 读板时查关键器件手册。

## 五、约束跟踪与机械集成

- 写代码验证 3D 板模型装入外壳无碰撞；发现扬声器电话板不能直插
  （静音开关撞后壁）→ 算出 ~25° 倾斜安装、3D 验证、写进装配说明。
- 算出 Hub 的 25mm 麦克风端口在 ~3.4kHz 谐振（"right in the voice band"）→
  楔形外壳把端口缩到 ~10mm、谐振升到 ~8.9kHz。
- 固件级约束：扬声器电话固件随音量调暗 LED 环以守住设计电流限。

→ **迁移**：约束跨域跟踪（电气/机械/热/装配）。本 skill 聚焦板级，
机械约束体现为：板框/安装孔/连接器朝向/边缘可达性，读板阶段显式列出。

## 六、制造（DFM 与 sourcing）

Claude 自己跑 DFM 与零件 sourcing 检查并**分诊**：
- **修**：Hub 上 6 处被标太薄的阻焊细丝——加宽阻焊开窗、不动器件。
- **正确地忽略**：一个刻意的地-地连接被标错误——Claude 推理不影响性能。

→ **迁移**：原则 7 的 DFM 分诊表（修什么/忽略什么/为什么），交付报告必报。

## 七、失败模式与教训（早期模型）

- 基础摆放失败：支撑器件离芯片太远、连接器朝向错。
- 无法修正死胡同布局。
- Fable 的改进：**几何推理**做摆放/布线、**愿意放弃重做**、
  **跨域约束跟踪**、**真实可制造性意识**。

## 八、局限（如实标注）

三块板**缺电气验证、天线调谐、热测试、认证**，不为量产设计；
Claude 未接测试设备/制造机器，Diode 工程师物理搭建测试。
Anthropic 下一步：更密更快更复杂的板、仿真检查、从成品测量学习。

→ **迁移**：本 skill 的"完成"= 数据门禁全过 + 视觉合理，**不等于**电气验证通过。
交付报告必须声明这一边界，不夸大。