> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# SCH_ManufactureData（原理图制造数据导出）

## 定位与调用路径

- 所属：官方速查表「原理图检查」类（与 SCH_Drc、SCH_Netlist 同列）。
- 调用路径：`eda.sch_ManufactureData.<方法>()`。
- 职责：从原理图导出网表文件、BOM 文件与整页 PNG 截图。
- 速查表列出的常用方法：`getNetlistFile` `getBomFile` `getPngFile`。

> 完整方法列表用 `lceda-pro doc api --class-name SCH_ManufactureData` 查询；单个方法加 `--method-name <方法>` 可看到完整签名与可直接运行的示例。

## 方法速查表

| 方法 | 用途 | 返回类型 |
| --- | --- | --- |
| `getNetlistFile(name, format)` | 导出网表文件（示例格式 `'Protel2'`） | `File` |
| `getBomFile(name, format)` | 导出 BOM，支持 `'csv'` / `'xlsx'` 两种格式 | `File` |
| `getPngFile(name, { width })` | 导出整张图页 PNG，可指定分辨率 | `File` |

## 关键方法详解

### getNetlistFile(name, 'Protel2') —— 导出网表

源文档示例（step7_netlist.js 原文）：

```javascript
// step7_netlist.js
const f = await eda.sch_ManufactureData.getNetlistFile('MyBoard_NET', 'Protel2');
const txt = await f.text();
return { name: f.name, size: f.size, nets: txt.split('\n').slice(-24).join('\n') };
```

返回值：`File` 对象。样例返回 `name: "MyBoard_NET.net"`、`size: 4206`；`f.text()` 读出的文本尾部形如（源文档摘录）：

```text
(
GND 
R2-2 0603WAF1002T5E-2 Input   
C1-2 CC0603KRX7R9BB104-2 Passive 
R3-2 0603WAF1001T5E-2 Input   
)
(
$1N2 
R2-1 …
)
(
VCC 
R3-1 …
R1-1 …
)
```

官方结论（原文）：**导出结果中的网表与设计意图完全一致，因此连接关系可以通过程序进行断言校验。**（例如断言某网络的引脚列表是否与布线 plan 一致。）

### getBomFile(name, 'csv' | 'xlsx') —— 导出 BOM

源文档示例（step8_bom.js 原文）：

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

返回值：`File` 对象。

- **CSV**：文本内容，可直接 `await csv.text()` 读回做校验，再包装为 `Blob` 落盘。
- **XLSX**：二进制内容，直接传给 `saveFileToFileSystem` 落盘（样例 `xlsxSize: 6893`、`saved: true`）。

BOM 列结构（样例 `csvText`，制表符分隔，源文档原文）：

```text
No.	Quantity	Comment	Designator	Footprint	Value	Manufacturer Part	Manufacturer	Supplier Part	Supplier
1	1	100nF	C1	C0603	100nF	CC0603KRX7R9BB104	YAGEO(国巨)	C14663	LCSC
2	2	1kΩ	R1,R3	R0603	1kΩ	0603WAF1001T5E	UNI-ROYAL(厚声)	C21190	LCSC
3	1	10kΩ	R2	R0603	10kΩ	0603WAF1002T5E	UNI-ROYAL(厚声)	C25804	LCSC
```

同型号自动归并（原文）：**同型号的 R1 与 R3 会被自动归并至同一行，数量统计为 2。**

### getPngFile(name, { width }) —— 导出整页 PNG

用于导出**整张图页**，并可指定分辨率（对比：`dmt_EditorControl.getCurrentRenderedAreaImage()` 只取当前渲染区域的图像）。

```javascript
const png = await eda.sch_ManufactureData.getPngFile('MySchematic', { width: 1400 });
await eda.sys_FileSystem.saveFileToFileSystem(DIR + png.name, png, undefined, true);
```

返回 `File` 对象（含 `name`、`size`），`{ width: 1400 }` 指定输出分辨率宽度。

若需要把 PNG 内容经 JSON 传回（而不是直接落盘），先转 Base64（官方 toB64 助手 + 官方示例原文）：

```javascript
function toB64(b) {
	return new Promise((res) => {
		const fr = new FileReader();
		fr.onload = () => res(String(fr.result).split(',')[1] || '');
		fr.readAsDataURL(b);
	});
}

const f = await eda.sch_ManufactureData.getPngFile('MySchematic', { width: 1400 });
return { name: f.name, size: f.size, b64: await toB64(f) };
```

工作流 B 复核场景中还有一例简用法：`await eda.sch_ManufactureData.getPngFile('check', { width: 1400 }); // 顺带出图`。

### 配合 sys_FileSystem.saveFileToFileSystem 落盘

三个导出方法拿到的 `File` 建议直接写入工程目录：

| 接口 | 说明 |
| --- | --- |
| `saveFileToFileSystem(uri, file, fileName?, force?)` | 写入文件；`uri` 以 `/` 结尾表示为目录，否则表示完整的文件名；第 4 个参数 `force = true` 表示覆盖 |
| `readFileFromFileSystem(uri)` | 读取文件，返回 `File` 对象 |

- `SYS_FileSystem` 系列接口的读写范围是 `config.json` 中 `APP_PROJECT_DIR` 配置的目录及其子目录；官方建议将导出产物写入 `projects\<工程名>\` 目录下。
- 路径统一使用正斜杠（`C:/Users/...`），避免不同终端之间的转义问题。

## 注意事项

1. 三个方法均返回 `File` / `Blob`：文本类（网表、CSV）可 `await f.text()` 读回做程序断言校验；二进制类（PNG、XLSX）直接 `saveFileToFileSystem` 落盘；需要经 JSON 回传时先转 Base64。
2. 修改（放置 / 布线）完成后等待 5–10 秒再导出网表 / 渲染，以获取最终结果；DRC 场景在 `save()` 后等 8–10 秒。
3. 落盘目标必须位于 `APP_PROJECT_DIR` 范围内，路径用正斜杠，需要覆盖时传 `force = true`。
4. 网表与设计意图完全一致，可作为布线正确性的程序化断言依据。
