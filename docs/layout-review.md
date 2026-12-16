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
| `R005` | error | declaration references an unknown reference or net |
| `R006` | error | declared row pitch is not uniform |
| `R101` | error | declared pair net has no authored copper |
| `R102` | error | declared length group exceeds its tolerance |
| `R103` | warn | declared length group has no authored copper to measure |
| `R104` | error | declared pair exceeds its maximum skew |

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

## Relation and route candidates

The repository provides an opt-in JavaScript candidate API through `A.pcbTools(geometry)`; see the integration section in [SKILL.md](../SKILL.md). The review/build gates also check explicit service links, series orientation, pad order and declared corridor capacity. Candidate generation never applies coordinates or writes copper.

`layout-review.js` remains an independent declaration checker; the candidate helpers reuse resolved geometry and shared DRC rather than replacing the build pipeline. Route and meander results are incremental: every baseline DRC error is returned, and only new errors or residual errors on the selected net reject a candidate. The shared candidate model is conservative and does not see client-only copper, pours or native manufacturing checks.
