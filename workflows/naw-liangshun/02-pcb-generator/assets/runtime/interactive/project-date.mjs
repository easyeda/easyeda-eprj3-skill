/** Visible project dates follow the host local day; task identities remain stable. */
export function localProjectDate(now=new Date()){
  if(!(now instanceof Date)||!Number.isFinite(now.getTime()))throw Error('Invalid project naming date');
  return String(now.getFullYear()).padStart(4,'0')+String(now.getMonth()+1).padStart(2,'0')+String(now.getDate()).padStart(2,'0');
}

const validDate=token=>{
  const digits=token.replaceAll('-',''),year=Number(digits.slice(0,4)),month=Number(digits.slice(4,6)),day=Number(digits.slice(6,8));
  const date=new Date(Date.UTC(year,month-1,day));
  return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day;
};

/** Replace the last recognized run-date token, preserving its variant suffix. */
export function datedProjectName(name,now=new Date()){
  if(typeof name!=='string'||!name||/[\\/:*?"<>|\x00-\x1f]/.test(name)||name==='.'||name==='..')throw Error('Invalid project name');
  const today=localProjectDate(now);
  const dates=[...name.matchAll(/(^|[-_])((?:19|20)\d{2}(?:\d{4}|-\d{2}-\d{2}))([a-z]{0,3})(?=$|[-_])/g)].filter(match=>validDate(match[2]));
  const last=dates.at(-1);
  if(!last)return name+'-'+today;
  const start=last.index+last[1].length;
  return name.slice(0,start)+today+name.slice(start+last[2].length);
}
