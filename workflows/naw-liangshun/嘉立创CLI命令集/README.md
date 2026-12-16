# 嘉立创 EDA 专业版 CLI / API 命令集

> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20
> 官方 For-AI 精简版：https://prodocs.lceda.cn/storage/texts/api/guide/cli-for-ai.md （已存档于 `_source/`）

本目录是嘉立创 EDA 专业版命令行客户端（`lceda-pro`，客户端 V4.1.60+）官方 CLI 文档的全量整理：**全部 CLI 命令 + 扩展 API + 工程文件格式**，按用途分 12 个模块存放。所有内容均取自官方文档原文，未添加臆测；官方未展开之处一律标注「文档未说明」。

## 模块目录

| 目录 | 模块 | 内容 |
|------|------|------|
| `01-CLI基础与全局` | CLI 基础 | CLI 定位与三层概念、安装与运行环境、返回值结构、`--help`/`--search`、`doctor` 端点探测 |
| `02-会话管理` | 会话 | `open`（建会话）、`session list/close/abort`、`stop`/`activate` |
| `03-代码执行invoke` | 核心能力 | `invoke` 在会话内执行 JS：选项、传参、代码约定、文件读写 |
| `04-API文档查询doc` | 自省查询 | `doc api`（类/方法/枚举签名）、`doc external`、`doc format`（文件格式类型） |
| `05-MCP服务器模式` | AI 接入 | `--mcp stdio` / `--mcp http`，直接作为 AI 编程助手工具 |
| `06-扩展API-工程与文档树` | DMT_ 类 | DMT_Project / Board / Schematic / Pcb / EditorControl |
| `07-扩展API-器件库` | LIB_ 类 | LIB_LibrariesList（系统库）、LIB_Device（搜器件，含立创编号） |
| `08-扩展API-原理图` | SCH_ 类 | 放置器件/网络标识、导线、DRC、网表/BOM/截图导出；坐标约定 10mil |
| `09-扩展API-PCB` | PCB_ 类 | 板框、导入变更、自动布局布线、DRC、Gerber/3D 导出；layerId 约定 |
| `10-扩展API-系统` | SYS_ 类 | SYS_FileSystem（工程目录读写）、SYS_Environment 等 |
| `11-工程文件格式eprj3` | 离线生成 | .eprj3 结构、记录格式、.esch2/.epcb2 手写方法与校验规则 |
| `12-实战流程与速查` | 实战 | 原理图/PCB 全流程串联实战、命令速查表、最佳实践 8 条 |

## 快速入口

- **第一次用**：读 `01-CLI基础与全局/00-总览与快速上手.md`，然后 `lceda-pro doctor` 确认端点。
- **想查某个类/方法**：`lceda-pro doc api --class-name <类名> [--method-name <方法>]`，每个方法都附带可直接运行的示例（详见 `04-API文档查询doc/01-doc-api.md`）。
- **想跑通一个完整设计**：照 `12-实战流程与速查/00-原理图全流程实战.md` 的 14 步走。
- **想让 AI 助手直接驱动**：`lceda-pro --mcp stdio`（见 `05-MCP服务器模式/`）。

## 素材存档（_source/）

| 文件 | 说明 |
|------|------|
| `cli.html` | 官方文档页原始 HTML（522KB） |
| `cli-fulltext.txt` | 正文提取文本（41K 字符） |
| `cli-for-ai.md` | 官方 For-AI 精简版 Markdown（56KB） |

## 说明

- 官方文档覆盖范围内的命令/方法均已收录；`stop`、`activate`、`doc external` 等官方仅一句话提及的命令，手册如实收录并注明文档未展开。
- 更完整的类/方法参考（数百个类）不在此页范围内，运行时用 `doc api` 在线查询，或访问官方 API 参考侧栏（类/枚举/接口）。
