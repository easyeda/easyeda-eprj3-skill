# 几何约定校验（融合能力）

来源：LiangShun `fable-pcb-layout-v2` 的硬规则「坐标约定先验证，再定坐标」
（`references/geometry-conventions.md`，SHA-256 `636fca79323dd298e0bf462da2ddae475ed1d19aac388820fd5adc93e0e96f0a`）。
本文件是适配说明，署名归原作者；实现见
`02-pcb-generator/assets/runtime/interactive/geometry-convention.mjs`。

## 什么时候用

- 任何一次要按推算坐标做间距/碰撞/候选计算之前。
- 板上有底层器件时（镜像轴最容易搞错）。
- 换封装来源、换 EDA 版本、换工程坐标系之后。

## 硬规则

1. **先验证再计算**：约定没通过，不得做任何间距或候选计算。
2. **必须用非对称器件**：对称器件（两脚阻容、单焊盘）验证不出底层镜像。
   模块对对称样本只给 `NOT_VERIFIED`，不算通过。
3. **声明必须完整**：`units`（只接受 `mil`）、`yAxis`、`rotation`、`bottomMirror`
   缺一即拒绝；容差 `toleranceMil` 必须显式给出，不使用默认门限。
4. **变换顺序固定**：本地 = 封装文档坐标 − 封装原点；底层先镜像 y，再旋转，最后平移。

## 调用

```js
import { auditGeometryConvention, predictPadPositions } from '../../02-pcb-generator/assets/runtime/interactive/geometry-convention.mjs';

const convention = { units: 'mil', yAxis: 'up', rotation: 'ccw', bottomMirror: 'y', originOffset: [0, 0] };
const readback = await readPadsFromEda('U1');           // 你自己的读回
const out = auditGeometryConvention(
  [{ ref: 'U1', footprint: { pads: [{ num: '1', x: 0, y: 0 }, { num: '2', x: 40, y: 0 }, { num: '3', x: 20, y: 30 }] }, pose: { x: 100, y: 200, rotation: 90, layer: 2 }, readback }],
  convention,
  { toleranceMil: 0.01 },
);
```

返回 `{ ok, checks, scope }`；每条 check 带 `rule / status / worstPad / maxDeviationMil`。
`scope` 明确写了它只核对坐标约定，不证明封装完整性或机械装配。

## 与 A 的关系

- A 的 `workflow/lib/placement-geometry.mjs`（`forward`/`inverse`/`moveApiPads`）已经按同一顺序实现底层镜像；
  `geometry-convention.test.mjs` 用合成封装交叉验证了本模块与 `moveApiPads` 在顶层和底层结果一致。
- 本模块**不写板、不读 EDA**：读回数据由调用方提供。

## 不做的事

- 不推断未声明的约定，不替你选镜像轴。
- 不因为"看起来对"就放宽容差；容差是工程决定。
