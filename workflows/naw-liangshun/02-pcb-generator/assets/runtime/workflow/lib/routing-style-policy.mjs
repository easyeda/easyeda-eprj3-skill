/** Only exposed two-ray elbows are restricted; pad/via/branch junctions retain their meaning. */
export function routingStylePolicy(pcb = {}) {
  const value = pcb.routingStyle;
  if (value === undefined) return {forbidExposedRightAngles:false};
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(k => k !== 'forbidExposedRightAngles')
    || typeof value.forbidExposedRightAngles !== 'boolean')
    throw new Error('routingStyle requires only forbidExposedRightAngles:boolean');
  return {forbidExposedRightAngles:value.forbidExposedRightAngles};
}
