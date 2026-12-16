# -*- coding: utf-8 -*-
"""pcb-fable grid router — the Fable-5.2 "write your own router" principle, engineered.

Anthropic's electronics research: Fable found KiCad's one-track-per-step router too
slow for long runs, wrote a grid-based search router (~30 min), then tuned clearance
for sensitive nets. This script is that idea as a reusable tool: 8-connected (45°)
A* over a multi-layer grid, incremental net-tree growth, via costing, rip-up passes.

It is a TOOL, not an oracle: the agent owns net priority, width/clearance classes,
which nets go to copper pour, and hand-fixes whatever the router reports unrouted.
Never claim completion from router stats alone — the EDA gate (ratsnest/DRC) decides.

Usage:
  python router.py --model model.json --out plan.json [--config cfg.json]
      [--skip-nets GND,3V3] [--only-nets DDR_D0,...] [--passes 3] [--grid 2]
      [--clear] [--verbose]

Config (optional JSON) overrides defaults:
  { "layers":[1,15,16,17,18,2], "via_penalty":40, "via_hole":12, "via_dia":24,
    "hard_obstacles": true,      # other-net reserved cells are HARD blocked when
                                 # the per-cell clearance budget is insufficient
                                 # (constructively clean; soft negotiation kept as
                                 # default=false for legacy boards)
    "bga_min_pads": 64,          # pad-count threshold for BGA neck-down; set high
                                 # (e.g. 999) for QFN peripheral fan-out boards
    "budget_safety": 0.6,        # extra mil subtracted/added around budget math
    "via_clr": 6,                # via-to-other-copper clearance (board DRC)
    "net_classes": {"HUB_XI":"clk", ...},   # explicit per-net class overrides
    "classes": { "ddr":{"w":5,"clr":5}, "diff":{"w":6,"clr":6},
                 "pwr":{"w":15,"clr":6}, "pwr20":{"w":20,"clr":5},
                 "clk":{"w":6,"clr":8}, "sig":{"w":6,"clr":5} },
    "order": ["ddr","diff","clk","pwr20","pwr","pwr5","vref","sig"] }

Hard-obstacle clearance budget (CH634 HUB board lesson):
  A global max-width reservation margin seals fine-pitch QFN fan-out (0.4mm pitch
  15.75mil < 2*(w/2+clr+wmax/2)). Instead each layer keeps a per-cell int budget =
  min distance from cell center to any other-net copper CENTERLINE minus that
  copper's half-width (mil). A* of a net with half-width hw may enter a reserved
  cell iff budget >= hw + clr + safety. This is exact per width-pair, so adjacent
  6mil escapes at 15.75mil pitch pass (edge gap 9.75 >= 4.0157) while a 20mil rail
  keeps its full clearance. Cells inside the net's OWN pad shapes are exempt
  (other nets already keep clearance from those pads via pad inflation).

Output plan.json: { tracks:[{net,layerId,x1,y1,x2,y2,w}], vias:[{net,x,y,hole,dia}],
                    stats:{...}, unrouted:[{net,reason}] }
"""
import json, math, sys, io, heapq, time, argparse
from array import array
from collections import defaultdict

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')

POWER_PAT = ('1V0','1V5','1V8','3V3','5V','12V','2V5','0V9','1V2','3V0','5V0','VCC','VDD','VIN','VBUS','PWR','AVCC','DVCC','VREF','VTT','VPP','PVCC','PVDD','MVCC','AVDD','DVDD','VCCO','VCCAUX','VCCINT','VCCBRAM')
DIFF_SUFFIX = ('_P','_N','DP','DM','DN','TXA','TXB','RXA','RXB')

def net_class(net, cfg=None):
    n = (net or '').upper()
    if not n: return 'none'
    if cfg:
        m = cfg.get('net_classes') or {}
        if n in m: return m[n]
    if 'GND' in n or 'VSS' in n: return 'gnd'
    # explicit maps first: '+5V' has a leading '+' that startswith(POWER_PAT) misses
    # (validated bug: main input rail misclassified as sig 6mil). VREF is a reference
    # (narrow, never pour); USB_5V is a local VBUS rail.
    if n in ('+5V', '5V', 'VIN', 'VBUS'): return 'pwr'
    if n == 'USB_5V': return 'pwr5'
    if n.startswith('VREF'): return 'vref'
    if n.startswith('DDR'): return 'ddr'
    if n.endswith(DIFF_SUFFIX): return 'diff'
    if 'CLK' in n or 'OSC' in n or 'XTAL' in n: return 'clk'
    for p in POWER_PAT:
        if n.startswith(p): return 'pwr'
    return 'sig'

DEFAULT_CFG = {
    'layers': [1, 15, 16, 17, 18, 2],
    'layer_cost': {1: 1.0, 2: 1.0, 15: 1.15, 16: 1.15, 17: 1.05, 18: 1.15},
    'via_penalty': 25.0,
    # via_hole 12: board DRC Via Size min hole is often 11.8mil (JLC); 8mil default
    # triggers Physical Error. ALWAYS read board rules (model.rules) and override.
    'via_hole': 12, 'via_dia': 16,
    'hard_obstacles': False,
    'bga_min_pads': 64,
    'budget_safety': 0.6,
    'via_clr': 6.0,
    'outline_clr': 11.811,   # Track/Via-to-Board-Outline (read model.rules!)
    # strong penalties ~ hard obstacles: prefer free cells; cross another net's
    # copper only when truly stuck (creates a conflict resolved by rip-up).
    'present_penalty': 400.0, 'share_penalty': 150.0,
    'classes': {
        'ddr': {'w': 4, 'clr': 4}, 'diff': {'w': 6, 'clr': 6},
        'pwr': {'w': 15, 'clr': 6}, 'pwr20': {'w': 20, 'clr': 5},
        'pwr5': {'w': 10, 'clr': 6},
        'vref': {'w': 8, 'clr': 5}, 'clk': {'w': 6, 'clr': 8},
        'adc': {'w': 6, 'clr': 6},
        'sig': {'w': 6, 'clr': 5}, 'none': {'w': 6, 'clr': 5},
    },
    'order': ['ddr', 'diff', 'clk', 'pwr20', 'pwr', 'pwr5', 'vref', 'adc', 'sig'],
}

BIG = 30000

class Grid:
    def __init__(self, model, cfg, g):
        self.g = g
        self.cfg = cfg
        r = model['outline']['rect']
        self.rect = r
        self.x0 = math.floor(r['x0'] / g) * g
        self.y0 = math.floor(r['y0'] / g) * g
        self.nx = int(math.ceil((r['x1'] - self.x0) / g)) + 1
        self.ny = int(math.ceil((r['y1'] - self.y0) / g)) + 1
        self.layers = cfg['layers']
        self.li = {l: i for i, l in enumerate(self.layers)}
        n = self.nx * self.ny
        self.safety = cfg.get('budget_safety', 0.6)
        self.via_r = cfg['via_dia'] / 2.0
        self.via_need = self.via_r + cfg.get('via_clr', 6.0) + self.safety
        self.max_w = max(c['w'] for c in cfg['classes'].values())
        self.max_clr = max(c['clr'] for c in cfg['classes'].values())
        # component angles for exact own-pad shape masks
        self.comp_angle = {c['refdes']: c.get('angle', 0) or 0 for c in model.get('components', [])}
        # base outline masks per width class: track edge must clear outline by outline_clr
        self.outside_by_w = {}
        for w in sorted({c['w'] for c in cfg['classes'].values()}):
            margin = cfg.get('outline_clr', 11.811) + w / 2.0 + self.safety
            ob = bytearray(n)
            for iy in range(self.ny):
                wy = self.y0 + iy * g
                row = iy * self.nx
                for ix in range(self.nx):
                    wx = self.x0 + ix * g
                    if not (r['x0'] + margin <= wx <= r['x1'] - margin and r['y0'] + margin <= wy <= r['y1'] - margin):
                        ob[row + ix] = 1
            self.outside_by_w[w] = ob
        self.outside = self.outside_by_w[min(self.outside_by_w)]  # legacy alias
        # via outline block (via copper radius + outline clearance)
        vm = cfg.get('outline_clr', 11.811) + self.via_r + self.safety
        self.via_outline = bytearray(n)
        for iy in range(self.ny):
            wy = self.y0 + iy * g
            row = iy * self.nx
            for ix in range(self.nx):
                wx = self.x0 + ix * g
                if not (r['x0'] + vm <= wx <= r['x1'] - vm and r['y0'] + vm <= wy <= r['y1'] - vm):
                    self.via_outline[row + ix] = 1
        self.pad_blocks = []   # (x, y, radius_mil, layers_tuple, net, pad_record, rot)
        for p in model['pads']:
            rad = pad_radius(p.get('shape'))
            if p.get('hole') or p.get('through') or p.get('layerId') == 12:  # through-hole: all layers
                ls = tuple(self.layers)
            else:
                ls = (p['layerId'],) if p['layerId'] in self.li else tuple(self.layers)
            sh = p.get('shape') or ['ELLIPSE', 10, 10]
            sang = sh[3] if len(sh) > 3 and isinstance(sh[3], (int, float)) else 0
            ang = math.radians(self.comp_angle.get(p['refdes'], 0) + sang)
            rot = (math.cos(-ang), math.sin(-ang), sh[0], sh[1] / 2, sh[2] / 2 if len(sh) > 2 else sh[1] / 2)
            self.pad_blocks.append((p['x'], p['y'], rad, ls, p['net'], p, rot))
        # via pad block: ALL pads inflated by via_r + via_clr + safety (via is through)
        self.via_pad_block = [bytearray(n) for _ in self.layers]
        vinfl = self.via_r + cfg.get('via_clr', 6.0) + self.safety
        for (px, py, rad, ls, pnet, p, rot) in self.pad_blocks:
            self._inflate_pad(self.via_pad_block, px, py, rad, ls, rot, vinfl)
        # routed[L]: 0 free, else net_id+1 (same-net walkable).
        # array('H') NOT bytearray: monotonic nid exceeds 255 across rip-up passes
        # (bytearray assignment >255 raises ValueError).
        self.routed = [array('H', [0]) * n for _ in self.layers]
        # budget[L]: min over other-net copper of (dist to centerline - halfwidth), mil
        self.budget = [array('i', [BIG]) * n for _ in self.layers]
        # conflict[L]: 1 where two different nets' ACTUAL copper overlap (w/2 only).
        self.conflict = [array('H', [0]) * n for _ in self.layers]
        self.copper = [array('H', [0]) * n for _ in self.layers]
        self.via_cells = []
        self.live = set()   # nids of successfully routed nets; orphan partial marks
                            # of failed attempts must not count as conflicts

    def cell(self, x, y):
        ix = int(round((x - self.x0) / self.g)); iy = int(round((y - self.y0) / self.g))
        if ix < 0 or iy < 0 or ix >= self.nx or iy >= self.ny: return None
        return iy * self.nx + ix

    def world(self, c):
        return self.x0 + (c % self.nx) * self.g, self.y0 + (c // self.nx) * self.g

    def _inflate_pad(self, blocks, px, py, rad, ls, rot, infl):
        """Shape-aware pad inflation: rotated-rect / ellipse offset, NOT circumscribed
        circle (circle inflation seals 0.4mm QFN fan-out: pad 31.5x7.9 has circ radius
        16.2 but only 3.95 half-width across the pitch direction)."""
        ca, sa, t, hw, hh = rot
        g = self.g
        # bbox must cover the SHAPE-AWARE inflation extent, not the approximate
        # obstacle radius (OVAL rad 24.55 < half-length 36.7 clipped the inflation
        # and let tracks/vias pierce oval pad ends - validated gate violations).
        if t in ('RECT', 'OBLONG'):
            rr = math.hypot(hw + infl, hh + infl)
        elif t in ('ELLIPSE', 'OVAL'):
            rr = max(hw, hh) + infl
        else:
            rr = rad + infl
        rr2 = rr * rr
        cmin_x = max(0, int((px - rr - self.x0) / g)); cmax_x = min(self.nx - 1, int((px + rr - self.x0) / g))
        cmin_y = max(0, int((py - rr - self.y0) / g)); cmax_y = min(self.ny - 1, int((py + rr - self.y0) / g))
        lis = [self.li[L] for L in ls]
        rect = t in ('RECT', 'OBLONG')
        ell = t in ('ELLIPSE', 'OVAL')
        ax, ay = hw + infl, hh + infl
        for iy in range(cmin_y, cmax_y + 1):
            wy = self.y0 + iy * g
            dy = wy - py
            row = iy * self.nx
            for ix in range(cmin_x, cmax_x + 1):
                dx = self.x0 + ix * g - px
                if dx * dx + dy * dy > rr2: continue
                if rect or ell:
                    lx, ly = dx * ca - dy * sa, dx * sa + dy * ca
                    if rect:
                        if abs(lx) > ax or abs(ly) > ay: continue
                    else:
                        if (lx / ax) ** 2 + (ly / ay) ** 2 > 1.0: continue
                k = row + ix
                for li in lis: blocks[li][k] = 1

    def _pad_local(self, p, wx, wy):
        ang = math.radians((self.comp_angle.get(p['refdes'], 0) + (p.get('shape') or [0,0,0,0])[3] if len(p.get('shape') or []) > 3 else self.comp_angle.get(p['refdes'], 0)))
        dx, dy = wx - p['x'], wy - p['y']
        ca, sa = math.cos(-ang), math.sin(-ang)
        return dx * ca - dy * sa, dx * sa + dy * ca

    def pad_cells(self, p, L):
        """exact-shape cell mask of a pad on layer L (goal-on-copper guarantee)"""
        sh = p.get('shape') or ['ELLIPSE', 10, 10]
        rad = pad_extent(sh) + 1.0
        px, py = p['x'], p['y']
        cmin_x = max(0, int((px - rad - self.x0) / self.g)); cmax_x = min(self.nx - 1, int((px + rad - self.x0) / self.g))
        cmin_y = max(0, int((py - rad - self.y0) / self.g)); cmax_y = min(self.ny - 1, int((py + rad - self.y0) / self.g))
        cells = set()
        for iy in range(cmin_y, cmax_y + 1):
            wy = self.y0 + iy * self.g
            for ix in range(cmin_x, cmax_x + 1):
                wx = self.x0 + ix * self.g
                if self._in_pad(p, wx, wy): cells.add(iy * self.nx + ix)
        if not cells:
            c = self.cell(px, py)
            if c is not None: cells.add(c)
        return cells

    def _in_pad(self, p, wx, wy):
        sh = p.get('shape') or ['ELLIPSE', 10, 10]
        lx, ly = self._pad_local(p, wx, wy)
        t = sh[0]
        if t in ('RECT', 'OBLONG'):
            return abs(lx) <= sh[1] / 2 + 0.01 and abs(ly) <= sh[2] / 2 + 0.01
        if t in ('ELLIPSE', 'OVAL'):
            rx, ry = sh[1] / 2 + 0.01, sh[2] / 2 + 0.01
            return (lx / rx) ** 2 + (ly / ry) ** 2 <= 1.0
        return abs(lx) <= pad_radius(sh) and abs(ly) <= pad_radius(sh)

    def _pad_depth(self, p, wx, wy):
        """depth of point inside pad copper (mil), 0 if outside"""
        sh = p.get('shape') or ['ELLIPSE', 10, 10]
        lx, ly = self._pad_local(p, wx, wy)
        t = sh[0]
        if t in ('RECT', 'OBLONG'):
            return max(0.0, min(sh[1] / 2 - abs(lx), sh[2] / 2 - abs(ly)))
        if t in ('ELLIPSE', 'OVAL'):
            rx, ry = sh[1] / 2, sh[2] / 2
            v = (lx / rx) ** 2 + (ly / ry) ** 2
            if v >= 1: return 0.0
            return (1 - math.sqrt(v)) * min(rx, ry)
        return max(0.0, pad_radius(sh) - math.hypot(lx, ly))

    def net_base(self, net, clr, w):
        """Per-net static obstacle layers + exact own-pad copper masks.
        Other-net pads inflated by clr + w/2 (circumscribed radius, rotation-safe).
        Own-pad masks use the ACTUAL shape (rotated rect/ellipse containment) so
        endpoints/exemptions never leave real copper."""
        # track-PAD rule is 5.9843 (board DRC), stricter than track-track clr 4:
        # pad inflation must use the max, else tracks hug pads too close.
        infl = max(clr, 5.9843) + w / 2 + self.safety
        outside = self.outside_by_w.get(w) or self.outside_by_w[min(self.outside_by_w, key=lambda k: abs(k - w))]
        bases = [bytearray(outside) for _ in self.layers]
        # ownedge[L]: 0 outside own pads; else quantized depth (mil*10+1) of cell
        # inside own pad copper. Used for the provably-safe pad-interior exemption.
        ownmask = [bytearray(self.nx * self.ny) for _ in self.layers]
        own = []
        for (px, py, rad, ls, pnet, p, rot) in self.pad_blocks:
            if pnet == net:
                own.append((px, py, rad, ls, p)); continue
            self._inflate_pad(bases, px, py, rad, ls, rot, infl)
        # own-pad: clear base ONLY inside the exact own pad shape (a circumscribed
        # disk+1 clear would exceed 0.4mm pitch and erase neighbor-pad protection,
        # letting paths cut across adjacent pads). ownmask = same exact shape.
        for (px, py, rad, ls, p) in own:
            rr = pad_extent(p.get('shape')) + 1.0
            cmin_x = max(0, int((px - rr - self.x0) / self.g)); cmax_x = min(self.nx - 1, int((px + rr - self.x0) / self.g))
            cmin_y = max(0, int((py - rr - self.y0) / self.g)); cmax_y = min(self.ny - 1, int((py + rr - self.y0) / self.g))
            for L in ls:
                b = bases[self.li[L]]; om = ownmask[self.li[L]]
                for iy in range(cmin_y, cmax_y + 1):
                    wy = self.y0 + iy * self.g
                    row = iy * self.nx
                    for ix in range(cmin_x, cmax_x + 1):
                        wx = self.x0 + ix * self.g
                        dep = self._pad_depth(p, wx, wy)
                        if dep > 0:
                            k = row + ix
                            b[k] = 0
                            v = min(255, int(dep * 10) + 1)
                            if v > om[k]: om[k] = v
        return bases, ownmask

    def mark_path(self, net_id, cells_by_layer, w, clr=0):
        """Reserve ownership zone (routed[]) + lower clearance budget around the
        path. Budget influence radius covers the widest class so any later net can
        be judged exactly. Returns True on actual copper overlap (conflict)."""
        rad = max(1, int(math.ceil((w / 2 + clr) / self.g)))   # ownership zone
        crad = max(1, int(math.ceil((w / 2) / self.g)))         # actual copper
        R = max(1, int(math.ceil((w / 2 + self.max_clr + self.max_w / 2 + self.safety) / self.g)))
        hit = False
        nid = net_id + 1
        hw = w / 2 + self.safety
        g = self.g
        for L, cells in cells_by_layer.items():
            li = self.li[L]
            r = self.routed[li]; cf = self.conflict[li]; cu = self.copper[li]; bu = self.budget[li]
            for c in cells:
                ix, iy = c % self.nx, c // self.nx
                for dy in range(-rad, rad + 1):
                    yy = iy + dy
                    if yy < 0 or yy >= self.ny: continue
                    rowoff = yy * self.nx
                    for dx in range(-rad, rad + 1):
                        xx = ix + dx
                        if 0 <= xx < self.nx: r[rowoff + xx] = nid
                for dy in range(-crad, crad + 1):
                    yy = iy + dy
                    if yy < 0 or yy >= self.ny: continue
                    rowoff = yy * self.nx
                    for dx in range(-crad, crad + 1):
                        xx = ix + dx
                        if 0 <= xx < self.nx:
                            k = rowoff + xx; prev = cu[k]
                            if prev and prev != nid and prev in self.live: cf[k] = 1; hit = True
                            cu[k] = nid
                for dy in range(-R, R + 1):
                    yy = iy + dy
                    if yy < 0 or yy >= self.ny: continue
                    rowoff = yy * self.nx
                    dym = dy * g
                    for dx in range(-R, R + 1):
                        xx = ix + dx
                        if not (0 <= xx < self.nx): continue
                        k = rowoff + xx
                        d = int(math.hypot(dx * g, dym) - hw)
                        if d < bu[k]: bu[k] = d
        return hit

    def mark_via(self, net_id, x, y, clr):
        rr = self.via_r + clr
        R = max(1, int(math.ceil((self.via_r + self.max_clr + self.max_w / 2 + self.safety) / self.g)))
        cmin_x = max(0, int((x - R * self.g - self.x0) / self.g)); cmax_x = min(self.nx - 1, int((x + R * self.g - self.x0) / self.g))
        cmin_y = max(0, int((y - R * self.g - self.y0) / self.g)); cmax_y = min(self.ny - 1, int((y + R * self.g - self.y0) / self.g))
        rr2 = rr * rr
        cr = self.via_r
        cr2 = cr * cr
        nid = net_id + 1; hit = False
        # via-to-track rule (5.9843) is stricter than track-track (4.0157): lower
        # the budget around vias by the difference so tracks routed LATER keep
        # via clearance with the same scalar need check (validated 545 violations).
        hv = self.via_r + self.safety + (5.9843 - 4.0157)
        for li in range(len(self.layers)):
            r = self.routed[li]; cf = self.conflict[li]; cu = self.copper[li]; bu = self.budget[li]
            for iy in range(cmin_y, cmax_y + 1):
                dy = self.y0 + iy * self.g - y
                rowoff = iy * self.nx
                for ix in range(cmin_x, cmax_x + 1):
                    dx = self.x0 + ix * self.g - x
                    d2 = dx * dx + dy * dy
                    k = rowoff + ix
                    if d2 <= rr2: r[k] = nid
                    if d2 <= cr2:
                        prev = cu[k]
                        if prev and prev != nid and prev in self.live: cf[k] = 1; hit = True
                        cu[k] = nid
                    d = int(math.sqrt(d2) - hv)
                    if d < bu[k]: bu[k] = d
        return hit

def octile(dx, dy):
    dx, dy = abs(dx), abs(dy)
    return (dx + dy) + (1.41421356 - 2) * min(dx, dy)

def astar(grid, bases, ownmask, net_id, start, targets, cfg, w, clr, max_expand=300000):
    """start=(x,y,layer); targets=[(x,y,layer,pad_radius)] — reach any target.
    Returns (path_cells [(cell,layer)...], via_points [(x,y)]) or (None, reason)."""
    g = grid.g
    hard = cfg.get('hard_obstacles', False)
    need = w / 2 + clr + grid.safety
    depth_need = max(6, int((w / 2 - 2.5) * 10) + 1)
    via_need = grid.via_need
    pp = cfg.get('present_penalty', 30.0)
    sp = cfg.get('share_penalty', 8.0)
    sc = grid.cell(start[0], start[1])
    if sc is None: return None, 'start off grid'
    sl = grid.li[start[2]]
    tgt = []
    for (tx, ty, tl, pr, tmask) in targets:
        tc = grid.cell(tx, ty)
        if tc is None: continue
        tgt.append((tc, grid.li[tl], tx, ty, max(pr, g), tmask))
    if not tgt: return None, 'no targets on grid'
    def h(c, L):
        ix, iy = c % grid.nx, c // grid.nx
        wx, wy = grid.x0 + ix * g, grid.y0 + iy * g
        best = 1e18
        for (tc, tl, tx, ty, pr, tm) in tgt:
            d = octile(wx - tx, wy - ty)
            if tl != L: d += cfg['via_penalty']
            if d < best: best = d
        return best
    nl = len(grid.layers)
    startK = sc * nl + sl
    gscore = {startK: 0.0}
    came = {}
    via_at = {}
    pq = [(h(sc, sl), 0.0, startK)]
    expanded = 0
    DIRS = [(1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0),
            (1, 1, 1.41421356), (1, -1, 1.41421356), (-1, 1, 1.41421356), (-1, -1, 1.41421356)]
    while pq:
        f, gc, k = heapq.heappop(pq)
        if gc > gscore.get(k, 1e18) + 1e-9: continue
        c, L = divmod(k, nl)
        for (tc, tl, tx, ty, pr, tm) in tgt:
            if tl == L:
                # goal = endpoint ON the TARGET pad's actual copper (per-target cell
                # mask), or within one grid step of center for sub-grid pads.
                if c in tm or (c == tc):
                    keys = _keys_along(came, k)
                    path = [(kk // nl, kk % nl) for kk in reversed(keys)]
                    vias = [via_at[kk] for kk in keys if kk in via_at]
                    return path, vias
        expanded += 1
        if expanded > max_expand: return None, f'expand limit {max_expand}'
        if len(pq) > 400000: return None, 'pq memory limit'
        base = bases[L]; rout = grid.routed[L]; cf = grid.conflict[L]; bu = grid.budget[L]; om = ownmask[L]
        ix, iy = c % grid.nx, c // grid.nx
        lc = cfg['layer_cost'].get(grid.layers[L], 1.0)
        for dx, dy, step in DIRS:
            nx_, ny_ = ix + dx, iy + dy
            if nx_ < 0 or ny_ < 0 or nx_ >= grid.nx or ny_ >= grid.ny: continue
            nc = ny_ * grid.nx + nx_
            if base[nc]: continue
            rv = rout[nc]
            extra = 0.0
            if rv == net_id + 1:
                pass  # own copper walkable
            elif hard:
                # budget check MUST run on every cell, not only ownership-zone
                # cells: ownership radius (w/2+clr) is SMALLER than the required
                # clearance distance (w/2+clr+w_other/2), so rv==0 cells still
                # carry a lowered budget (validated: nesting this under rv!=0
                # let tracks pass at gap 2-4mil / via gap 3mil).
                # Pad-interior exemption ONLY at depth e >= hw-2.5 (provable:
                # other copper keeps >=5.9843+safety from pad EDGE via base
                # inflation, our protrusion = hw-e, gap >= 4.08mil).
                if bu[nc] < need and not (om[nc] >= depth_need and bu[nc] >= 5):
                    continue
            elif rv:
                extra = pp if cf[nc] else sp
            nk = nc * nl + L
            ng = gc + step * g * lc + extra
            if ng < gscore.get(nk, 1e18) - 1e-9:
                gscore[nk] = ng; came[nk] = (k, False)
                via_at.pop(nk, None)   # state improved by WALK: any stale via
                                       # marker must go, else reconstruction emits
                                       # phantom vias along straight runs (validated:
                                       # 234 vias on a 2-pad net, 7765 hole2hole)
                heapq.heappush(pq, (ng + h(nc, L), ng, nk))
        # via: switch layer at same cell (through via -> check ALL layers)
        if rout[c] in (0, net_id + 1) and not base[c]:
            okc = True
            if hard:
                if grid.via_outline[c]: okc = False
                else:
                    for L2 in range(nl):
                        # NO own-pad exemption for vias: via copper (r12) protrudes far
                        # beyond pad edge while other nets only clear the pad edge
                        # (validated short: XI via inside X1 pad vs XO track).
                        if grid.via_pad_block[L2][c]: okc = False; break
                        if grid.budget[L2][c] < via_need: okc = False; break
            if okc:
                for L2 in range(nl):
                    if L2 == L: continue
                    if bases[L2][c]: continue
                    rv2 = grid.routed[L2][c]
                    if rv2 and rv2 != net_id + 1:
                        if hard: continue
                    nk = c * nl + L2
                    ng = gc + cfg['via_penalty']
                    if ng < gscore.get(nk, 1e18) - 1e-9:
                        gscore[nk] = ng; came[nk] = (k, True)
                        via_at[nk] = grid.world(c)
                        heapq.heappush(pq, (ng + h(c, L2), ng, nk))
    return None, 'no path (congestion)'

def _keys_along(came, k):
    out = []
    while k in came:
        out.append(k); k = came[k][0]
    out.append(k)
    return out

def path_to_tracks(grid, path, vias, net, w):
    """Compress collinear runs; emit segments + via records."""
    tracks = []
    runs = []
    cur = [path[0]]
    for i in range(1, len(path)):
        if path[i][1] != path[i - 1][1]:
            runs.append(cur); cur = [path[i]]
        else:
            cur.append(path[i])
    runs.append(cur)
    for run in runs:
        if len(run) < 2: continue
        L = grid.layers[run[0][1]]
        pts = [grid.world(c) for (c, _) in run]
        simp = [pts[0]]
        for i in range(1, len(pts) - 1):
            ax, ay = simp[-1]; bx, by = pts[i]; cx, cy = pts[i + 1]
            cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
            if abs(cross) > 1e-6: simp.append(pts[i])
        simp.append(pts[-1])
        for i in range(len(simp) - 1):
            x1, y1 = simp[i]; x2, y2 = simp[i + 1]
            if abs(x1 - x2) < 1e-6 and abs(y1 - y2) < 1e-6: continue
            tracks.append({'net': net, 'layerId': L, 'x1': round(x1, 3), 'y1': round(y1, 3), 'x2': round(x2, 3), 'y2': round(y2, 3), 'w': w})
    return tracks

def route_net(grid, net, pads, cfg, net_id, cls, bga_refs=(), cls_name='sig'):
    w = cls['w']; clr = cls['clr']
    if any(p['refdes'] in bga_refs for p in pads):
        w = min(w, 4); clr = min(clr, 4)
    # power neck-down at fine-pitch QFN pads: a 15-20mil rail on a 7.9mil-wide
    # QFN pad protrudes beyond the pad and shorts against adjacent escapes.
    neck = cfg.get('neck') or {}
    if cls_name in neck.get('classes', []) and any(p['refdes'] in neck.get('refs', []) for p in pads):
        w = min(w, neck.get('w', 10))
    bases, ownmask = grid.net_base(net, clr, w)
    # TH pads carry layerId=12 (through marker): targetable on ANY routing layer
    targets_all = []
    for p in pads:
        L = p['layerId']
        if L in grid.li and not (p.get('hole') or p.get('through')):
            targets_all.append((p['x'], p['y'], L, _pad_rad(p), grid.pad_cells(p, L)))
        else:
            for LL in grid.layers:
                targets_all.append((p['x'], p['y'], LL, _pad_rad(p), grid.pad_cells(p, LL)))
    connected = [targets_all[0]]
    remaining = [t for t in targets_all[1:] if not (t[0] == connected[0][0] and t[1] == connected[0][1])]
    all_tracks = []; all_vias = []; conflicted = False
    while remaining:
        best = None; bestD = 1e18; startPt = None
        for t in remaining:
            for cpt in connected:
                d = octile(t[0] - cpt[0], t[1] - cpt[1]) + (0 if t[2] == cpt[2] else cfg['via_penalty'])
                if d < bestD: bestD = d; best = t; startPt = cpt
        path, vias = astar(grid, bases, ownmask, net_id, (startPt[0], startPt[1], startPt[2]), [best], cfg, w, clr)
        if path is None:
            # keep the partial tree already grown (max connectivity); the missing
            # pad is reported for limited hand-fix instead of dropping the whole net
            if all_tracks:
                return {'tracks': all_tracks, 'vias': all_vias, 'conflicted': conflicted, 'partial': True}, f'PARTIAL pad {best[0]:.0f},{best[1]:.0f}: {vias}', conflicted
            return None, f'pad {best[0]:.0f},{best[1]:.0f}: {vias}', False
        byL = defaultdict(list)
        for (c, L) in path: byL[grid.layers[L]].append(c)
        if grid.mark_path(net_id, dict(byL), w, clr): conflicted = True
        for (vx, vy) in vias:
            if grid.mark_via(net_id, vx, vy, clr): conflicted = True
            all_vias.append({'net': net, 'x': round(vx, 3), 'y': round(vy, 3), 'hole': cfg['via_hole'], 'dia': cfg['via_dia']})
        all_tracks.extend(path_to_tracks(grid, path, vias, net, w))
        connected.append(best)
        remaining = [t for t in remaining if not (t[0] == best[0] and t[1] == best[1])]
    return {'tracks': all_tracks, 'vias': all_vias, 'conflicted': conflicted}, None, conflicted

def pad_radius(sh):
    """Obstacle radius for a pad shape. POLYGON (e.g. SOT-89 tab) must use its
    path bounds, not the 6mil default, or large tabs are underestimated."""
    sh = sh or ['ELLIPSE', 10, 10]
    t = sh[0]
    if t == 'ELLIPSE': return max(sh[1], sh[2]) / 2
    if t in ('RECT', 'OBLONG'): return math.hypot(sh[1], sh[2]) / 2
    if t == 'OVAL': return max(sh[1], sh[2]) / 2 * 0.5 + min(sh[1], sh[2]) / 2 * 0.5
    if t == 'POLYGON':
        pts = sh[1] if len(sh) > 1 and isinstance(sh[1], list) else []
        coords = []
        i = 0
        while i < len(pts):
            if isinstance(pts[i], (int, float)) and i + 1 < len(pts) and isinstance(pts[i + 1], (int, float)):
                coords.append((pts[i], pts[i + 1])); i += 2
            else: i += 1
        if coords:
            cx = sum(c[0] for c in coords) / len(coords); cy = sum(c[1] for c in coords) / len(coords)
            return max(math.hypot(c[0] - cx, c[1] - cy) for c in coords)
        return 6
    return 6

def _pad_rad(p):
    return pad_radius(p.get('shape'))

def pad_extent(sh):
    """max reach of pad copper from center (bbox-safe, unlike OVAL approx radius)"""
    sh = sh or ['ELLIPSE', 10, 10]
    if sh[0] in ('RECT', 'OBLONG'): return math.hypot(sh[1], sh[2]) / 2
    return max(sh[1], sh[2]) / 2

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--model', required=True); ap.add_argument('--out', required=True)
    ap.add_argument('--config'); ap.add_argument('--skip-nets', default='GND')
    ap.add_argument('--only-nets', default=''); ap.add_argument('--passes', type=int, default=3)
    ap.add_argument('--grid', type=float, default=2.0); ap.add_argument('--clear', action='store_true')
    ap.add_argument('--verbose', action='store_true')
    a = ap.parse_args()
    model = json.load(open(a.model, encoding='utf-8'))
    cfg = json.loads(json.dumps(DEFAULT_CFG))
    if a.config:
        user = json.load(open(a.config, encoding='utf-8'))
        for k, v in user.items():
            if k == 'classes': cfg['classes'].update(v)
            elif k == 'layer_cost': cfg['layer_cost'] = {int(kk): vv for kk, vv in v.items()}
            else: cfg[k] = v
    skip = {s.strip().upper() for s in a.skip_nets.split(',') if s.strip()}
    only = {s.strip().upper() for s in a.only_nets.split(',') if s.strip()}
    pads_by = defaultdict(list)
    pad_cnt = defaultdict(int)
    for p in model['pads']:
        pad_cnt[p['refdes']] += 1
        if p['net']: pads_by[p['net']].append(p)
    bga_refs = {r for r, n in pad_cnt.items() if n >= cfg.get('bga_min_pads', 64)}
    nets = []
    for net, pads in pads_by.items():
        if net.upper() in skip: continue
        if only and net.upper() not in only: continue
        if len(pads) < 2: continue
        cls = net_class(net, cfg)
        if cls == 'gnd': continue
        if cls not in cfg['classes']: cls = 'sig'
        xs = [p['x'] for p in pads]; ys = [p['y'] for p in pads]
        diag = math.hypot(max(xs) - min(xs), max(ys) - min(ys))
        nets.append((net, pads, cls, diag))
    order = {c: i for i, c in enumerate(cfg['order'])}
    # explicit spatial net order (fan-out turn sequencing): listed nets first, in
    # the given order; rest by class priority. Prevents lower-pad-first vertical
    # escapes sealing upper pads' radial fan-out channels.
    norder = {n: i for i, n in enumerate(cfg.get('net_order', []))}
    def sortkey(t):
        if t[0] in norder: return (0, norder[t[0]], 0)
        return (1, order.get(t[2], 99), -t[3] if order.get(t[2], 99) < 3 else t[3])
    nets.sort(key=sortkey)
    grid = Grid(model, cfg, a.grid)
    print(f'grid {grid.nx}x{grid.ny}x{len(grid.layers)} @{a.grid}mil; {len(nets)} nets to route; hard={cfg.get("hard_obstacles")}', flush=True)
    t0 = time.time()
    plan_tracks = []; plan_vias = []
    routed = {}; failed = {}
    nid_counter = 0   # monotonic: failed nets' partial marks keep a UNIQUE owner id
                      # so later nets never mistake orphan copper for their own
    for pas in range(1, a.passes + 1):
        if pas == 1:
            todo = list(nets)
        else:
            keep = {net: r for net, r in routed.items() if not r.get('conflicted')}
            grid = Grid(model, cfg, a.grid)
            routed = {}; plan_tracks = []; plan_vias = []
            for net, r in keep.items():
                nid = nid_counter; nid_counter += 1
                nclr = cfg['classes'][net_class(net, cfg)]['clr']
                for t in r['tracks']:
                    grid.mark_path(nid, {t['layerId']: _segment_cells(grid, t)}, t['w'], nclr)
                for v in r['vias']:
                    grid.mark_via(nid, v['x'], v['y'], nclr)
                routed[net] = r
                plan_tracks.extend(r['tracks']); plan_vias.extend(r['vias'])
            cfg['present_penalty'] = cfg.get('present_penalty', 30.0) * 1.6
            todo = [n for n in nets if n[0] not in routed]
            todo.sort(key=sortkey)
            print(f'pass {pas}: kept {len(keep)} clean, rip up {len(todo)} (conflicted+failed), present_penalty={cfg["present_penalty"]:.0f}', flush=True)
        for i, (net, pads, cls, diag) in enumerate(todo):
            nid = nid_counter; nid_counter += 1
            res, reason, conf = route_net(grid, net, pads, cfg, nid, cfg['classes'][cls], bga_refs, cls)
            if res is None:
                failed[net] = reason
                if a.verbose: print(f'  FAIL {net} ({cls}): {reason}', flush=True)
            else:
                routed[net] = res
                if res.get('partial'):
                    failed[net] = reason   # report missing pad for hand-fix
                    if a.verbose: print(f'  PARTIAL {net} ({cls}): {reason}', flush=True)
                else:
                    failed.pop(net, None)
                plan_tracks.extend(res['tracks']); plan_vias.extend(res['vias'])
            if a.verbose and (i + 1) % 25 == 0:
                print(f'  pass{pas} {i+1}/{len(todo)} routed={len(routed)} failed={len(failed)} t={time.time()-t0:.0f}s', flush=True)
        nconf = sum(1 for r in routed.values() if r.get('conflicted'))
        print(f'pass {pas} done: routed={len(routed)} failed={len(failed)} conflicted={nconf} t={time.time()-t0:.0f}s', flush=True)
        if not failed and nconf == 0: break
    out = {'pcb': model['pcb']['name'], 'clearCopper': a.clear, 'tracks': plan_tracks, 'vias': plan_vias,
           'stats': {'routed': len(routed), 'failed': len(failed), 'conflicted': sum(1 for r in routed.values() if r.get('conflicted')), 'tracks': len(plan_tracks), 'vias': len(plan_vias), 'seconds': round(time.time() - t0, 1)},
           'unrouted': [{'net': n, 'reason': r} for n, r in failed.items()]}
    json.dump(out, open(a.out, 'w', encoding='utf-8'))
    print(json.dumps(out['stats'], indent=2))
    if failed:
        print('UNROUTED (agent must hand-fix or adjust layout/config):')
        for n, r in list(failed.items())[:40]: print(f'  {n}: {r}')

def _segment_cells(grid, t):
    cells = []
    x1, y1, x2, y2 = t['x1'], t['y1'], t['x2'], t['y2']
    n = max(2, int(math.hypot(x2 - x1, y2 - y1) / grid.g) + 1)
    for i in range(n + 1):
        x = x1 + (x2 - x1) * i / n; y = y1 + (y2 - y1) * i / n
        c = grid.cell(x, y)
        if c is not None: cells.append(c)
    return cells

if __name__ == '__main__':
    main()
