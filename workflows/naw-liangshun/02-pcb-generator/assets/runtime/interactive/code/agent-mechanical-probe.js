/* Read-only field evidence. Run on an already isolated, explicitly selected PCB. */
const info = await eda.dmt_Project.getCurrentProjectInfo();
const pcbUuid = info?.data?.[0]?.pcb?.uuid;
if (!pcbUuid) throw Error('No current PCB document');
await eda.dmt_EditorControl.openDocument(pcbUuid);
const read = (object, method) => {
  try {
    if (typeof object?.[method] !== 'function') return { ok: false, reason: 'GETTER_UNAVAILABLE' };
    return { ok: true, value: object[method]() };
  } catch (e) { return { ok: false, reason: String(e.message || e) }; }
};
const fields = {
  id: 'getState_PrimitiveId', parentId: 'getState_ParentComponentPrimitiveId',
  number: 'getState_PadNumber', x: 'getState_X', y: 'getState_Y',
  layer: 'getState_Layer', rotation: 'getState_Rotation', pad: 'getState_Pad',
  hole: 'getState_Hole', holeOffsetX: 'getState_HoleOffsetX',
  holeOffsetY: 'getState_HoleOffsetY', holeRotation: 'getState_HoleRotation',
  metallization: 'getState_Metallization', specialPad: 'getState_SpecialPad',
};
const components = [];
for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
  const id = c.getState_PrimitiveId();
  const pads = [];
  for (const p of await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)) {
    const getters = Object.fromEntries(Object.entries(fields).map(([key, method]) => [key, read(p, method)]));
    const raw = {};
    for (const key of ['id','primitiveId','parentId','num','padNumber','x','y','layer','rotation','pad','hole','holeOffsetX','holeOffsetY','holeRotation','metallization','padOffsetX','padOffsetY','relativeAngle','plated']) {
      if (p[key] !== undefined) raw[key] = p[key];
    }
    let rawPin = null, serializationError = null;
    try { rawPin = JSON.parse(JSON.stringify(p)); } catch (e) { serializationError = String(e.message || e); }
    pads.push({getters,raw,rawKeys:Object.keys(p),rawPin,serializationError});
  }
  components.push({id,ref:c.getState_Designator(),x:c.getState_X(),y:c.getState_Y(),rotation:c.getState_Rotation(),layer:c.getState_Layer(),pads});
}
let stackup;
try { stackup = {ok:true,value:await eda.pcb_Layer.getStackup()}; }
catch (e) { stackup = {ok:false,reason:String(e.message || e)}; }
return {ok:true,schema:'pcb-native-mechanical-probe/v1',pcbUuid,components,stackup};
