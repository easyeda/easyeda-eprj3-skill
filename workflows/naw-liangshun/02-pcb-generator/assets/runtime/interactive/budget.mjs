/** Task-local dispatch cap; saves and read-only recovery remain available after expiry. */
import fs from 'node:fs';
import { ProtocolError } from './protocol.mjs';
import { taskDirs, readOperations } from './task.mjs';
export function budgetStatus(approval,operations,now=Date.now()) {
  const b=approval?.budget;
  if(b==null)return {enforced:false};
  const start=Date.parse(approval.approvedAt),end=Date.parse(b.deadline);
  if(approval.approved!==true||!Number.isInteger(b.maxGeometryActions)||b.maxGeometryActions<1||!Number.isFinite(start)||!Number.isFinite(end)||end<=start
    ||b.maxDurationMs!==undefined&&(!Number.isFinite(b.maxDurationMs)||b.maxDurationMs<=0))
    throw new ProtocolError('PROTOCOL_INVALID','几何动作预算或批准记录无效');
  const deadline=Math.min(end,b.maxDurationMs===undefined?Infinity:start+b.maxDurationMs);
  const used=operations.filter(r=>r.kind==='geometry-dispatch'&&Date.parse(r.at)>=start).length;
  return {enforced:true,used,maxGeometryActions:b.maxGeometryActions,remaining:Math.max(0,b.maxGeometryActions-used),
    deadline:new Date(deadline).toISOString(),expired:now>=deadline,notStarted:now<start,canDispatch:used<b.maxGeometryActions&&now>=start&&now<deadline};
}
export function taskBudgetStatus(taskId) {
  const file=taskDirs(taskId).approvalFile;
  return budgetStatus(fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null,readOperations(taskId));
}
export function assertGeometryBudget(taskId) {
  const s=taskBudgetStatus(taskId);
  if(s.enforced&&!s.canDispatch)throw new ProtocolError('BUDGET_EXHAUSTED','几何修改预算已用完或到期；可保存、观察和对账，不再发新写操作',s);
  return s;
}
