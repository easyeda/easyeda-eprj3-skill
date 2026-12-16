/** Repair limits are task input; optional via budgets must be declared as a pair. */
export function validLocalRepairLimits(limits) {
  if(!limits||typeof limits!=='object'||Array.isArray(limits))return false;
  const names=Object.keys(limits),base=['maxRemovedLines','maxAddedLines','maxAreaMil2'],via=['maxRemovedVias','maxAddedVias'];
  return names.every(key=>[...base,...via].includes(key))&&base.every(key=>Object.hasOwn(limits,key))
    &&Number.isInteger(limits.maxRemovedLines)&&limits.maxRemovedLines>0&&limits.maxRemovedLines<=128
    &&Number.isInteger(limits.maxAddedLines)&&limits.maxAddedLines>0&&limits.maxAddedLines<=256
    &&Number.isFinite(limits.maxAreaMil2)&&limits.maxAreaMil2>0
    &&(!via.some(key=>Object.hasOwn(limits,key))||via.every(key=>Number.isInteger(limits[key])&&limits[key]>=0&&limits[key]<=128));
}
