> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# lceda-pro invoke

## 用途

在指定的会话内执行一段 JavaScript 代码。这是命令行客户端最核心的能力，通过它可以调用全部扩展 API。帮助原文描述：Invoke a registered function by extension id + name（按扩展 ID + 函数名调用一个已注册的函数；源代码运行于编辑器命令空间，省略 extUuid 时以独立脚本权限运行）。

## 语法

```shell
lceda-pro invoke --session <undefined> [--code <undefined>] [--fn <undefined>]
                 [--args <undefined>] [--ext-uuid <undefined>] [--timeout <undefined>]
```

（`Usage` 中的 `<undefined>` 为帮助原文的占位写法，表示该参数需要调用者自行传入。）

## 选项/参数

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `--session` | string 或正整数 | 会话 ID |
| `--code` | string | 源代码片段（异步函数体），通过 `__CLI__.args` 读取参数 |
| `--fn` | string | 函数名（默认：`run`） |
| `--args` | string（JSON 文本） | 调用参数，以 JSON 文本传入，在代码内通过 `__CLI__.args` 访问 |
| `--ext-uuid` | string | 扩展 ID（可选；省略时以独立脚本权限运行） |
| `--timeout` | integer（取值范围 1-1800000） | 单次调用的超时预算（毫秒），默认 `60000` |

常用选项的补充说明（官方文档）：

| 选项 | 说明 |
| --- | --- |
| `--ext-uuid eda` | 以编辑器内置扩展的身份运行，可获得完整的外部交互权限（读写本地文件、访问系统接口等），推荐始终附加 |
| `--timeout <ms>` | 单次调用的超时时间，默认为 `60000`，最大为 `1800000`，批量操作或自动布线等耗时任务应适当调大 |

## 示例

### 基本用法

最简单的调用如下，代码的返回值将会被序列化为 JSON 并回传：

```shell
lceda-pro invoke --session <SESSION_ID> --code "return 1 + 1"
```

```json
{
	"ok": true,
	"value": 2,
	"logs": [],
	"durationMs": 4
}
```

### 使用代码文件

当代码较长时，将其直接写在命令行内难以维护，建议将其保存为 `.js` 文件后再传入：

```shell
cat > probe.js <<'EOF'
const out = {};
out.client = eda.sys_Environment.isClient();
out.version = eda.sys_Environment.getEditorCurrentVersion();
out.projectCount = (await eda.dmt_Project.getAllProjectsUuid()).length;
return out;
EOF

lceda-pro invoke --session $S --ext-uuid eda --code "$(cat probe.js)"
```

### 传递参数

通过 `--args` 可以向代码内传递 JSON 参数，代码内可通过 `__CLI__.args` 访问：

```shell
lceda-pro invoke --session $S --ext-uuid eda \
  --args '{"designator":"R1","x":1000,"y":800}' \
  --code 'const a = __CLI__.args; return a.designator + "@" + a.x + "," + a.y;'
```

```json
{
	"ok": true,
	"value": "R1@1000,800",
	"logs": [],
	"durationMs": 6
}
```

### 获取文件（File / Blob 转 Base64）

部分导出接口会返回 `File` 或 `Blob` 对象，例如截图、BOM、STEP、网表等。若需要将这些内容通过 JSON 传回，可以先将其转换为 Base64 字符串：

```javascript
function toB64(b) {
	return new Promise((res) => {
		const fr = new FileReader();
		fr.onload = () => res(String(fr.result).split(',')[1] || '');
		fr.readAsDataURL(b);
	});
}
```

以下示例获取原理图的 PNG 文件并转换为 Base64：

```javascript
const f = await eda.sch_ManufactureData.getPngFile('MySchematic', { width: 1400 });
return { name: f.name, size: f.size, b64: await toB64(f) };
```

### 写入文件（SYS_FileSystem 直接落盘）

更为省事的做法是直接使用 `SYS_FileSystem` 系列接口将文件写入工程目录：

```javascript
const f = await eda.pcb_ManufactureData.get3DFile('MyBoard', 'step', ['Component Model'], 'Outfit', true);
await eda.sys_FileSystem.saveFileToFileSystem(
	'C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/MyBoard.step',
	f,
	undefined,
	true
); // 第 4 个参数 force = true 表示覆盖
```

常用的文件系统接口如下：

| 接口 | 说明 |
| --- | --- |
| `saveFileToFileSystem(uri, file, fileName?, force?)` | 写入文件，`uri` 以 `/` 结尾表示为目录，否则表示完整的文件名 |
| `readFileFromFileSystem(uri)` | 读取文件，返回 `File` 对象 |
| `listFilesOfFileSystem(folderPath, recursive?)` | 列出目录内容 |
| `deleteFileInFileSystem(uri, force?)` | 删除文件 |
| `getProjectsPaths()` / `getEdaPath()` / `getLibrariesPaths()` | 获取各类根目录 |

## 返回值说明

本命令遵循所有 CLI 命令的统一 JSON 返回值结构：

| 字段 | 说明 |
| --- | --- |
| `ok` | 执行是否成功 |
| `value` | `--code` 中 `return` 的返回值经 JSON 序列化后的结果（示例 `return 1 + 1` 返回 `"value": 2`） |
| `logs` | 日志列表 |
| `durationMs` | 本次调用耗时（毫秒） |
| `error.code` / `error.message` | 失败时的错误码与错误信息 |

## 注意事项

### 代码约定

传入的代码会被视为一个异步函数体，因此需要遵循以下约定：

- 使用 `return` 返回结果，返回值将会被序列化为 JSON；
- 可以直接使用 `await`；
- 建议路径统一使用正斜杠（`C:/Users/...`），以避免在不同终端之间传递时出现转义问题。

```javascript
// 推荐的路径写法
const DIR = 'C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/';
```

### 权限与超时

- 执行 `invoke` 时始终附加 `--ext-uuid eda`，以确保获得完整的权限；不附加时许多 API 会失败（For-AI 文档将此列为第一条硬性规则）。省略 `extUuid` 时以独立脚本权限运行。
- 批量操作或自动布线等耗时任务应适当调大 `--timeout`。

### 实践建议（官方）

- 路径统一使用正斜杠，写入前确认目标位于 `APP_PROJECT_DIR` 目录内；
- 器件数量较多时，建议分批执行 `invoke`，每批 20 至 25 个，为超时留出余量；
- 修改完成后等待 5 至 10 秒再查询状态（DRC / 网表 / 渲染），以获取最终结果；
- 建议将每一步的关键返回值保存为 JSON 留档；
- 收尾时执行 `save()` 并在磁盘上核对产物；会话使用完毕后执行 `session close --destroy` 关闭。
