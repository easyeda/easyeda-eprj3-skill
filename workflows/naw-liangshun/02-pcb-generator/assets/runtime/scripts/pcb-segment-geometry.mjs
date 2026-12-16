/** Exact orientation fallback for nearly collinear IEEE-754 coordinates. */
const buffer=new ArrayBuffer(8),view=new DataView(buffer);
function dyadic(value){
  view.setFloat64(0,value,false);const bits=view.getBigUint64(0,false),sign=bits>>63n?-1n:1n,exponent=Number(bits>>52n&2047n),fraction=bits&((1n<<52n)-1n);
  return {n:sign*(exponent?(1n<<52n)|fraction:fraction),e:exponent?exponent-1075:-1074};
}
export function orientationSign(ax,ay,bx,by,cx,cy){
  if(ax===bx&&ax===cx||ay===by&&ay===cy)return 0;
  const left=(bx-ax)*(cy-ay),right=(by-ay)*(cx-ax),det=left-right;
  if(Math.abs(det)>16*Number.EPSILON*(Math.abs(left)+Math.abs(right)))return Math.sign(det);
  const values=[ax,ay,bx,by,cx,cy].map(dyadic),exponent=Math.min(...values.filter(v=>v.n!==0n).map(v=>v.e));
  if(!Number.isFinite(exponent))return 0;
  const [a,b,c,d,e,f]=values.map(v=>v.n===0n?0n:v.n<<BigInt(v.e-exponent));
  const exact=(c-a)*(f-b)-(d-b)*(e-a);return exact>0n?1:exact<0n?-1:0;
}
export function segmentsIntersect2d(ax,ay,bx,by,cx,cy,dx,dy){
  if(Math.max(ax,bx)<Math.min(cx,dx)||Math.max(cx,dx)<Math.min(ax,bx)
    ||Math.max(ay,by)<Math.min(cy,dy)||Math.max(cy,dy)<Math.min(ay,by))return false;
  const a=orientationSign(ax,ay,bx,by,cx,cy),b=orientationSign(ax,ay,bx,by,dx,dy);
  if(a!==0&&a===b)return false;
  const c=orientationSign(cx,cy,dx,dy,ax,ay),d=orientationSign(cx,cy,dx,dy,bx,by);
  return c===0||c!==d;
}
