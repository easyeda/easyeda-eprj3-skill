# 通用 PCB 生成工作流

## 目标

只给器件选型和网络连接，生成可打开的嘉立创 EDA Pro 工程、原理图、PCB、DRC 证据和制造资料。

工作流不要求输入具体器件位置、板框坐标或走线折点。这些几何由算法在运行时计算。

## 数据流

1. 读取输入 JSON，校验器件和网络。
2. 按 LCSC 编号搜索并核对器件。
3. 创建 EPRJ3 工程。
4. 根据网表自动分块、摆放原理图并生成连线。
5. 创建 PCB、自动布局和自动布线。
6. 执行原生 DRC、逐引脚网表检查和制造资料导出。
7. 把报告和收据写入 `runtime/`，把交付工程写入 `output/`。

## 输入契约

必填：

- `components[].ref`
- `components[].part`
- `components[].lcsc`
- `components[].value`
- `nets[].name`
- `nets[].pins`

可选：

- `pcb.outline`
- `pcb.positions`
- `pcb.differentialNets`
- `pcb.equalLengthGroups`
- `pcb.layoutEngine`
- `wires`

`pcb.positions` 和 `wires` 只用于兼容已有输入。新工程不应依赖它们。差分网络和等长组也是可选输入；没有提供时，相应检查标为不适用，而不是使用固定工程网络。

## 通用性设计

- 分块按网表连通关系计算，不按固定位号列表。
- 主控按引脚数、网络拓扑和接口角色排序，不按固定器件名。
- 布局按器件尺寸、功能块和连接关系计算，不读取固定工程坐标。
- 布线使用 EDA 原生自动布线，输入只提供网表。
- 规则阈值来自 `references/design-rules/06-machine-readable-rules.json`，由 `01-workflow-engine/compile-rules.mjs` 编译。

## 运行产物

- `output/<工程名>/`：交付工程。
- `runtime/reports/<时间戳>/`：六阶段报告。
- `runtime/evidence/runs/<工程名>/receipt.json`：验收收据。

源码包和运行产物分离，复制工作区后不需要修改代码中的绝对路径。

## 环境

需要 Node.js 22 以上和嘉立创 EDA Pro。路径通过 `LCEDA_EXE`、`LCEDA_DATA_DIR`、`LCEDA_PROJECT_DIR` 或 `assets/runtime/workflow/config.json` 配置。

## 不包含

本工作流不包含 DSH 插件安装、插件 UI、插件打包、技能同步或固定复杂工程模板。