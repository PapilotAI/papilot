// Row heights are kept within their content minimum while distributing a
// drag or equalizing selected rows. The solvers work in points.

/** Add the same absolute height delta to every selected row. A row that
 *  reaches its content minimum stays there while the others keep moving. */
export function additiveRowHeights(start: number[], minimum: number[], delta: number): number[] {
  const count = start.length;
  if (!count) return [];
  const mins = start.map((_, index) => Math.max(0, minimum[index] ?? 0));
  const result = start.slice();
  let active = start.map((_, index) => index);
  let remaining = delta;
  while (active.length) {
    const share = remaining / active.length;
    const fixed = active.filter(index => result[index] + share < mins[index]);
    if (!fixed.length) {
      for (const index of active) result[index] += share;
      break;
    }
    for (const index of fixed) {
      remaining -= mins[index] - result[index];
      result[index] = mins[index];
    }
    active = active.filter(index => !fixed.includes(index));
  }
  return result;
}

// A TeX strut sets the height above the baseline. The printed row also
// includes depth, and a wrapped cell may extend several lines below it.
// Distribute the visible space, then subtract each row's own depth once.
export function averageRowStruts(measured: number[], declared: (number | null)[], minimum: number[]) {
  const depths = declared.map((height, k) => height ? Math.max(0, measured[k] - height) : null);
  const known = depths.filter(depth => depth !== null);
  const base = known.length ? Math.min(...known) : 0;
  // SyncTeX assigns half of a shared rule to each row. Ignore sub-point
  // differences so identical settings stay identical at the outer rules.
  const extra = depths.map(depth => depth !== null && depth - base > 1 ? depth - base : 0);
  const current = declared.map((height, k) => height === null ? Math.max(4, measured[k] - base) : height + extra[k]);
  const floors = current.map((height, k) => Math.min(height, Math.max(minimum[k] - base, extra[k] + 4)));
  const next = equalRowHeights(current, floors);
  return next.map((height, k) => {
    // Existing settings are serialized in thousandths of a centimetre.
    if (Math.abs(height - current[k]) < 0.0005 * 72 / 2.54) return undefined;
    return height <= floors[k] + 0.01 ? null : height - extra[k];
  });
}

/** Give selected rows the same height, preserving their combined height;
 *  a row whose content minimum is taller keeps that minimum and the other
 *  rows share what remains. */
export function equalRowHeights(current: number[], minimum: number[]): number[] {
  const count = current.length;
  if (!count) return [];
  const mins = current.map((_, index) => Math.max(0, minimum[index] ?? 0));
  const total = Math.max(current.reduce((sum, value) => sum + Math.max(0, value), 0), mins.reduce((sum, value) => sum + value, 0));
  const result = mins.slice();
  const fixed = new Set<number>();
  let remaining = total;
  for (let pass = 0; pass < count; pass++) {
    const active = current.map((_, index) => index).filter(index => !fixed.has(index));
    if (!active.length) break;
    const share = remaining / active.length;
    const below = active.filter(index => share < mins[index] - 1e-9);
    if (!below.length) {
      for (const index of active) result[index] = share;
      break;
    }
    for (const index of below) {
      fixed.add(index);
      result[index] = mins[index];
      remaining -= mins[index];
    }
  }
  return result;
}
