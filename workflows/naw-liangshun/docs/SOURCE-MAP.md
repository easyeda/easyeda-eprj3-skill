# Naw 与 LiangShun 融合范围

本表描述当前实现，不把原目录逐文件复制视为能力融合。原作者为 LiangShun，授权由用户确认。逐文件来源路径、原始与适配 SHA-256 见 [fusion-sources.json](fusion-sources.json)。

| 来源 | 接入与处置 |
|---|---|
| fable-pcb-layout-v2：算法型 Skill | 保留 place、floorplan、macro_enum 及几何/规格内核，经 fusion-layout 的 JSON operations 进入 suggest；宏候选仅排序，选定后重新准入 |
| pcb-fable：方法论与布线实现 | 保留布局/读板/布线方法；router.py 经有界离线 worker 计算双端新网候选，再经统一路径、过孔与连通检查 |
| 根 SKILL.md（pcb-placement）：纯提示词 | 作为 placement-method.md 来源参考，整理为布局检查清单；不扩张执行权限 |
| Naw 交互工作流 | 保留原理图/网表输入、独立副本、身份/哈希/预算、逐件布局、路径、地铜、蛇形补偿、位号、恢复、保存、冷开与验收 |
| 几何约定、服务轴线、关系候选、通道容量、显式配对/等长 | 通过 geometry_audit、service_axis、relation、corridor_capacity、pair_audit 接入 suggest |
| snap_endpoints、地孔/铺铜、解析、渲染、质量与验收 | 复用 Naw 等价实现，不再接第二套弱检查或直接写板器 |
| bridge/apply/write、旧 patch/replay、可选旧启发式 | 不导入执行路径；避免绕开统一准入、归属、预算和读回 |
| 工程师参考板、examples/z1、compare_layout | 不读取或采用布局答案，不进入导出 |
| 历史任务、运行证据、真实 STM32/FPGA 板、嵌套 Git 仓库 | 不公开导出；缺材料的历史验收为 NOT_RUN，不算通过 |

保留本流程自生成的六器件滤波与显式合成样例，用于离线回归，不是客户工程或制造交付。复用功能不等于 B 原脚本逐份迁入，也不表示所有板型都可布通。

## 使用和维护

主入口见 [FUSION.md](FUSION.md)。选候选与自定义动作使用相同检查；宏布局、纯几何诊断和离线路由都不是已写入的 PCB。旧方法文档中的 CLI、参考板比较和默认经验门槛不得覆盖主 Skill 和 AGENTS.md。

Node 24+；网格路由另需 Python 3.10+ 标准库，可通过 PCB_PYTHON 指定解释器。缺依赖显式失败。真实 EDA 验证、差分阻抗/回流、机械操作空间和制造审查必须另提供当前任务证据。
