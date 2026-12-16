> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# PCB_Drc（PCB 设计规则检查类）

## 定位与调用路径

`PCB_Drc` 用于执行 PCB 设计规则检查。调用路径为 `eda.pcb_Drc`（源文档示例确认）。调用方式为在 `lceda-pro invoke` 的会话内执行：

```shell
lceda-pro invoke --session <SESSION_ID> --ext-uuid eda --code "const passed = await eda.pcb_Drc.check(true, false, false); return passed;"
```

> 提示：完整方法列表用 `lceda-pro doc api --class-name PCB_Drc` 查询；单个方法用 `lceda-pro doc api --class-name PCB_Drc --method-name <方法>` 查看完整签名与可运行示例。

## 方法速查表

| 方法 | 源文档中的用途 | 说明 |
| --- | --- | --- |
| `check` | 执行设计规则检查；布线完成后确认连通性 | 官方常用 API 表「PCB 检查」行所列方法；其余方法源文档未提及 |

## 关键方法详解：check

### 签名（依据源文档示例调用形态）

```javascript
const passed = await eda.pcb_Drc.check(true, false, false); // true 表示全部通过
```

| 位置 | 示例实参 | 说明 |
| --- | --- | --- |
| 第 1 参 | `true` | PCB 侧文档未单独说明；原理图侧同名方法第 1 参为 `strict`（严格模式，统一传 `true`），可作对照 |
| 第 2 参 | `false` | PCB 侧文档未单独说明；原理图侧第 2 参为 `userInterface`（是否呼出底部 DRC 面板，脚本内传 `false`） |
| 第 3 参 | `false` | PCB 侧文档未单独说明；原理图侧第 3 参为 `includeVerboseError`（传 `false` 仅返回是否全部通过） |

原理图侧 `SCH_Drc.check()` 的参数表（源文档原样，供对照 PCB 侧的同形调用）：

| 参数 | 说明 |
| --- | --- |
| `strict` | 严格模式，当前统一传入 `true` |
| `userInterface` | 是否呼出底部 DRC 面板，脚本内应传入 `false` |
| `includeVerboseError` | 传入 `true` 返回违规明细数组，传入 `false` 仅返回是否全部通过 |

### 源文档示例代码摘抄

```javascript
const passed = await eda.pcb_Drc.check(true, false, false); // true 表示全部通过
```

### 返回值

`check(true, false, false)` 返回是否全部通过（`true` 表示全部通过）。PCB 侧传 `true` 是否返回违规明细数组，源文档未说明。

## 注意事项

- **网表比对**：`PCB_Drc.check()` 除几何规则外，还会执行原理图与 PCB 之间的网表比对。只要保证 PCB 上的器件与焊盘网络和原理图一致，比对即可通过（源文档原文）。
- 布线完成后执行 `PCB_Drc.check()` 确认连通性（源文档流程：`autoRouting()` 之后 DRC）。
- 执行 DRC 前建议先 `save()` 并等待编辑器刷新（原理图侧经验：`save()` 后等 8 至 10 秒再执行 DRC，以便编辑器完成拓扑计算；PCB 侧同为「修改完成后等待 5 至 10 秒再查询状态」）。
- 该检查也是直接编写 `.epcb2` 文件后的复核手段之一：写入后复核器件数量、走线条数、`PCB_Net.getAllNetsName()`、PCB DRC 与渲染截图。
- `PCB_Drc` 类中还提供网络类、差分对、等长组、铺铜等能力（与 `DMT_Board`、`PCB_ManufactureData` 等类合计），可通过 `doc api` 逐个查阅。

# PCB_Net（PCB 网络类）

## 定位与调用路径

`PCB_Net` 用于查询 PCB 网络。调用路径按 `callPath` 规则为 `eda.pcb_Net`（源文档正文以 `PCB_Net.getAllNetsName()` 指称该方法，未展示完整调用语句）。调用方式为在 `lceda-pro invoke` 的会话内执行：

```shell
lceda-pro invoke --session <SESSION_ID> --ext-uuid eda --code "const nets = await eda.pcb_Net.getAllNetsName(); return nets;"
```

> 提示：完整方法列表用 `lceda-pro doc api --class-name PCB_Net` 查询；单个方法用 `lceda-pro doc api --class-name PCB_Net --method-name <方法>` 查看完整签名与可运行示例。

## 方法速查表

| 方法 | 源文档中的用途 | 说明 |
| --- | --- | --- |
| `getAllNetsName` | 直接编写 `.epcb2` 文件后的写盘复核手段之一 | 官方常用 API 表「PCB 检查」行所列方法；其余方法源文档未提及 |

## 关键方法详解：getAllNetsName

### 签名

```javascript
PCB_Net.getAllNetsName()
```

- 参数：源文档未说明；
- 返回值：源文档未说明（按方法名用于获取全部网络名；写盘复核场景中用于核对网络）。

### 源文档中的出现位置

在「直接生成工程文件」章节的 PCB 文件编写建议中（原文）：

> 写入后复核器件数量、走线条数、`PCB_Net.getAllNetsName()`、PCB DRC 与渲染截图。

## 注意事项

- `getAllNetsName()` 是写盘复核清单的组成部分：**器件数量、走线条数、网络名、PCB DRC、渲染截图** 应一并核对，数量不符时可将文件重新写入一次，编辑器会重新完整加载。
- 落盘后等待 10 至 15 秒再进行复核（源文档建议）。
- 手写 `.epcb2` 时网络由 `NET` 记录定义（一个网络一条记录），焊盘与网络的映射由 `PAD_NET` 记录承担——这两类记录与 `PCB_Net` 查询结果互为印证，格式细节见 [../11-工程文件格式eprj3/00-eprj3工程结构.md](../11-工程文件格式eprj3/00-eprj3工程结构.md)。
