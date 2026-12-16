# 新电路输入与生成

本工作流只接受参数化输入，不从内置工程复制器件位置或走线。

## 最小契约

```json
{
  "name": "divider",
  "project": { "friendlyName": "divider", "slug": "divider", "description": "divider" },
  "components": [
    { "ref": "R1", "part": "0603WAF1002T5E", "lcsc": "C25804", "value": "10kΩ" },
    { "ref": "R2", "part": "0603WAF1002T5E", "lcsc": "C25804", "value": "10kΩ" }
  ],
  "nets": [
    { "name": "VIN", "pins": ["R1.1"] },
    { "name": "MID", "pins": ["R1.2", "R2.1"] },
    { "name": "GND", "pins": ["R2.2"] }
  ]
}
```

`components` 和 `nets` 是必填项。坐标、板框、朝向和连线折点都可以省略。

## 生成前必须确认

- 器件型号、LCSC 编号和封装是否对应。
- 电源、接口、机械尺寸和层数是否有明确要求。
- 未连接引脚是否是有意悬空。
- 特殊工艺或高速约束是否适用。

不能从资料确定的内容先询问，不要用猜测补齐。

## 执行

```powershell
node scripts/run-eda.mjs --input references/examples/two-channel-filter.json --dry-run
node scripts/run-eda.mjs --input references/examples/two-channel-filter.json --output ../../output
```

## 生成后的验收

1. 检查原生原理图 DRC。
2. 检查逐引脚网表与输入网络一致。
3. 检查 PCB DRC 为零错误。
4. 检查制造资料存在且非空。
5. 没有实际执行的检查写 `NOT_VERIFIED`。