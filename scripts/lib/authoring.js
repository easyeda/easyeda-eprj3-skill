'use strict';
/**
 * authoring.js — the OFFICIAL design authoring helpers.
 *
 * Big boards (50–150 parts) are not hand-written as JSON: the agent writes a
 * short generator file (`board.gen.js`) that receives the helper object `A`
 * and returns the design. build.js runs it with `--gen board.gen.js`.
 *
 *   module.exports = (A) => {
 *     A.name('esp32s31-hmi');
 *     A.power('3V3', 'up'); A.power('GND', 'down');
 *     A.block('POWER', { desc: '电源输入与保护' });
 *     A.cap('VBUS', 'GND', '10uF');
 *     A.chip({ id: 'U9', name: 'TG28', pins: { 1: 'VSYS', 2: 'GND' },
 *              footprint: { auto: 'QFN', pins: 20 }, autoNC: true,
 *              pinoutSource: '按 datasheet 手工绘制（用户已确认）' });
 *     A.block('MCU', { desc: '主控' });
 *     A.ic({ id: 'U1', ic: 'STM32F103C8T6', pins: { 1: '3V3' }, autoNC: true });
 *     A.place('J1', [300, 150, 0]);
 *     return A.design();
 *   };
 *
 * Refdes are auto-numbered per prefix when omitted; parts join the current
 * block; connectors (A.conn / designator J) are W003-exempt; `autoNC` maps
 * every unmapped inline/IC pin to "NC".
 */

// Both authored JSON and a live generator use the same declarations and gates.
function toolsFor(input, geometry) {
  return {
    review: () => require('./layout-review').review(input(), geometry),
    placement: request => require('./pcb-placement').placementCandidates(input(), geometry, request),
    compare: request => require('./pcb-placement').comparePlacements(input(), geometry, request),
    route: request => require('./pcb-routing').routeCandidates(input(), geometry, request),
    bundle: request => require('./pcb-routing').bundleCandidates(input(), geometry, request),
    meander: request => require('./pcb-routing').meanderCandidate(input(), geometry, request),
    routingOrder: declarations => require('./pcb-relations').routingOrder(input(), geometry, declarations),
    capacity: request => require('./pcb-relations').corridorCapacity(request)
  };
}

function pcbTools(design, geometry) {
  return toolsFor(() => design, geometry);
}

function createAuthoring() {
  const design = {
    powers: {},
    blocks: [],
    parts: [],
    nets: {},
    pcb: {}
  };
  const counters = {};
  let currentBlock = null;
  let expect_ = null;
  const selectedDevices = [];   // typed recipes record what the binder chose
  // every id ever handed out (auto-numbered OR explicit) — a later explicit id
  // colliding with an auto one is a hard error at the point of use (report P3)
  const usedIds = new Set();
  const die = (msg) => { throw new Error(msg); };

  const nextRef = (prefix) => {
    counters[prefix] = counters[prefix] || 0;
    let id;
    do {
      counters[prefix] += 1;
      id = `${prefix}${counters[prefix]}`;
    } while (usedIds.has(id));
    return id;
  };

  const joinBlock = (id) => {
    if (currentBlock !== null) design.blocks[currentBlock].parts.push(id);
  };

  const push = (p) => {
    if (usedIds.has(p.id)) die(`duplicate part id "${p.id}"`);
    usedIds.add(p.id);
    design.parts.push(p);
    joinBlock(p.id);
    return p;
  };

  const A = {
    // ------- document level
    name(n) { design.name = n; return A; },
    sheets(n) { design.sheets = n; return A; },
    board(width, height, layers = 2) { design.board = { width, height, layers }; return A; },
    schematicLayout(sch) { design.sch = sch; return A; },
    pcbLayout(pcb) { design.pcb = { ...design.pcb, ...pcb }; return A; },
    power(net, dir) { design.powers[net] = dir === 'down' ? 'down' : 'up'; return A; },
    net(net, opts) { design.nets[net] = opts || {}; return A; },
    frame(opts) { design.frame = opts || {}; return A; },
    pcbRules(rules) { design.pcb = Object.assign({}, design.pcb, { rules }); return A; },
    pcbTools(geometry) { return toolsFor(() => A.design(), geometry); },
    place(id, pos) { design.pcb.place = design.pcb.place || {}; design.pcb.place[id] = pos; return A; },
    pair(a, b) { expect_ = expect_ || {}; expect_.pairs = expect_.pairs || []; expect_.pairs.push([a, b]); return A; },
    expect(obj) { expect_ = Object.assign(expect_ || {}, obj); return A; },
    autoNC() { design.autoNC = true; return A; },

    // ------- blocks: every part after block() joins it
    block(title, opts) {
      const o = opts || {};
      design.blocks.push({ title, desc: o.desc, sheet: o.sheet, parts: [] });
      currentBlock = design.blocks.length - 1;
      return A;
    },

    // ------- generic part (full control)
    part(obj) {
      const p = Object.assign({}, obj);
      if (!p.id) {
        // default prefix from the symbol's own designator (report P3: diodes
        // used to come out as U8)
        const prefix = (p.symbol && typeof p.symbol === 'object' && p.symbol.designator)
          || p.designator || 'U';
        p.id = nextRef(String(prefix).replace(/\?$/, ''));
      }
      return push(p);
    },

    // ------- passives / diodes / leds
    res(net1, net2, value, fp) { return push({ id: nextRef('R'), symbol: 'RES', footprint: fp || 'R0603', value, pins: { 1: net1, 2: net2 } }); },
    cap(net1, net2, value, fp) { return push({ id: nextRef('C'), symbol: 'CAP', footprint: fp || 'C0603', value, pins: { 1: net1, 2: net2 } }); },
    ind(net1, net2, value, fp) { return push({ id: nextRef('L'), symbol: 'IND', footprint: fp || 'L0603', value, pins: { 1: net1, 2: net2 } }); },
    diode(net1, net2, value, fp, opts) {
      const o = opts || {};
      const p = { id: nextRef(o.idPrefix || 'D'), symbol: 'DIODE', footprint: fp || 'SMA', value, pins: { 1: net1, 2: net2 } };
      if (o.role) p.role = o.role;
      return push(p);
    },
    led(netA, netK, value, fp) {
      return push({ id: nextRef('D'), symbol: 'LED', footprint: fp || 'LED0603', value, polarity: { 1: '+', 2: '-' }, pins: { 1: netA, 2: netK } });
    },

    // ------- IC by library entry (official evidence path)
    ic(opts) {
      const o = Object.assign({}, opts);
      if (!o.id) o.id = nextRef('U');
      o.autoNC = o.autoNC !== false;                 // IC parts default to autoNC
      return push(o);
    },

    // ------- chip: inline symbol + footprint (self-build fallback path)
    // `pins` maps pin → NET. `pinNames` maps pin → SYMBOL PIN NAME, so a real
    // IC can have pin 1 named "G" while its net is "PUMP_EN" (report P1).
    // Without pinNames the pin name defaults to the net name. `pins` may also
    // be an array ['num:name:dir:side', …] (explicit spec form).
    //
    // `units` turns the chip into a MULTI-PART component (one footprint, one
    // designator, N schematic symbols — U34A / U34B / …). Each unit is
    //   { id:'A', name:'HDMI', pins:{A19:'HTX0P', …} [, pinNames] [, groups] }
    // where `groups` further splits a unit into visually separated banks:
    //   groups:[{ name:'DQ', pins:{…} }, { name:'DQS', pins:{…} }].
    // The part carries the merged pin→net map so validation and the PCB pad
    // binding see ONE component; design.js expands units into schematic parts.
    chip(opts) {
      const o = Object.assign({}, opts);
      if (!o.id) o.id = nextRef(o.designator || 'U');
      if (usedIds.has(o.id)) die(`duplicate part id "${o.id}" — the id is already taken (explicit id or auto-numbered)`);
      if (Array.isArray(o.units) && o.units.length) {
        const merged = {};
        const units = o.units.map((u) => {
          const pins = {};
          const addPins = (map) => {
            if (!map || typeof map !== 'object') return;
            for (const [k, v] of Object.entries(map)) {
              if (v === null || v === undefined || v === '') continue;
              const num = String(k);
              const net = String(v);
              pins[num] = net;
              if (merged[num] !== undefined && merged[num] !== net) die(`chip "${o.id}": pin "${num}" appears in two units with different nets`);
              merged[num] = net;
            }
          };
          addPins(u.pins);                       // flat pins {num: net}
          (Array.isArray(u.groups) ? u.groups : []).forEach((g) => addPins(g && g.pins));
          return {
            id: String(u.id),
            name: u.name || '',
            pins,
            pinNames: u.pinNames || null,
            groups: Array.isArray(u.groups) && u.groups.length ? u.groups : null
          };
        });
        const p = {
          id: o.id,
          name: o.name || null,
          designator: o.designator || 'U',
          units,
          pins: merged,
          footprint: o.footprint || null,
          value: o.value
        };
        if (o.pitch) p.pitch = o.pitch;
        if (o.autoNC !== false) p.autoNC = true;
        if (o.pinoutSource) p.pinoutSource = o.pinoutSource;
        if (o.bridge) p.bridge = 'ok';
        return push(p);
      }
      const pinsIn = o.pins || {};
      const pinNames = o.pinNames || null;
      let pinList;
      let netMap;
      if (Array.isArray(pinsIn)) {
        pinList = pinsIn.map((s) => String(s));
        netMap = Object.fromEntries(pinsIn.map((s) => {
          const t = String(s).split(':');
          return [t[0], t[1] || t[0]];
        }));
      } else {
        pinList = Object.entries(pinsIn).map(([num, net]) => `${num}:${(pinNames && pinNames[num]) || net}`);
        netMap = Object.assign({}, pinsIn);
      }
      const symbol = {
        name: o.symbolName || `${o.name || o.id}_SYM`,
        designator: o.designator || 'U',
        pins: pinList
      };
      if (o.pitch) symbol.pitch = o.pitch;
      const p = {
        id: o.id,
        symbol,
        footprint: o.footprint,
        value: o.value,
        name: o.name,
        pins: netMap
      };
      if (o.autoNC !== false) p.autoNC = true;
      if (o.pinoutSource) p.pinoutSource = o.pinoutSource;
      if (o.bridge) p.bridge = 'ok';
      return push(p);
    },

    // ------- connector: W003-exempt by construction
    conn(opts) {
      const o = Object.assign({}, opts);
      if (!o.id) o.id = nextRef('J');
      o.designator = o.designator || 'J';
      o.bridge = 'ok';
      return A.chip(o);
    },

    // ------- typed recipes: merge a validated sub-circuit into this design
    // A.recipe('ldo-typed', { device: 'AMS1117-3.3', set: { cout: '22uF' },
    //                         net: { VIN: 'VBAT' } })
    // The device is chosen by class + roles unless `device` names one; ids
    // that collide with what the generator already created are suffixed.
    recipe(name, opts) {
      const M = require('./merge');
      const o = opts || {};
      const resolved = M.resolveRecipe(name, o.set, o.net, { device: o.device });
      const merged = M.merge(design, resolved.recipe, {
        suffix: o.suffix,
        params: resolved.params,
        netRenames: o.net || {}
      });
      Object.assign(design, merged.design);
      for (const p of design.parts) usedIds.add(p.id);
      if (resolved.device) selectedDevices.push(resolved.device);
      return A;
    },

    /** Devices the typed recipes picked (for the build log / report). */
    selectedDevices() { return selectedDevices.slice(); },

    // ------- output
    design() {
      const out = Object.assign({}, design);
      if (expect_) out.expect = expect_;
      return out;
    }
  };
  return A;
}

module.exports = { createAuthoring, pcbTools };
