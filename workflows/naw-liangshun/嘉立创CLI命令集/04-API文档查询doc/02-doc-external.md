> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# 命令名：lceda-pro doc external

## 用途

查询 `external` 命名空间，即**扩展注入的 API**。官方帮助输出（`lceda-pro --help`）中关于该命令的全部信息只有一句话：

```text
doc/              Query the editor API reference (eda / external / format)
    external        Query the external namespace (extension-injected API)
```

除此之外，官方文档（含 For-AI 文档与网页正文）未提供该命令的任何进一步说明，详细用法文档未展开。

## 语法

```shell
lceda-pro doc external
```

## 选项/参数

| 选项 | 说明 |
| --- | --- |
| （文档未说明） | 官方文档未提供 `doc external` 的选项列表，也未展示其 `--help` 输出 |

## 示例

源文档未提供 `doc external` 的调用示例与返回 JSON。依据官方文档「任意命令均可通过 `--help` 查看其用法」的总则，可执行：

```shell
lceda-pro doc external --help
```

其输出在源文档中未展示。

## 返回值说明

文档未说明。`doc/` 命令族遵循命令行客户端的统一 JSON 返回信封（`ok` / `value` / `logs` / `durationMs`，失败时为 `ok: false` + `error`），处理时仅需判断最外层 `ok` 字段；`value` 的具体结构取决于查询结果，源文档未展示。

## 注意事项

- 三个命名空间的分工：`doc api` 查询 `eda` 命名空间（编辑器静态 API），`doc external` 查询 `external` 命名空间（扩展注入的 API），`doc format` 查询设计文件格式规范。
- 源文档中的全部扩展 API 调用示例（`eda.dmt_Project.*`、`eda.sch_*`、`eda.pcb_*`、`eda.lib_*`、`eda.sys_*` 等）均基于 `eda` 命名空间，其文档通过 `doc api` 查询（见 [01-doc-api.md](01-doc-api.md)）。
- `external` 命名空间下具体包含哪些 API、如何查询其中某个扩展注入的 API，文档未说明。
