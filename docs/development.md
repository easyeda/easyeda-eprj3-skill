# 开发/进阶参考

普通用户只需按 [`README.md`](../README.md) 的描述与 AI 对话即可，无需阅读本文档。本文档面向想手动调用脚本、扩展 skill 或了解工程结构的开发者。

## 仓库结构

```
easyeda-eprj3-skill/
├── SKILL.md               ← AI 助手入口
├── README.md              ← 用户入口
├── CHANGELOG.md           ← 版本记录
├── package.json
├── scripts/               ← 所有脚本
│   ├── init.js
│   ├── add-symbol.js
│   ├── add-footprint.js
│   ├── add-wire.js
│   ├── add-netlabel.js
│   ├── add-text.js
│   ├── add-shape.js
│   ├── add-pcb-text.js
│   ├── add-pcb-shape.js
│   ├── add-pcb-text.js
│   ├── add-region.js
│   ├── set-refdes.js
│   ├── load-library.js
│   ├── generate-symbol.js
│   ├── generate-footprint.js
│   ├── validate.js
│   ├── cleanup.js
│   ├── open.js
│   └── lib/               ← 共享读写模块
├── templates/library/     ← 通用预设（符号/封装，无型号）
├── docs/                  ← 格式说明
└── test/                  ← 回归测试
```

## 脚本速查

| 命令 | 作用 |
|---|---|
| `node scripts/init.js` | 新建 `.eprj3` 工程（原理图 + PCB） |
| `node scripts/load-library.js list/show/remove` | 查看/管理内置库 |
| `node scripts/add-symbol.js` | 放置原理图符号、电源、端口 |
| `node scripts/add-footprint.js` | 放置 PCB 封装并绑定焊盘网络 |
| `node scripts/add-wire.js` | 画原理图导线 |
| `node scripts/add-netlabel.js` | 放置网络标签 |
| `node scripts/add-text.js` | 原理图文本 |
| `node scripts/add-shape.js` | 原理图图形（矩形/多边形/圆等） |
| `node scripts/add-pcb-shape.js` | PCB 图形 |
| `node scripts/add-pcb-text.js` | PCB 文本 |
| `node scripts/add-region.js` | 禁止区域 |
| `node scripts/set-refdes.js` | 设置/重排位号 |
| `node scripts/generate-symbol.js` | 从引脚定义生成临时符号 |
| `node scripts/generate-footprint.js` | 从焊盘定义生成临时封装 |
| `node scripts/validate.js` | 验证工程格式 |
| `node scripts/erc.js` | 电气规则检查（E001–E007） |
| `node scripts/intent.js` | 设计意图门禁（极性/去耦/分压比，I001–I006） |
| `node scripts/lint-layout.js` | 原理图布局审查（L001–L010） |
| `node scripts/drc.js` | PCB 检查（D001–D014，含 DFM）。独立运行默认按铜线判断模式；完整布线复核用 `--routed`，仅布局草稿用 `--placed-only`（跳过 D004/D006）。 |
| `node scripts/netlist.js` | 网表：`--json`/`--pcb` 查看实际连通；`--design`/`--gen` + `--audit <file>` 写自包含网表审计包（spec↔built + 机械比对 + 复核清单），交给不继承上下文的子 agent 复核 |
| `node scripts/report.js` | 生成 `project-report.md`（概述/功能描述/功能特性/BOM/信号框架图/电源树/网络/门禁/遗留/建议；`--report build.json` 回填门禁结果与官方封装名） |
| `node scripts/autofix.js` | 机械修复：NC、补去耦电容 |
| `node scripts/build.js` | 写入 AI 布局布线并检查；`--geometry` 查看引脚/焊盘；`--plan` 预检 |
| `node scripts/intake.js` | 需求采集：`template`/`fields`/`check`（追问协议）/`resolve`（recipe 选型 + 电源链推导 + 线宽注记，选型结果缓存于 `.cache/`） |
| `node scripts/recipe.js` | 子电路模板 list/show/apply（与 intake 共用 `scripts/lib/merge.js` 合并引擎） |
| `node scripts/eval.js` | 回归基准（`--diff` 对比历史、`--design` 度量新设计；逐案记录 ~tokens 与秒数） |
| `node scripts/depcheck.js` | 自研合规扫描：全部 require/import 必须是 Node 内置或本仓库相对路径（`npm run depcheck`） |
| `node scripts/cleanup.js` | 清理临时生成的库文件 |
| `node scripts/open.js` | 打开工程：默认交给系统文件关联（等价双击 `.eprj3`），`--client` 可指定 exe。**唯一会弹出客户端界面的脚本**——它是构建完成后的默认最后一步；构建过程本身无头 |

## 脚本用法示例

如果你不想通过 AI，也可以手动按下面流程执行。所有坐标单位为 mil。

### 1. 初始化工程

```bash
node scripts/init.js --dir ./myboard --name myboard
```

可用 `--board-w 4000 --board-h 3000` 指定板框尺寸。

### 2. 查看预设库

```bash
node scripts/load-library.js list
```

### 3. 放置原理图符号、电源或端口

```bash
node scripts/add-symbol.js --dir ./myboard --sch Schematic1 --sheet P1 --symbol RES --footprint R0603 --x 300 --y -440
node scripts/add-symbol.js --dir ./myboard --sch Schematic1 --sheet P1 --symbol VCC --x 300 --y -500
```

### 4. 连线并标注网络

```bash
node scripts/add-wire.js --dir ./myboard --sch Schematic1 --sheet P1 --segs "300,-420,300,-380" --net SIG
node scripts/add-netlabel.js --dir ./myboard --sch Schematic1 --sheet P1 --net SIG --at 300,-400
```

### 5. 整理位号

```bash
node scripts/set-refdes.js renumber --dir ./myboard --sch Schematic1 --sheet P1 --prefix R
```

### 6. PCB 布局布线

按 [AI 布局布线](ai-layout.md) 编写明确坐标、铜层、线宽、走线拐点和过孔。构建器不再自动摆放或走线。

### 7. 验证并打开

```bash
node scripts/validate.js --dir ./myboard
node scripts/open.js open --dir ./myboard
```

可运行的完整示例见 `test/fixtures/blink.json` 与 `test/fixtures/ai-resistor-link.json`（2.2.9 契约的最小 authored 工程）；预设模板的放置形状见 `templates/library/footprint/README.md`。

## 测试

```bash
npm test        # 基础、构建、文档示例、DFM、布局布线、3D 离线检查和依赖扫描
npm run test:corpus  # 单独运行合法/非法语料
```

- `node test/smoke.js`：生成临时工程做断言，确认格式符合官方示例约定（条数以 `npm test` 输出为准）。
- `node test/pipeline.js`：声明式构建链路（design.json → build → 五门禁）回归（条数以 `npm test` 输出为准）。
- `node test/docs.js`：对照标准 `--help` 检查文档中的选项及取值，用内置样例执行 Skill 中的构建、网表审计和报告命令，在模拟客户端中检查 `eda.js run` 的传参示例。
- `node test/dfm.js`：DFM 规则 D009–D012 的触发/不触发/边界断言（阈值 override、score 扣减、真实产物零新增）。
- `node test/corpus.js`：**合法/非法语料**——真实构建链产出合法基线，再对副本做最小篡改（`test/corpus/*.json` 声明清单），断言 validate/erc/lint/drc 必须按 `expect` 报出对应 code；检查器抓不到的变体标 `expect:{leak:true}` 记为已知盲区（`--probe` 重新观察实际输出以维护清单）。
- `node scripts/depcheck.js`：全仓 `.js` 的 require/import 只允许 Node 内置与本仓库相对路径；`package.json` 依赖字段必须为空；无 `node_modules/`。

## 迭代协议：让每次失败都让 skill 变好

本 skill 的改进是闭环的：**失败案例 → 最小复现 → 规则/参数沉淀 → 回归保护**。发现新的失败模式时按下面三步走：

### 1. 新错误模式 → 新检查规则 + 最小复现 case

1. 把触发问题的 design.json 缩到最小，放进 `test/fixtures/`（或直接写进 test 断言）。
2. 在 `scripts/lib/{erc,intent,lint,drc}.js` 加一条能抓住它的规则（每个 finding 必须带 `fix` 字段——告诉 agent 怎么改 design）。
3. 跑 `node scripts/eval.js`：确认新 case 从 FAIL 变 PASS，且已有 case 无回归（`--diff` 对比上次，token/秒数回归同样可见）。

### 2. 可复用电路 → recipe（带 params）

一段电路被第二次手写时，就应该变成 recipe：

1. 从最接近的现有 recipe 复制，改成新电路；把阻容、频率、电压这些每次会变的值提为 `params`（见 `recipe/ldo-3v3.json` 的写法）。
2. `node scripts/recipe.js list` 确认能列出；`recipe.js show <name>` 能看到 parts/nets。
3. `eval.js` 默认只构建 `test/fixtures/*.json`。要覆盖新模板，先补全几何并加入该目录，或用 `--design <file>` 单独测试完整设计。

### 3. 每次改脚本 → eval 对比基线

```bash
node scripts/eval.js --all --diff   # 跑全部 case 并与上一次历史对比
node scripts/eval.js --diff --since 2 # 只对比：最近一次 vs 倒数第二次
node scripts/eval.js --diff         # 只对比最近两次，不重新构建
node scripts/eval.js --design my-new-design.json   # 用同一把尺子度量新设计
```

`eval/history.jsonl` 是唯一的真相来源：分数回归（lint/drc 下降、用例从 PASS 变 FAIL）必须先修复再提交。版本号与 CHANGELOG 按 `CHANGELOG.md` 顶部约定同步。

### 决策速查（写给 agent 的"少思考"表）

| 问题 | 答案 |
| --- | --- |
| `board` 尺寸不确定？ | 可以先用 `--geometry` 查看几何。预检或生成 PCB 前必须填写 `board.width` 和 `board.height`（正数，单位 mil），不会自动扩板。仅生成原理图时用 `pcb: false` 或 `--schematic-only`，无需填写板框。 |
| 什么时候降 `pcb.rules`？ | 0.5mm pitch（QFN/QFP/USB-C）→ `clearance 6, trackWidth 6`；常规 0603 → 默认（这些值是 DRC 判放置与导入铜的下限，不再有路由器参数） |
| 电源线多宽？ | 用 `nets: { "<电源网>": { "width": 30 } }` 声明该网线宽下限（示例值，mil），按实际电流、铜厚和温升要求复核。 |
| 未用引脚怎么接？ | 全部映射到 `"NC"`——ERC 会放行 |
| IC 没去耦电容？ | `node scripts/autofix.js --design <file> --diff` 先看差异（自动补 100nF），确认后再去掉 `--diff` 写入 |
| 封装库里没有？ | `"footprint": { "auto": "LQFP48" }`（SOP/QFN/DIP/HDR/SOT23-5/USB-C 等都支持）或手写 inline pads |
| 电路原理怎么保证？ | `parts[].polarity` + `expect` 块（decoupling/pairs/valueRange/divider），第五道门禁查 |
| 用户只给了一句话需求？ | `intake.js check --req req.json` 确认需求，`intake.js resolve --req req.json --out design.json` 生成电路定义。先查几何并补全原理图、板框和 PCB 布局布线，再按 [SKILL.md](../SKILL.md) 预检和构建。 |
| 交付板要布线/铺铜怎么办？ | AI 按几何规范编写走线；用客户端填充明确指定的铜区并复查 |
| DRC 一片 D001？ | 核对报告指出的异网焊盘、走线和过孔，按实际工艺间距修正布局或走线。不要用 `--force` 覆盖要保留的客户端改动。 |
| LDO 该接输入轨还是上一级的 5V？ | 接"高于自身输出的最近轨"（12V→buck→5V→ldo→3V3）；intake 的 upstream 推导已处理，压差过大只告警不改 BOM |
| 构建前想给用户过目？ | `build.js --plan` 不生成目标工程。纯本地器件会在临时目录预演；系统库器件只预检几何，客户端导入与完整检查要等正式构建。 |
| 怎么证明零第三方依赖？ | `node scripts/depcheck.js`（`npm run depcheck`，已串进 `npm test`） |

## 库数据（2.x：没有本地缓存，全部走客户端）

> **库策略（用户规定）：** `templates/library/` 只放通用、高频、**无型号**的条目
> （电阻/电容/电感/二极管/LED/测试点/电源标志/网络端口/常见封装）。带具体型号的
> 器件不再下载、不再缓存：构建时通过 EDA 客户端 CLI 解析器件几何，并由客户端
> 放置官方符号/封装实例。
>
> 因此 `fetch-lcsc.js`、`icdirs.js`、`.cache/ic`、`~/.easyeda-eprj3/ic` 已在 2.x
> 移除；构建需要 LCEDA Pro / EasyEDA Pro **V4.1.94+** 在运行（`eda.js doctor`）。

| 需要 | 做法 |
|---|---|
| 按型号找器件 | 设计里写 `"ic": "<系统库器件名>"`，或用 `node scripts/eda.js search --q LM358` 查型号、`node scripts/eda.js search --lcsc C7950` 查编号 |
| 精确 LCSC 编号 | 设计里加 `"lcsc": "C12345"` |
| 库都查不到 | 自建 inline 符号 + `{auto}` 封装，按 datasheet 与用户确认，并声明 `pinoutSource` |

实现位置：`scripts/lib/cli-lib.js`（`resolveDevices` 取几何、`placeInstances`
在客户端放符号/封装并连焊盘网络），`build.js` 在写完骨架后调用一次。

自建条目只用于“客户端库里确实没有”的器件：按 datasheet 画 inline 符号 +
`{auto}` 封装，与用户确认后写入设计并声明 `pinoutSource`。不再直接访问
LCSC/EasyEDA 的 HTTP 接口，也不再生成/维护本地 IC 条目文件；同一提交内若
新增了自建封装家族常数，仍要更新 [footprint-evidence.md](footprint-evidence.md)
出处表与 `test/dfm.js` 断言。

## 进阶文档

- `docs/format-reference.md`：`.eprj3` 内部格式参考。
- `SKILL.md`：给 AI 助手看的完整工作流。
- `CHANGELOG.md`：版本变更记录。

## 许可

MIT。详见 `LICENSE`。
