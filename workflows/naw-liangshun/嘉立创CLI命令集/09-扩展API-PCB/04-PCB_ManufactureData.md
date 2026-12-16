> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# PCB_ManufactureData（PCB 制造数据导出类）

## 定位与调用路径

`PCB_ManufactureData` 用于导出 PCB 制造数据文件（Gerber、3D 文件等）。调用路径为 `eda.pcb_ManufactureData`（源文档示例确认）。调用方式为在 `lceda-pro invoke` 的会话内执行：

```shell
lceda-pro invoke --session <SESSION_ID> --ext-uuid eda --code "$(cat export_step.js)"
```

> 提示：完整方法列表用 `lceda-pro doc api --class-name PCB_ManufactureData` 查询；单个方法用 `lceda-pro doc api --class-name PCB_ManufactureData --method-name <方法>` 查看完整签名与可运行示例（每个方法均附带可直接运行的示例代码）。

## 方法速查表

| 方法 | 源文档中的用途 | 说明 |
| --- | --- | --- |
| `getGerberFile` | 导出 Gerber（官方常用 API 表「PCB 检查」行所列） | 签名/参数/返回值源文档未展示，用 `doc api` 查询 |
| `get3DFile` | 导出 3D 文件（STEP），返回 `File` 对象后落盘 | 源文档「写入文件」章节给出完整示例 |

其余导出能力（坐标文件、IPC-2581、ODB++、交互式 BOM 等）见下文「导出能力速查」。

## 关键方法详解

### get3DFile（导出 3D 文件）

#### 签名（依据源文档示例调用形态）

```javascript
await eda.pcb_ManufactureData.get3DFile('MyBoard', 'step', ['Component Model'], 'Outfit', true)
```

| 位置 | 示例实参 | 说明 |
| --- | --- | --- |
| 第 1 参 | `'MyBoard'` | 名称类实参，逐参数含义文档未说明 |
| 第 2 参 | `'step'` | 文件格式标识（STEP）；逐参数含义文档未说明 |
| 第 3 参 | `['Component Model']` | 逐参数含义文档未说明 |
| 第 4 参 | `'Outfit'` | 逐参数含义文档未说明 |
| 第 5 参 | `true` | 逐参数含义文档未说明 |

#### 源文档示例代码摘抄（「写入文件」章节原样）

```javascript
const f = await eda.pcb_ManufactureData.get3DFile('MyBoard', 'step', ['Component Model'], 'Outfit', true);
await eda.sys_FileSystem.saveFileToFileSystem(
	'C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/MyBoard.step',
	f,
	undefined,
	true
); // 第 4 个参数 force = true 表示覆盖
```

#### 返回值

返回 `File` 对象（源文档：部分导出接口会返回 `File` 或 `Blob` 对象，例如截图、BOM、STEP、网表等）。文件对象可直接交给 `sys_FileSystem.saveFileToFileSystem` 落盘。

### getGerberFile（导出 Gerber）

`getGerberFile` 仅在官方常用 API 表中以方法名列出（「PCB 检查」行：`check` `getGerberFile` `get3DFile` `getAllNetsName`），其签名、参数与返回值**文档未说明**，请用 `lceda-pro doc api --class-name PCB_ManufactureData --method-name getGerberFile` 查询。

### File / Blob 的两种落盘方式

源文档给出的通用处理方式（适用于本类返回 `File` / `Blob` 的导出接口）：

**方式一：`sys_FileSystem` 直接落盘（推荐）**

```javascript
const f = await eda.pcb_ManufactureData.get3DFile('MyBoard', 'step', ['Component Model'], 'Outfit', true);
await eda.sys_FileSystem.saveFileToFileSystem(
	'C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/MyBoard.step',
	f,
	undefined,
	true
);
```

常用文件系统接口（源文档原表）：

| 接口 | 说明 |
| --- | --- |
| `saveFileToFileSystem(uri, file, fileName?, force?)` | 写入文件，`uri` 以 `/` 结尾表示为目录，否则表示完整的文件名；第 4 参 `force = true` 表示覆盖 |
| `readFileFromFileSystem(uri)` | 读取文件，返回 `File` 对象 |
| `listFilesOfFileSystem(folderPath, recursive?)` | 列出目录内容 |
| `deleteFileInFileSystem(uri, force?)` | 删除文件 |
| `getProjectsPaths()` / `getEdaPath()` / `getLibrariesPaths()` | 获取各类根目录 |

**方式二：转 Base64 后经 JSON 回传**

若需要将文件内容通过 JSON 传回（例如交由脚本侧保存），先转换为 Base64 字符串：

```javascript
function toB64(b) {
	return new Promise((res) => {
		const fr = new FileReader();
		fr.onload = () => res(String(fr.result).split(',')[1] || '');
		fr.readAsDataURL(b);
	});
}
```

取用文件属性（源文档示例形态）：`f.name`（文件名）、`f.size`（字节数）、`await toB64(f)`（Base64 内容）。

## 导出能力速查

源文档原文：`DMT_Board`、`PCB_Drc`、`PCB_ManufactureData` 等类中还提供了**网络类、差分对、等长组、铺铜、Gerber、坐标文件、IPC-2581、ODB++、交互式 BOM 导出**等大量能力，可以通过 `doc api` 逐个查阅。

| 能力 | 归属（源文档表述） | 方法名 |
| --- | --- | --- |
| Gerber 导出 | `PCB_ManufactureData`（常用 API 表确认） | `getGerberFile` |
| 3D / STEP 导出 | `PCB_ManufactureData`（示例确认） | `get3DFile` |
| 坐标文件 / IPC-2581 / ODB++ / 交互式 BOM | `DMT_Board`、`PCB_Drc`、`PCB_ManufactureData` 等类 | 源文档未列出方法名，用 `doc api` 查询 `PCB_ManufactureData` 确认 |

## 注意事项

- 路径统一使用正斜杠（`C:/Users/...`），写入前确认目标位于 `APP_PROJECT_DIR` 目录内；将导出产物写入 `projects\<工程名>\` 目录下是较为省事的做法。
- 落盘后核对磁盘产物（源文档实践建议：收尾时执行 `save()` 并在磁盘上核对产物），导出文件的存在与大小可作为步骤证据留档。
- `.eprj3` 双向同步是即时的：编辑器保存后磁盘文件立即更新，导出前后均可读盘比对。
- 部分导出为耗时任务，必要时调大 `invoke` 的 `--timeout`（默认 `60000`，最大 `1800000`）。
- 坐标文件、IPC-2581、ODB++、交互式 BOM 的**方法名源文档未列出**，禁止凭猜测调用——一律以 `lceda-pro doc api --class-name PCB_ManufactureData` 的查询结果为准。
