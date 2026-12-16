> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# lceda-pro --mcp stdio

## 用途

以 MCP（Model Context Protocol）服务器模式运行命令行客户端，从而直接作为 AI 编程助手的工具调用。`stdio` 模式适用于本地客户端场景（Claude Code / Cursor 等）。

## 语法

```shell
lceda-pro --mcp stdio
```

## 选项/参数

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `--mcp` | `stdio` \| `http` | 全局选项，启动 MCP 服务器；此处取 `stdio` |

其余参数文档未说明。

## 示例

```shell
# 本地客户端（Claude Code / Cursor 等）
lceda-pro --mcp stdio
```

## 返回值说明

文档未说明（该命令以前台服务方式运行，文档未给出返回值 JSON 示例）。

## 注意事项

- `--mcp` 是全局选项（`--help` 中列为 `--mcp stdio|http    Start MCP server`），不带子命令形式。

---

# lceda-pro --mcp http

## 用途

以 HTTP 服务方式运行 MCP 服务器，适用于远程 / 浏览器端 Agent 访问。

## 语法

```shell
lceda-pro --mcp http --port 3030 --token <token>
```

## 选项/参数

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `--mcp` | `stdio` \| `http` | 全局选项，启动 MCP 服务器；此处取 `http` |
| `--port` | 端口号 | HTTP 服务监听端口（官方示例中为 `3030`） |
| `--token` | string | 访问令牌（文档示例中以 `<token>` 占位） |

其余参数（如令牌的获取与配置方式、更多启动参数）文档未说明。

## 示例

```shell
# 远程 / 浏览器端 Agent
lceda-pro --mcp http --port 3030 --token <token>
```

## 返回值说明

文档未说明（该命令以前台服务方式运行，文档未给出返回值 JSON 示例）。

## 注意事项

- 两种 MCP 模式的适用场景对照：`stdio` 用于本地客户端（Claude Code / Cursor 等）；`http` 用于远程 / 浏览器端 Agent。
- 可通过 `lceda-pro --mcp --help` 查看 MCP 模式的帮助信息（官方文档给出的示例之一）。
