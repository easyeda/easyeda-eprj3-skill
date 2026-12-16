# 布线判断与约束核算（融合能力）

来源整理自 LiangShun `pcb-fable`（`SKILL.md` `8aba1d79aec099d94502d224404924296bcabd5b06fefa9e960102260b13c3ef`、
`references/methodology.md` `89ad70d73ef85c61bd4bcd5bce2cdd72d4898b3353404ad0f464721ff96dce7e`、
`references/routing.md` `09ad218fb84977f4fd80f20e10c77470e71abf83f871bc13cd03e74655ae41f2`）的布线纪律；
本文件只整理**判断与核算**，不引入 B 的路由器、写板脚本或铺铜策略，署名归原作者。

## 判断次序

1. **先规格后动手**：网分类、优先级、线宽表、铺铜决策、关键网清单先写清楚。
2. **关键网先行**：高速/差分/大电流/噪声敏感网先处理并锁定，再处理普通信号。
3. **拥塞回退布局**：通道不够时先回退布局（拉间距、移模块、换边），不靠换层跳线硬绕。
4. **门禁裁决**：完成度只看数据（连通、DRC、回读），不看截图、不信路由器自报。
5. **失败如实报告**：布不通就停在失败数据上，写清根因。

## 可调用的核算能力（纯计算，不产生铜箔）

### 通道容量与拥塞

`02-pcb-generator/assets/runtime/interactive/corridor-capacity.mjs`

```js
import { corridorCapacity } from '../../02-pcb-generator/assets/runtime/interactive/corridor-capacity.mjs';
const out = corridorCapacity({
  schema: 'pcb-corridor-capacity/v1',
  availableMil: 120, wallClearanceMil: 10, betweenClearanceMil: 8,
  demand: [{ net: 'SPI_CLK', widthMil: 8, priority: 1 }, { net: 'SPI_MOSI', widthMil: 8, priority: 2 }],
});
// → { ok, requiredMil, shortfallMil, fits, overflow, perNet, scope }
```

`availableMil`、`wallClearanceMil`、`betweenClearanceMil` 与每条网络的 `widthMil` 都必须显式给出；
`overflow` 按声明的 `priority` 给出"必须让位"的网络。它**不**证明可布通，也不考虑换层、过孔、差分耦合或回流。

### 差分配对与等长

`02-pcb-generator/assets/runtime/interactive/pair-constraints.mjs`

```js
import { auditPairConstraints } from '../../02-pcb-generator/assets/runtime/interactive/pair-constraints.mjs';
const out = auditPairConstraints({
  schema: 'pcb-pair-constraints/v1', mode: 'routed',
  nets: [{ name: 'DP', padCount: 2 }, { name: 'DM', padCount: 2 }],
  tracks: [{ net: 'DP', layer: 1, points: [[0, 0], [100, 0]] }, { net: 'DM', layer: 1, points: [[0, 10], [100, 10]] }],
  declarations: { pairs: [{ a: 'DP', b: 'DM', maxSkewMil: 15 }] },
});
```

硬规则：

- **配对只认显式声明**，不按 `P/N` 命名推断；
- 成员网络必须各有 ≥2 个焊盘，单焊盘网络不能声明为差分对；
- 没声明 `maxSkewMil` / `toleranceMil` 就是 `NOT_VERIFIED`，不是通过；
- `placed-only` 或缺声明铜时只报 `NOT_VERIFIED`；
- **长度一致不等于差分、阻抗、耦合或回流合格**——结论里的 `scope` 永远写明这一点。
  多根单端线等长不能当成差分或阻抗合格。

## 与 A 的关系

- 实际铜箔写入仍只走 A 的受控路径（`executor.mjs` + `guard.mjs` + 写后读回）；
  本文件与两个模块**不写板、不换层、不放宽间距**。
- 已有布线能力（`routing.mjs`、`group-plan.mjs`、`bounded-route-search.mjs`、`bundle-meander.mjs`、
  `project-constraints.mjs`）保持不变；这里只补"通道够不够"和"配对/等长声明是否成立"的可解释核算。
