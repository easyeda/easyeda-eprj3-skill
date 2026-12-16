> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# LIB_LibrariesList（器件库列表）

## 定位与调用路径

- 官方「常用 API」速查表将 `LIB_LibrariesList` 与 `LIB_Device` 归入「器件库」领域；`LIB_` 前缀领域说明为「器件库（Device / Symbol / Footprint / Classification）」。源文档未给出该类的 title，「器件库列表」为按类名的直译。
- 源文档未展示该类的 `callPath` 字段，可用 `lceda-pro doc api --class-name LIB_LibrariesList` 查询（返回值中的 `callPath` 即该类在 `eda` 对象上的属性名）。
- 官方示例中的调用形式为 `eda.lib_LibrariesList.xxx(...)`。
- 完整方法列表请用 `lceda-pro doc api --class-name LIB_LibrariesList` 查询；每个方法均附带可直接运行的示例代码。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| getSystemLibraryUuid | 获取系统库 UUID | 是 |

## 关键方法详解

### getSystemLibraryUuid — 获取系统库 UUID

官方说明（中文版原文）：`LIB_LibrariesList.getSystemLibraryUuid()` 用于获取系统库 UUID。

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

**返回值**：系统库 UUID。官方示例运行结果：

```json
{
	"systemLibrary": "0819f05c4eef4c71ace90d822a990e87",
	...
}
```

## 系统库 UUID 在放置中的使用

在官方放置器件示例（step3_place.js）中，系统库 UUID 直接作为放置对象的 `libraryUuid` 使用：

```javascript
const LIB = '0819f05c4eef4c71ace90d822a990e87';
const R1K = { libraryType: '3', libraryUuid: LIB, uuid: '18db11499a04403ba8c98e2f7a687fbc' };
```

## 注意事项（官方 TIP）

> **TIP（官方原文）**：在半离线模式下系统库是完整可用的，其中包含大量真实器件，并带有立创商城编号、封装与 3D 模型，`search()` 的返回项可以直接用于放置接口。

- 完整方法列表用 `lceda-pro doc api --class-name LIB_LibrariesList` 查询；每个方法附带可运行示例。
