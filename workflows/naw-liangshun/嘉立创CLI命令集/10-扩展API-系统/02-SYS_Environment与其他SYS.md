> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# SYS_Environment（运行环境）

## 定位与调用路径

- 官方「常用 API」速查表将 `SYS_Environment` 归入「环境」领域；`SYS_` 前缀领域说明为「系统（FileSystem / Dialog / Window / Setting / Environment / MessageBus）」。源文档未给出该类的 title，「运行环境」为按类名的直译。
- 官方示例中的调用形式为 `eda.sys_Environment.xxx(...)`。
- 完整方法列表请用 `lceda-pro doc api --class-name SYS_Environment` 查询；每个方法均附带可直接运行的示例代码。

## 方法速查表

| 方法 | 说明 | 源文档是否给出示例 |
| --- | --- | --- |
| isClient | 判断当前是否为客户端环境 | 是 |
| isHalfOfflineMode | 判断是否为半离线模式 | 是 |
| getEditorCurrentVersion | 获取当前编辑器版本号 | 是 |
| getUserInfo | 源文档仅在速查表提及方法名，详细说明文档未给出 | 否 |

## 关键方法详解

### 官方脚本查询示例

```javascript
return {
	isClient: eda.sys_Environment.isClient(),
	isHalfOfflineMode: eda.sys_Environment.isHalfOfflineMode(),
	version: eda.sys_Environment.getEditorCurrentVersion()
};
```

官方说明（中文版原文）：`SYS_Environment.isClient()` 用于判断当前是否为客户端环境，`SYS_Environment.isHalfOfflineMode()` 用于判断是否为半离线模式，`SYS_Environment.getEditorCurrentVersion()` 用于获取当前编辑器版本号。

`getEditorCurrentVersion()` 亦出现在官方探测脚本 probe.js 中：

```javascript
const out = {};
out.client = eda.sys_Environment.isClient();
out.version = eda.sys_Environment.getEditorCurrentVersion();
out.projectCount = (await eda.dmt_Project.getAllProjectsUuid()).length;
return out;
```

各方法的具体返回值类型与格式，源文档未单独展示（示例中直接将返回值作为对象字段回传）。

### getUserInfo

仅在「常用 API」速查表的方法列表中出现（`isClient` `getEditorCurrentVersion` `getUserInfo`）。源文档未给出其签名、参数、示例与返回值，请用 `lceda-pro doc api --class-name SYS_Environment --method-name getUserInfo` 查询（每个方法附带可运行示例）。

## 相关环境事实（来自官方文档）

- 命令行客户端要求**客户端版本**的嘉立创 EDA 专业版（V4.1.60 及以上），浏览器 / 在线版不支持会话与桥接功能。
- `lceda-pro doctor` 探测本地编辑器端点并报告状态，返回字段包括 `endpoint` / `connected` / `bridgeVersion` / `versionMatch` / `resultChannel`；`connected: false` 表示当前没有正在运行的编辑器。
- 半离线 / 全离线模式下客户端数据目录为 `%USERPROFILE%\Documents\LCEDA-Pro`。

## 其他 SYS_ 系统类

`SYS_` 前缀的领域为「系统」，源文档领域表中列出的系统类如下。除 FileSystem 与 Environment 外，其余类源文档仅出现类名，未给出任何方法、参数或说明：

| 类 | 说明 |
| --- | --- |
| SYS_FileSystem | 文件系统，详见本目录 01-SYS_FileSystem.md |
| SYS_Dialog | 对话框（按类名直译）；源文档未给出方法说明，请用 `lceda-pro doc api --class-name SYS_Dialog` 查询 |
| SYS_Window | 窗口（按类名直译）；同上，用 `doc api --class-name SYS_Window` 查询 |
| SYS_Setting | 设置（按类名直译）；同上，用 `doc api --class-name SYS_Setting` 查询 |
| SYS_Environment | 运行环境，见上文 |
| SYS_MessageBus | 消息总线（按类名直译）；同上，用 `doc api --class-name SYS_MessageBus` 查询 |

## 注意事项

- 判断运行环境的惯用做法：脚本开头用 `isClient()` / `isHalfOfflineMode()` / `getEditorCurrentVersion()` 探测环境（官方 probe.js 即此模式）。
- `invoke` 时始终附加 `--ext-uuid eda`，以确保获得完整的权限（读写本地文件、访问系统接口等）。
- 完整方法列表用 `lceda-pro doc api --class-name SYS_Environment` 查询；每个方法附带可运行示例。
