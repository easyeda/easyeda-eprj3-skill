/** Native footprint coordinates and CANVAS origins are mil, regardless of the display unit. */
export function nativeFootprintOrigin(footprint) {
  if (!Array.isArray(footprint?.recs)) throw Error('Native footprint records are unavailable');
  const canvases = footprint.recs.filter(record => record.type === 'CANVAS');
  if (!canvases.length) return [0, 0];
  if (canvases.length !== 1) throw Error('Native footprint CANVAS is ambiguous');
  const {originX, originY} = canvases[0].body ?? {};
  if (![originX, originY].every(Number.isFinite)) throw Error('Native footprint CANVAS origin is invalid');
  return [originX, originY];
}

/** Subtract the footprint origin before component mirroring, rotation and translation. */
export function footprintLocalPoint(point, origin = [0, 0]) {
  if (!Array.isArray(point) || point.length !== 2 || !Array.isArray(origin) || origin.length !== 2
    || ![...point, ...origin].every(Number.isFinite)) throw Error('Invalid native footprint point or origin');
  return [point[0] - origin[0], point[1] - origin[1]];
}
