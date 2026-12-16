> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# SYS_FileSystem（文件系统）

## 定位与调用路径

- 官方「常用 API」速查表将 `SYS_FileSystem` 归入「文件」领域；`SYS_` 前缀领域说明为「系统（FileSystem / Dialog / Window / Setting / Environment / MessageBus）」。
- 官方示例中的调用形式为 `eda.sys_FileSystem.xxx(...)`。
- 完整方法列表请用 `lceda-pro doc api --class-name SYS_FileSystem` 查询；每个方法均附带可直接运行的示例代码。

## 读写范围

- 在半离线 / 全离线模式下，客户端数据目录位于 `%USERPROFILE%\Documents\LCEDA-Pro`，该目录下 `config.json` 中的 `APP_PROJECT_DIR` 为工程目录列表：

```json
"APP_PROJECT_DIR": [
	"C:\\Users\\username\\Documents\\LCEDA-Pro\\projects",
	"C:\\Users\\username\\Documents\\LCEDA-Pro\\example-projects"
]
```

- **SYS_FileSystem 系列接口的读写范围即为上述目录及其子目录**；可通过 `SYS_FileSystem.getProjectsPaths()` 在脚本内获取该路径列表。
- 官方建议：将导出产物写入 `projects\<工程名>\` 目录下是较为省事的做法。For-AI 文档的硬性规则：只在工程目录内写入，写入前确认目标位于 `APP_PROJECT_DIR` 中；路径统一使用正斜杠（`C:/Users/...`）。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| saveFileToFileSystem(uri, file, fileName?, force?) | 写入文件，`uri` 以 `/` 结尾表示为目录，否则表示完整的文件名 | 是 |
| readFileFromFileSystem(uri) | 读取文件，返回 `File` 对象 | 否 |
| listFilesOfFileSystem(folderPath, recursive?) | 列出目录内容 | 否 |
| deleteFileInFileSystem(uri, force?) | 删除文件 | 否 |
| getProjectsPaths() | 获取工程目录列表（即 `APP_PROJECT_DIR` 所列路径） | 否（有文字说明） |
| getEdaPath() | 获取根目录（与 getProjectsPaths / getLibrariesPaths 并列，官方统称「获取各类根目录」） | 否 |
| getLibrariesPaths() | 获取根目录（同上） | 否 |

## 关键方法详解

### saveFileToFileSystem(uri, file, fileName?, force?) — 写入文件

- `uri` 以 `/` 结尾表示为目录，否则表示完整的文件名。
- 第 4 个参数 `force = true` 表示覆盖（官方示例注释）。
- 返回值：官方示例将返回值接收为 `saved` 并回传，结果为 `true`；文档未单独说明返回值类型。

**示例一：PCB STEP 文件落盘**（官方「写入文件」章节原文示例）：

```javascript
const f = await eda.pcb_ManufactureData.get3DFile('MyBoard', 'step', ['Component Model'], 'Outfit', true);
await eda.sys_FileSystem.saveFileToFileSystem(
	'C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/MyBoard.step',
	f,
	undefined,
	true
); // 第 4 个参数 force = true 表示覆盖
```

**示例二：BOM xlsx 落盘**（官方工作流 step8_bom.js）：

```javascript
// step8_bom.js
const DIR = 'C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/';

// CSV（文本，可直接读回校验）
const csv = await eda.sch_ManufactureData.getBomFile('BOM', 'csv');
const csvText = await csv.text();
await eda.sys_FileSystem.saveFileToFileSystem(DIR + 'BOM.csv', new Blob([csvText], { type: 'text/csv' }), undefined, true);

// XLSX（二进制，直接落盘）
const xlsx = await eda.sch_ManufactureData.getBomFile('BOM', 'xlsx');
const saved = await eda.sys_FileSystem.saveFileToFileSystem(DIR + 'BOM.xlsx', xlsx, undefined, true);

return { csvText, xlsxSize: xlsx.size, saved };
```

示例运行结果：`{ "csvText": "...", "xlsxSize": 6893, "saved": true }`。

**示例三：截图落盘**（官方工作流 step9_shot.js）：

```javascript
const blob = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId);
await eda.sys_FileSystem.saveFileToFileSystem('C:/Users/username/Documents/LCEDA-Pro/projects/MyBoard/sch.png', blob, undefined, true);
return { saved: true, size: blob.size };
```

### readFileFromFileSystem(uri) — 读取文件

读取文件，返回 `File` 对象。源文档仅给出该文字说明与签名，未附调用示例。

### listFilesOfFileSystem(folderPath, recursive?) — 列出目录内容

源文档仅给出该文字说明与签名，未附调用示例。

### deleteFileInFileSystem(uri, force?) — 删除文件

源文档仅给出该文字说明与签名，未附调用示例。

### getProjectsPaths() / getEdaPath() / getLibrariesPaths() — 获取各类根目录

- `getProjectsPaths()`：官方说明「你也可以通过 SYS_FileSystem.getProjectsPaths() 在脚本内获取该路径列表」，返回的即 `APP_PROJECT_DIR` 工程目录列表。
- `getEdaPath()` / `getLibrariesPaths()`：与 `getProjectsPaths()` 并列出现在速查条目「获取各类根目录」下；各自的具体语义源文档未展开，请用 `lceda-pro doc api --class-name SYS_FileSystem --method-name getEdaPath` 等命令查询（每个方法附带可运行示例）。

## 注意事项

- 读写范围仅限 `APP_PROJECT_DIR` 所列目录及其子目录；For-AI 文档要求写入前确认目标位于其中。
- `File` / `Blob` 内容若要通过 JSON 回传需先转 Base64；需要落盘时优先使用本类接口（官方：更为省事的做法）。
- 部分导出接口（截图、BOM、STEP、网表等）返回 `File` 或 `Blob` 对象，可直接交给 `saveFileToFileSystem()` 保存。
- 完整方法列表用 `lceda-pro doc api --class-name SYS_FileSystem` 查询；每个方法附带可运行示例。
