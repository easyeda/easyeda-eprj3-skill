/* Read-only cold exports. Keep target selection explicit and restore PCB focus. */
const A = __CLI__.args || {};
const out = { ok: false };
let pcbUuid;
try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!Array.isArray(info?.data) || info.data.length !== 1) throw Error('Expected exactly one board');
  const board = info.data[0], pages = board.schematic?.page;
  if (!board.pcb?.uuid || !board.schematic?.uuid || !Array.isArray(pages) || !pages.length
    || pages.some(p => !p.uuid) || new Set(pages.map(p => p.uuid)).size !== pages.length) {
    throw Error('Missing or ambiguous schematic/PCB documents');
  }
  if (board.pcb.uuid !== A.pcbUuid || board.schematic.uuid !== A.schematicUuid) throw Error('Cold export target differs from board readback');
  pcbUuid = board.pcb.uuid;
  out.project = { pcbUuid, schematicUuid: board.schematic.uuid, pageUuids: pages.map(p => p.uuid) };
  const openedSch = await eda.dmt_EditorControl.openDocument(pages[0].uuid);
  if (openedSch === false) throw Error('Schematic document open failed');
  const sch = await eda.sch_ManufactureData.getNetlistFile('interactive-cold-sch', 'JLCEDA');
  if (!sch || typeof sch.text !== 'function') throw Error('Schematic netlist export unavailable');
  out.jlcNetlist = await sch.text();
  const openedPcb = await eda.dmt_EditorControl.openDocument(pcbUuid);
  if (openedPcb === false) throw Error('PCB document open failed');
  const pcb = await eda.pcb_ManufactureData.getNetlistFile('interactive-cold-pcb', 'Protel2');
  if (!pcb || typeof pcb.text !== 'function') throw Error('PCB netlist export unavailable');
  out.pcbNetlist = await pcb.text();
  if (!out.jlcNetlist?.trim() || !out.pcbNetlist?.trim()) throw Error('Cold netlist export is empty');
  out.ok = true;
} catch (error) {
  out.error = String(error?.message || error);
} finally {
  if (pcbUuid) {
    try {
      if (await eda.dmt_EditorControl.openDocument(pcbUuid) === false) throw Error('PCB focus restore failed');
    } catch (error) { out.ok = false; out.restoreError = String(error?.message || error); }
  }
}
return out;
