> 来源：[嘉立创EDA官方文档 · 命令行客户端 CLI](https://prodocs.lceda.cn/cn/api/guide/cli.html) ｜ 抓取日期 2026-10-20

# SCH_Document（原理图文档）

## 定位与调用路径

- 所属：官方速查表「原理图文档」类。
- 调用路径：`eda.sch_Document.<方法>()`。
- 职责：保存原理图文档；按点 / 按区域查询图元。
- 速查表列出的常用方法：`save` `getPrimitiveAtPoint` `getPrimitivesInRegion`。

> 完整方法列表用 `lceda-pro doc api --class-name SCH_Document` 查询；单个方法加 `--method-name <方法>` 可看到完整签名与可直接运行的示例。

## 方法速查表

| 方法 | 用途 | 文档出处 |
| --- | --- | --- |
| `save()` | 保存当前原理图文档 | 工作流「执行 DRC 检查」「保存文档」示例及完整脚本 |
| `getPrimitiveAtPoint` | 速查表「原理图文档」行列出 | 文档未说明签名与调用示例 |
| `getPrimitivesInRegion` | 速查表「原理图文档」行列出 | 文档未说明签名与调用示例 |

## 关键方法详解

### save()

```javascript
await eda.sch_Document.save(); // 原理图
```

- 无参数调用，保存当前原理图文档（PCB 侧对应 `eda.pcb_Document.save()`）。
- 完整脚本示例中的用法：`$L invoke --session $S --ext-uuid eda --code "await eda.sch_Document.save(); return true;"`，随后 `sleep 10` 再执行 DRC。
- 官方 TIP 原文：**建议在执行 `save()` 后等待 8 至 10 秒再执行 DRC 检查，以便编辑器完成拓扑计算，从而获得最准确的结果。**
- 与磁盘的联动：`.eprj3` 是文件夹工程格式，与编辑器保持双向同步——编辑器保存后，磁盘上的 `.esch2` / `.epcb2` 文件会立即更新；反之，直接修改磁盘上的文件，编辑器也会很快重新读取。

### getPrimitiveAtPoint / getPrimitivesInRegion

这两个方法仅在速查表「原理图文档」一行中被列出（`save` `getPrimitiveAtPoint` `getPrimitivesInRegion`），源文档未给出签名、参数与调用示例。按名称理解分别为按点取图元、按区域取图元，具体用法请以 `lceda-pro doc api --class-name SCH_Document --method-name getPrimitiveAtPoint` / `--method-name getPrimitivesInRegion` 的返回为准。

## 注意事项

1. 布线等修改完成后先 `save()`，再等 8–10 秒做 DRC，否则拓扑未算完可能影响结果准确性。
2. `.eprj3` 双向同步是即时的：编辑器一保存，磁盘 `.esch2` 立即更新，可直接读回核对。
3. 完整方法列表用 `lceda-pro doc api --class-name SCH_Document` 查询。

---

# SCH_Drc（原理图设计规则检查）

## 定位与调用路径

- 所属：官方速查表「原理图检查」类（与 SCH_Netlist、SCH_ManufactureData 同列）。
- 调用路径：`eda.sch_Drc.<方法>()`。
- 职责：对原理图执行设计规则检查（DRC），返回是否通过及违规明细。

> 完整方法列表用 `lceda-pro doc api --class-name SCH_Drc` 查询。

## 方法速查表

| 方法 | 用途 | 文档出处 |
| --- | --- | --- |
| `check(strict, userInterface, includeVerboseError)` | 执行设计规则检查 | 工作流「执行 DRC 检查」示例 |

## 关键方法详解

### check(strict, userInterface, includeVerboseError)

参数含义（官方原文表格）：

| 参数 | 说明 |
| --- | --- |
| `strict` | 严格模式，当前统一传入 `true` |
| `userInterface` | 是否呼出底部 DRC 面板，脚本内应传入 `false` |
| `includeVerboseError` | 传入 `true` 返回违规明细数组，传入 `false` 仅返回是否全部通过 |

两种调用方式（源文档示例）：

```javascript
const verbose = await eda.sch_Drc.check(true, false, true); // 返回违规明细数组
const passed = await eda.sch_Drc.check(true, false, false); // 返回是否全部通过
```

返回值：

- `includeVerboseError = true`：违规明细**数组**。每个违规项在示例中被访问的字段为 `rule`（规则名）、`type`（类型）、`primitives`（关联图元数组，元素含 `name`）；示例将其格式化为 `rule(type):图元名|图元名…`。
- `includeVerboseError = false`：**布尔值**，是否全部通过。

源文档示例（step6_drc.js 原文）：

```javascript
// step6_drc.js
await eda.sch_Document.save();
await new Promise((r) => setTimeout(r, 8000)); // 等待编辑器刷新

const verbose = await eda.sch_Drc.check(true, false, true); // 返回违规明细数组
const passed = await eda.sch_Drc.check(true, false, false); // 返回是否全部通过
return {
	violationCount: verbose.length,
	passed,
	violations: verbose.map((v) => v.rule + '(' + v.type + '):' + v.primitives.map((p) => p.name).join('|'))
};
```

示例返回结构（全部通过时，源文档原文）：

```json
{
	"violationCount": 0,
	"passed": true,
	"violations": []
}
```

即返回值由三项组成：`violationCount`（违规条数，取自明细数组长度）、`passed`（布尔）、`violations`（格式化后的违规明细字符串数组）。存在违规时 `violations` 内每项形如 `规则名(类型):图元名|图元名…`。

## 注意事项

1. `save()` 之后等 8–10 秒再跑 DRC，让编辑器完成拓扑计算，结果最准确。
2. 脚本内 `userInterface` 一律传 `false`，避免呼出底部 DRC 面板。
3. 需要定位违规对象时用 `includeVerboseError = true` 拿明细数组；只判断通过与否用 `false` 拿布尔值（两种各调一次是官方示例的用法）。
4. `strict` 当前统一传 `true`。
5. 通用节奏：修改完成后等 5–10 秒再查询状态（DRC / 网表 / 渲染）。
