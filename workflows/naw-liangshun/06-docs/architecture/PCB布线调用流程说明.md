# AI、工作流与嘉立创 EDA 的关系

**AI 负责理解需求和调用入口，工作流负责执行规则、计算布局布线路径和验收，嘉立创 EDA 负责按指定几何生成工程、重建铺铜并运行原生 DRC。**

![AI、工作流、嘉立创 EDA 三者关系与执行流程（1920×1920，1∶1）](PCB三者关系-1比1.png)

以下为 2026-10-27 当前正式入口的分工；使用支持 Mermaid 的 Markdown 预览器查看流程图。

```mermaid
flowchart LR
    subgraph AI["① AI：DeepSeek / Codex"]
        direction TB
        A1["理解你的需求<br/>读取 Skill 和工作流说明"]
        A2["准备本项目任务和约束 JSON<br/>源工程、板框、层数、线宽等"]
        A3["调用固定入口<br/>pcb-task plan / run / status"]
        A4["读取真实结果和证据<br/>向你报告完成情况或失败原因"]
        A1 --> A2 --> A3
    end

    subgraph WF["② 工作流：本地程序与算法"]
        direction TB
        W1["校验输入和规则<br/>复制隔离工程、核对源网表"]
        W2["计算布局<br/>接口方向、固定位置、芯片出口"]
        W3["计算线路<br/>迷宫搜索、换层、局部拆线重布<br/>输出线段端点、铜层、线宽和孔位"]
        W4["独立验收实际结果<br/>连通、净空、线宽、泪滴、网表<br/>结合冷开原生 DRC 判断是否通过"]
        W5["保留工程、日志和证据<br/>失败也保留，不能伪报成功"]
    end

    subgraph EDA["③ 嘉立创 EDA：CLI / API"]
        direction TB
        E1["打开隔离副本、导入器件<br/>返回真实封装、焊盘和网络"]
        E2["按工作流坐标放置器件<br/>读回实际位置和焊盘"]
        E3["按工作流坐标创建走线和过孔<br/>创建并重建铺铜、写入泪滴"]
        E4["保存工程、运行原生 DRC<br/>关闭写会话后冷开复查"]
    end

    A3 -->|"任务与约束"| W1
    W1 -->|"通过 CLI 操作副本"| E1
    E1 -->|"真实几何数据"| W2
    W2 -->|"位置、朝向、装配面"| E2
    E2 -->|"实际布局读回"| W3
    W3 -->|"明确的线段和过孔坐标"| E3
    E3 --> E4
    E4 -->|"实际铜箔、网表、DRC 结果"| W4
    W4 -->|"通过或失败都留档"| W5
    W5 -->|"状态、产物和证据"| A4
```

| 你关心的问题 | 当前正式入口的答案 |
|---|---|
| AI 是否逐根决定导线怎么走？ | 正式生成入口由程序计算路径，AI 负责准备输入、调用和解读结果。 |
| 工作流只有布线策略吗？ | 同时包含规则、策略、实际路径搜索、修复和验收算法。 |
| EDA 创建走线时接收什么？ | `Line.create(net, layer, x1, y1, x2, y2, width)`，接收已经算好的几何。 |
| 网络优先级传给谁？ | `priorityNets` 影响工作流内部评分，`routeFirstNets` 控制内部首布顺序。 |
| 什么时候由 EDA 自己算线路？ | 调用 `pcb_Document.autoRouting()` 时；仓库保留的原生补布分支默认关闭。 |
| 原生补布传了什么？ | `RoutingNets` 网络名、允许的层、保留旧铜等选项，未传逐网络优先级。 |

## 正式入口与试验路径

- **正式入口：**工作流 Node 迷宫算法计算路径，再调用 EDA 图元 API 写入。
- **本轮 DRC 0 试验：**Freerouting 计算主干，工作流修复和验收；精确线段还使用关闭副本后的原生文件适配，再由 EDA 重建、保存和冷开检查，尚未完整接入 DSH 正式入口。
- **原生补布分支：**工作流选择网络，EDA 的 `autoRouting()` 自己计算路径；默认关闭，当前不能依赖它自动续跑失败任务。

## 代码对应位置

- 正式计算入口：[pcb-route-worker.mjs](../../02-pcb-generator/assets/runtime/scripts/pcb-route-worker.mjs)
- 路径搜索：[p2-pcbmaze.mjs](../../02-pcb-generator/assets/runtime/scripts/p2-pcbmaze.mjs)
- 有界修复与验收：[pcb-route-repair.mjs](../../02-pcb-generator/assets/runtime/scripts/pcb-route-repair.mjs)
- EDA 线段和过孔写入：[pcb-apply-route.js](../../02-pcb-generator/assets/runtime/workflow/code/pcb-apply-route.js)
- 原生自动布线分支：[pcb-native-reroute.js](../../02-pcb-generator/assets/runtime/workflow/code/pcb-native-reroute.js)

**PCB 的 DRC 通过与源原理图的待审问题分别报告；任何步骤失败，都不能由 AI 自行改收据或关闭必需检查来宣称完成。**
