/** 泪滴适用性和实际铜形证明；不能只凭实体引用或最小盘半径判覆盖。 */
import { padDist, distSegSeg, segmentPadDistance } from './p2-pcbmaze.mjs';

export function tearPolygon(path) {
  if (!Array.isArray(path) || path[2] !== 'L' || path.slice(3).some(x => !Number.isFinite(x))) return null;
  const coordinates = [...path.slice(0, 2), ...path.slice(3)];
  if (coordinates.length % 2 || coordinates.some(x => !Number.isFinite(x))) return null;
  const ps = [];
  for (let i = 0; i < coordinates.length; i += 2) ps.push({ x: coordinates[i], y: coordinates[i + 1] });
  if (ps.length > 1 && Math.hypot(ps[0].x - ps.at(-1).x, ps[0].y - ps.at(-1).y) < .0001) ps.pop();
  if (ps.length < 3) return null;
  const area = Math.abs(ps.reduce((s, p, i) => { const q = ps[(i + 1) % ps.length]; return s + p.x * q.y - q.x * p.y; }, 0)) / 2;
  return area > .0001 ? ps : null;
}

export function polygonEdges(ps) {
  return ps.map((p, i) => { const q = ps[(i + 1) % ps.length]; return { x1: p.x, y1: p.y, x2: q.x, y2: q.y }; });
}

export function polygonContains(ps, p) {
  let inside = false;
  for (const e of polygonEdges(ps)) {
    if (distSegSeg(p.x, p.y, p.x, p.y, e.x1, e.y1, e.x2, e.y2) < .0001) return true;
    if ((e.y1 > p.y) !== (e.y2 > p.y)
      && p.x < (e.x2 - e.x1) * (p.y - e.y1) / (e.y2 - e.y1) + e.x1) inside = !inside;
  }
  return inside;
}

export function teardropGeometryProof(tear, joint, line, direction = 0) {
  const ps = tearPolygon(tear.path);
  if (!ps) return { verified: false, reason: '泪滴铜形缺失、退化或路径类型尚未验证' };
  const edges = polygonEdges(ps);
  for (let i = 0; i < edges.length; i++) for (let j = i + 1; j < edges.length; j++) {
    if (j === i + 1 || i === 0 && j === edges.length - 1) continue;
    const a = edges[i], b = edges[j];
    if (distSegSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) < .0001) return { verified: true, ok: false, reason: '泪滴多边形自交' };
  }
  const pad = joint.hw !== undefined;
  const jointDistance = p => pad ? padDist(p.x, p.y, joint) : Math.hypot(p.x - joint.x, p.y - joint.y) - joint.diameter / 2;
  const lineDistance = p => distSegSeg(p.x, p.y, p.x, p.y, line.x1, line.y1, line.x2, line.y2);
  const samples = [...ps, ...edges.map(e => ({ x: (e.x1 + e.x2) / 2, y: (e.y1 + e.y2) / 2 }))];
  const jointContact = polygonContains(ps, joint) || samples.some(p => jointDistance(p) <= 0)
    || edges.some(e => pad ? segmentPadDistance(e, joint) <= 0
      : distSegSeg(joint.x, joint.y, joint.x, joint.y, e.x1, e.y1, e.x2, e.y2) <= joint.diameter / 2);
  const dx = line.x2 - line.x1, dy = line.y2 - line.y1, size2 = dx * dx + dy * dy;
  const projected = samples.map(p => {
    const t = Math.max(0, Math.min(1, ((p.x - line.x1) * dx + (p.y - line.y1) * dy) / size2));
    return { x: line.x1 + t * dx, y: line.y1 + t * dy };
  });
  const onSide = p => !direction || direction * ((p.x - joint.x) * dx + (p.y - joint.y) * dy) > .0001;
  const exposedLineContact = [...samples, ...projected].some(p => onSide(p) && jointDistance(p) > .01
    && lineDistance(p) <= line.w / 2 + .0001 && polygonContains(ps, p));
  // 不能只抽边中点：短出口的新增铜可能只在靠近盘边的小片区域。
  // 按走线法向裁剪线宽带外多边形，再对凸盘取最外顶点，避免抽样漏判。
  const nx = -dy / Math.sqrt(size2), ny = dx / Math.sqrt(size2);
  const clip = sign => {
    const value = p => sign * ((p.x - line.x1) * nx + (p.y - line.y1) * ny) - line.w / 2 - .01;
    const out = [];
    for (let i = 0; i < ps.length; i++) {
      const a = ps[i], b = ps[(i + 1) % ps.length], va = value(a), vb = value(b);
      if (va >= 0) out.push(a);
      if ((va >= 0) !== (vb >= 0)) { const t = va / (va - vb); out.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }); }
    }
    return out;
  };
  const addsTaperCopper = [...clip(-1), ...clip(1)].some(p => onSide(p) && jointDistance(p) > .01);
  // A remote/large rectangular FILL is not a teardrop: the exposed tip must
  // contract into the actual line strip, while the root must be wider.
  const u={x:dx/Math.sqrt(size2),y:dy/Math.sqrt(size2)};
  const projectedPoly=ps.map(p=>({t:(p.x-joint.x)*u.x+(p.y-joint.y)*u.y,
    n:(p.x-line.x1)*nx+(p.y-line.y1)*ny}));
  const side=direction || Math.sign(projectedPoly.reduce((a,b)=>Math.abs(a.t)>Math.abs(b.t)?a:b).t);
  const local=projectedPoly.map(p=>({...p,t:p.t*side})),lo=Math.max(0,Math.min(...local.map(p=>p.t))),hi=Math.max(...local.map(p=>p.t));
  const section=t=>{const ns=[];for(let i=0;i<local.length;i++){const a=local[i],b=local[(i+1)%local.length];
    if(Math.abs(a.t-t)<1e-6)ns.push(a.n);
    if((a.t<t && b.t>t)||(b.t<t && a.t>t))ns.push(a.n+(b.n-a.n)*(t-a.t)/(b.t-a.t));
  }return ns.length?{min:Math.min(...ns),max:Math.max(...ns),width:Math.max(...ns)-Math.min(...ns)}:null;};
  const root=section(lo+(hi-lo)*.1),tip=section(hi);
  const contractsIntoLine=!!root && !!tip && hi>lo+.01 && root.width>line.w+.02
    && tip.width<=line.w+.02 && tip.min>=-line.w/2-.02 && tip.max<=line.w/2+.02;
  return { verified: true, ok: jointContact && exposedLineContact && addsTaperCopper && contractsIntoLine,
    jointContact, exposedLineContact, addsTaperCopper,contractsIntoLine };
}
export function junctionWidthProof(joint, line) {
  const dx = line.x2 - line.x1, dy = line.y2 - line.y1, length = Math.hypot(dx, dy);
  if (!Number.isFinite(length) || length <= .01 || !Number.isFinite(line.w)) return { verified: false, reason: '线尺寸不可测' };
  const nx = -dy / length, ny = dx / length;
  let width;
  if (joint.hw !== undefined) {
    if (![joint.hw, joint.hh, joint.ang].every(Number.isFinite) || joint.hw <= 0 || joint.hh <= 0) return { verified: false, reason: '盘尺寸/旋转不可测' };
    const th = joint.ang * Math.PI / 180;
    const a = Math.abs(nx * Math.cos(th) + ny * Math.sin(th));
    const b = Math.abs(-nx * Math.sin(th) + ny * Math.cos(th));
    if(joint.shape==='POLYGON'){
      if(!joint.polygonPoints?.length)return {verified:false,reason:'缺实际多边形铜形'};
      const projection=joint.polygonPoints.map(p=>p[0]*nx+p[1]*ny),center=line.x1*nx+line.y1*ny;
      width=Math.max(...projection)-Math.min(...projection);
      const requiredWidthMil=2*Math.max(...projection.map(v=>Math.abs(v-center)));
      return {verified:true,shape:'CONVEX_POLYGON',normal:[nx,ny],copperProjectionMil:width,requiredWidthMil,trackWidthMil:line.w,equalOrWider:line.w+1e-6>=requiredWidthMil};
    }
    else if (joint.shape === 'RECT' || joint.shape === 'ROUNDRECT') width = 2 * (joint.hw * a + joint.hh * b);
    else if (joint.shape === 'OVAL') width = 2 * Math.min(joint.hw, joint.hh)
      + 2 * Math.abs(joint.hw - joint.hh) * (joint.hw >= joint.hh ? a : b);
    else if (joint.shape === 'ELLIPSE' || joint.shape === 'CIRCLE') width = 2 * Math.hypot(joint.hw * a, joint.hh * b);
    else return { verified: false, reason: `尚未验证盘形：${joint.shape}` };
  } else {
    if (!Number.isFinite(joint.diameter) || joint.diameter <= 0) return { verified: false, reason: '实际孔铜外径不可测' };
    width = joint.diameter;
  }
  const offsetMil = Math.abs((joint.x - line.x1) * nx + (joint.y - line.y1) * ny);
  const requiredWidthMil = width + 2 * offsetMil;
  return { verified: true, shape: joint.shape ?? 'VIA_CIRCLE', angleDeg: joint.ang ?? null,
    normal: [nx, ny], copperProjectionMil: width, offsetMil, requiredWidthMil, trackWidthMil: line.w,
    equalOrWider: line.w + 1e-6 >= requiredWidthMil };
}
