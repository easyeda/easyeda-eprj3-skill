# Layout and routing review (declarative)

`node scripts/layout-review.js --design design.json [--geometry geometry.json] [--json] [--strict]`

The AI still authors every coordinate, layer, width and via (see
[ai-layout.md](ai-layout.md)). This command **never** moves a part, never picks a
position, never writes copper and never runs a placement or routing engine. It
only checks what the design *declares* about placement and routing against the
resolved geometry, and reports findings with a `fix`.

Without `--geometry` it runs `build.js --geometry` in a child process (no project
is written). With system-library parts that still needs the desktop client, exactly
like `--geometry` itself.

## Declarations (`pcb.review`, all optional)

```jsonc
"pcb": {
  "review": {
    "rows": [{ "name": "LED row", "refs": ["D1", "D2"], "axis": "x", "toleranceMil": 5, "pitchMil": 100 }],
    "fixed": { "U1": [1000, 800, 0] },
    "services": [{ "from": "C1", "to": "U1.5", "maxDistanceMil": 120 }],
    "edges": [{ "ref": "J1", "edge": "left", "maxInsetMil": 60 }],
    "lengthGroups": [{ "name": "byte0", "nets": ["DQ0", "DQ1"], "toleranceMil": 10 }],
    "pairMaxSkewMil": 25
  }
}
```

Pairs come from the existing `expect.pairs` declaration; this command does not
invent pairs from `P`/`N` naming.

A design without `pcb.review` (and without `expect.pairs`) produces **no
findings** — existing projects behave exactly as before.

## Codes

| Code | Level | Meaning |
| --- | --- | --- |
| `R001` | error | declared row member is off the row baseline |
| `R002` | error | declared fixed placement does not match `pcb.place` |
| `R003` | error | declared service pair exceeds its maximum pad-to-pad distance |
| `R004` | error | declared edge part is further from its board edge than allowed |
| `R005` | error | invalid declaration, unsupported geometry or unknown reference/net |
| `R006` | error | declared row pitch is not uniform |
| `R007` | error | linked same-net pads are too far apart |
| `R008` | error | series terminals face the wrong way or are too far from the source |
| `R009` | error | bus pad order reverses or collapses |
| `R010` | error | trace widths and clearances exceed the reserved span |
| `R011` | error | a footprint or foreign copper blocks the corridor |
| `R012` | error | row order or minimum envelope gap violated |
| `R013` | error | row envelope misses its declared center |
| `R014` | error | side-entry connector faces away from the selected edge |
| `R101` | error | declared pair net has no authored copper |
| `R102` | error | declared length group exceeds its tolerance |
| `R103` | warn | declared length group has no authored copper to measure |
| `R104` | error | declared pair exceeds its maximum skew |
| `R105` | error | linked net lacks one exact path on its assigned layer and width |
| `R106` | error | linked path violates direction, turns, spacing or corridor bounds |
| `R107` | error | a linked net misses its absolute length target |

## Rules that never bend

- **Every tolerance must be declared.** An undeclared `toleranceMil` /
  `maxDistanceMil` / `maxInsetMil` / `pairMaxSkewMil` is reported as `skip`,
  never silently passed.
- **Distances are pad-to-pad edge distances** on the resolved geometry, not
  centre distances.
- **Equal length is not a qualification.** `R102`/`R104` compare authored copper
  length only; they say nothing about differential coupling, impedance,
  reference planes or return paths, and client-routed copper is invisible to
  this check.
- **No auto-layout.** Nothing here writes `pcb.place`; the fix is always an edit
  to the design file.

## Compare placements

Use `A.pcbTools(geometry)` in a generator or `pcbTools(design, geometry)` from
`scripts/lib/authoring.js` with raw JSON or `readDesign()` output. Always resolve
geometry from the same design. Start with a complete initial `pcb.place`.
`tools.review()` checks the declarations; `tools.compare({candidates, links})`
checks alternatives `{id, reason, place}` against those same rules and local DRC.
`place` is a partial map of proposed poses. `links` are explicit same-net
`{from, to}` pad pairs for comparing crossing count and length. Keep the current
pose as a candidate; a lower score alone does not establish routability.

For up to eight explicit alternatives, pass `probeBundle: {corridor: 'bank'}`
to `tools.compare` to test a linked corridor on each final placement. It accepts
the same optional `tuning` as `bundle`. A blocked approach rejects the pose
even if the corridor itself is empty. `metrics.bundle` lists the option count,
bends, total length and skew of the best local trial. After crossing count,
fewer bends and shorter runs take precedence over estimated distances. Rerun
`tools.bundle` after choosing a pose; the trial does not reserve or apply copper.

Use `pcb.review.serviceLinks` for a same-net `{from, to, maxDistanceMil}` limit.
`series` entries `{source, near, far, target, maxSourceDistanceMil}` name four
pads: source and near share one net, far and target the other, and near/far
belong to one part. `padOrders` entries `{axis, links}` compare the order of
both pad banks along that axis. No shared supply implies a specific owner.
For a top-side side-entry connector add `matingDirection: [1,0]` (or another
cardinal unit vector in **local** coordinates) and `orientationEvidence` to an
`edges` entry. The rotated vector must face the board edge. Omit it for vertical
access. This does not check plug, tool or enclosure clearance.

For `tools.placement()`, supply a reason and one of:

- `near`: `ref`, `pad`, same-net `anchor`, `gridMil`, `radiusMil`, `angles`.
  The bounding square times angle count must fit 128 trials.
- `row` or `chain`: `refs`, `start: [x,y]`, `axis`, `direction: 1` or `-1`,
  `angles` keyed by ref, and `pitchMil` (row) or `gapMil` (chain). Set
  `baseline: 'min' | 'center' | 'max'` for alignment of rotated body **and pads**
  across the row; `centerOn: 'board'` or a separate ref centers the whole span
  along the row and supersedes the along-axis start. Otherwise a legacy row
  uses part origins. Mirror `baseline`, `direction`, `centerOn` and optional
  `minGapMil` in `pcb.review.rows` with an explicit `toleranceMil`. Row alignment
  is checked at the final poses; serial moves still check collisions and locks.
- `module`: `template` maps roles to local `[x,y,angle]`, `instances` supplies
  `{origin, angle, refs}` for each copy. Map roles to distinct real footprints.

## Route a signal or a group

Use `tools.route({net, from, to, layer, width, gridMil, maxNodes, bendPenaltyMil,
reason})` for one new two-pad signal. It avoids foreign reservations even before
they contain copper. `tools.meander()` takes the same endpoints, layer, width
and reason, plus `bounds`, increasing `axis`, `side` (+1 or -1) and the length
parameters below instead of grid/search options. Never split a declared pair.

A `corridors` entry without `links` reserves space and checks capacity only.
With `links`, bind 2 to 8 two-pad signals in increasing transverse order
(Y for X runs, X for Y runs). The two pad banks must straddle the corridor,
with enough room for 45-degree approaches. `endpointRefs` must match the
endpoints. Use actual project limits, not the example numbers.

This **synthetic geometry exercise** uses the existing resistor fixture to
demonstrate the API, not to classify a real resistor circuit as differential.
Run from the repository root with `geometry` set to the parsed `--geometry`
output of `test/fixtures/ai-resistor-link.json`. It creates an in-memory draft;
do not discard existing copper in a working project.

```js
const { pcbTools } = require('./scripts/lib/authoring');
const draft = structuredClone(require('./test/fixtures/ai-resistor-link.json'));
draft.expect = { pairs: [['RETURN', 'LINK']] };
draft.pcb = {
  mode: 'placed-only', place: { R1: [100, 150, 90], R2: [400, 150, -90] },
  review: { pairMaxSkewMil: 0.01, corridors: [{
    name: 'bank', axis: 'x', layer: 1, endpointRefs: ['R1', 'R2'],
    bounds: { x1: 190, y1: 100, x2: 310, y2: 200 },
    wallClearanceMil: 10, betweenClearanceMil: 12,
    demand: [{ net: 'RETURN', widthMil: 10 }, { net: 'LINK', widthMil: 10 }],
    links: [{ from: 'R1.1', to: 'R2.2' }, { from: 'R1.2', to: 'R2.1' }]
  }] }
};
const tools = pcbTools(draft, geometry);
const result = tools.bundle({ corridor: 'bank', reason: 'Compare both 45-degree approaches' });
console.log(result.ok, result.candidates.map(c => [c.skewMil, c.bends]), result.rejected);
```

The planner compares straight pad axes and centered lanes for single-ended
signals. For one declared `expect.pairs` pair, use equal widths and explicit
`pairMaxSkewMil`. The common run is parallel at the declared edge gap (raised
by any larger per-net `clearanceMil`); the approaches check **minimum** gap
only. Coupling outside this span, impedance, propagation delay and reference
planes still need independent review.

For single-ended compensation, pass `tuning: {targetLengthMil, toleranceMil,
startMil, waves, pitchMil, bevelMil, sides}` to `bundle`. `startMil` is measured
from the board origin along the increasing axis even for reversed connections;
`sides` gives +1 or -1 per lane on the transverse axis. All 1 to 16 cells must
fit between the corridor ends. Keep clearance between return legs. Persist
`targetLengthMil` and `toleranceMil` in a `lengthGroups` entry for the same
linked nets to recheck both absolute length and group spread at build time.

Each linked net requires one polyline (at most 128 segments) between pad centers,
with no vias, reversals or turns over 45 degrees. A candidate is all-or-nothing.
On invalid input correct the declaration; on `ok: false` inspect `rejected` or
the search budget and revisit placement. On success inspect `baselineFindings`
and compare the alternatives. Only after choosing a complete candidate, append
its `tracks` to the authored design, set `mode: 'routed'`, recheck and rebuild.
Never combine independent candidates without recomputing. `baselineFindings`
lists pre-existing errors, including the signals being routed. Each accepted
option reports `remainingErrors` after the trial, including other unrouted
groups. Final builds still require the whole design. No tool edits a board,
sees client-only copper or certifies fabrication.
