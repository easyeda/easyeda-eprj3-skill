> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# LIB_Device（器件）

## 定位与调用路径

- 官方「常用 API」速查表将 `LIB_LibrariesList` 与 `LIB_Device` 归入「器件库」领域。源文档未给出该类的 title，「器件」为按类名的直译。
- 源文档未展示该类的 `callPath` 字段，可用 `lceda-pro doc api --class-name LIB_Device` 查询（返回值中的 `callPath` 即该类在 `eda` 对象上的属性名）。
- 官方示例中的调用形式为 `eda.lib_Device.xxx(...)`。
- 完整方法列表请用 `lceda-pro doc api --class-name LIB_Device` 查询；每个方法均附带可直接运行的示例代码。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| search | 在库内搜索器件（官方示例按器件编号搜索） | 是 |

## 关键方法详解

### search — 搜索器件

官方说明（中文版原文）：`LIB_Device.search()` 用于在库内搜索器件。

**示例代码摘抄**（step2_search.js）：

```javascript
// step2_search.js
const sysLib = await eda.lib_LibrariesList.getSystemLibraryUuid();
const items = await eda.lib_Device.search('0603WAF1001T5E');
return {
	systemLibrary: sysLib,
	first: {
		name: items[0].name,
		uuid: items[0].uuid,
		lcsc: items[0].supplierId,
		libraryUuid: items[0].libraryUuid
	}
};
```

**参数**：示例传入一个字符串（器件编号 `0603WAF1001T5E`）；完整参数签名请用 `lceda-pro doc api --class-name LIB_Device --method-name search` 查询。

**返回值**：列表。官方示例运行结果（items[0]）：

| 字段 | 示例值 | 含义 |
| --- | --- | --- |
| `name` | `"0603WAF1001T5E"` | 器件名 |
| `uuid` | `"18db11499a04403ba8c98e2f7a687fbc"` | 器件 UUID |
| `supplierId`（示例中以 `lcsc` 键读取） | `"C21190"` | 立创商城编号 |
| `libraryUuid` | `"0819f05c4eef4c71ace90d822a990e87"` | 所属库 UUID（示例中与 `getSystemLibraryUuid()` 的返回值相同） |

## 搜索结果可直接用于放置接口

官方 TIP：在半离线模式下系统库完整可用，`search()` 的返回项可以直接用于放置接口。官方放置示例（step3_place.js）中器件对象的 `uuid` 与上述 `search()` 返回的 uuid 一致：

```javascript
const LIB = '0819f05c4eef4c71ace90d822a990e87';
const R1K = { libraryType: '3', libraryUuid: LIB, uuid: '18db11499a04403ba8c98e2f7a687fbc' }; // 0603WAF1001T5E
const R10K = { libraryType: '3', libraryUuid: LIB, uuid: 'b948db94476e4027ac8953235755ec96' };
const C100 = { libraryType: '3', libraryUuid: LIB, uuid: '96b39256cc3f4d80bd3b503deb4f3328' };
```

## 教程示例器件表

官方教程（分压与滤波电路示例）所使用的器件：

| 器件 | 立创商城编号 | 说明 |
| --- | --- | --- |
| `0603WAF1001T5E` | C21190 | 1kΩ 0603 |
| `0603WAF1002T5E` | C25804 | 10kΩ 0603 |
| `CC0603KRX7R9BB104` | C14663 | 100nF 0603 |

## 注意事项

- 在半离线模式下系统库是完整可用的，包含大量真实器件，并带有立创商城编号、封装与 3D 模型；优先以 `getSystemLibraryUuid()` 返回的系统库 UUID 作为 `libraryUuid`。
- 器件放置后的引脚坐标不要自行推算，应通过 `SCH_PrimitiveComponent.getAllPinsByPrimitiveId()` 读回（官方硬性规则）；器件较多时按每批 20–25 个分批执行 `invoke`。
- 完整方法列表用 `lceda-pro doc api --class-name LIB_Device` 查询；每个方法附带可运行示例。
