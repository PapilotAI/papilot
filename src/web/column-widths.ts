// Logical columns may occur in several selected rows or in one spanning cell.
export function selectedColumns(entries: { col: number; colSpan: number }[], count: number) {
  const selected = new Set<number>();
  for (const { col, colSpan } of entries) {
    for (let i = col; i < Math.min(col + colSpan, count); i++) selected.add(i);
  }
  return [...selected].sort((a, b) => a - b);
}

// Freeze the initial geometry for the entire gesture. Only the outside
// divider of a selection moves the group. Inside it, move the usual pair.
// Every selected column changes by the same absolute amount and the single
// neighbouring column absorbs the whole change, so the total stays fixed.
export function columnDrag(widths: number[], index: number, minimum: number[], selected: number[] = []) {
  const leftEdge = selected.length > 1 && index === selected[0] - 1;
  const rightEdge = selected.length > 1 && index === selected.at(-1);
  const group = leftEdge || rightEdge ? selected : [index];
  const neighbour = leftEdge ? index : index + 1;
  const floor = (i: number) => minimum[i] ?? 0;
  // Stop at the first minimum so the selected columns keep equal shares.
  const room = Math.min(...group.map(i => Math.max(0, widths[i] - floor(i))));
  const lower = -room * group.length;
  const upper = Math.max(0, widths[neighbour] - floor(neighbour));
  return {
    affected: [...group, neighbour],
    move(delta: number) {
      const shift = Math.max(lower, Math.min(upper, leftEdge ? -delta : delta));
      if (Math.abs(shift) < 1e-12) return widths;
      const per = shift / group.length;
      const next = widths.slice();
      for (const i of group) next[i] = widths[i] + per;
      next[neighbour] = widths[neighbour] - shift;
      return next;
    },
  };
}

// Change the chosen columns by the same absolute amount, clamping the change
// so every column keeps at least its minimum width.
export function shiftColumnWidths(widths: number[], columns: number[], minimum: number[], delta: number) {
  if (!columns.length) return { widths, delta: 0 };
  const floor = (i: number) => minimum[i] ?? 0;
  const room = Math.min(...columns.map(i => Math.max(0, widths[i] - floor(i))));
  const per = delta >= 0 ? delta / columns.length : Math.max(delta / columns.length, -room);
  if (Math.abs(per) < 1e-12) return { widths, delta: 0 };
  const next = widths.slice();
  for (const i of columns) next[i] = Math.max(floor(i), widths[i] + per);
  return { widths: next, delta: per * columns.length };
}

export function averageColumnWidths(widths: number[], minimum: number[], selected: number[]) {
  const columns = selected.length > 1 ? selected : widths.map((_, i) => i);
  const mean = columns.reduce((sum, i) => sum + widths[i], 0) / columns.length;
  if (columns.some(i => mean < minimum[i] && mean < widths[i])) return null;
  const next = widths.slice();
  for (const i of columns) next[i] = mean;
  return next;
}
