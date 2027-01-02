// Adapted from LaSuit 0.1.0, src/latex/tableModelOps.ts.
export type TableAlign = 'l' | 'c' | 'r';
export type TableWidthType = 'none' | 'p' | 'm' | 'b';

export interface TableOpColumn {
  align: TableAlign;
  widthType: TableWidthType;
  width: string;
}

export interface TableOpRow {
  cells: string[];
  leadingComments: string[];
  ruleAfter: boolean;
  trailingComment?: string;
  spacing?: string;
  /** Number of cells present in the original source (used to keep sparse rows sparse). */
  origLen?: number;
}

export interface TableOpModel {
  columns: TableOpColumn[];
  vlines: boolean[];
  rows: TableOpRow[];
}

/**
 * Insert an empty row at `index` (clamped to [0, rows.length]).
 * Returns the actual insertion index.
 */
export function insertTableRow(model: TableOpModel, index: number): number {
  const at = Math.max(0, Math.min(Math.trunc(index), model.rows.length));
  model.rows.splice(at, 0, {
    cells: Array(model.columns.length).fill(''),
    leadingComments: [],
    ruleAfter: false,
    origLen: model.columns.length,
  });
  return at;
}

/**
 * Insert an empty, center-aligned column at `index` (clamped to [0, columns.length]).
 * Updates vertical-line metadata and every row's cells while preserving sparse rows
 * (rows that end before the insertion point are not padded with trailing `&`).
 * Returns the actual insertion index.
 */
export function insertTableColumn(model: TableOpModel, index: number): number {
  const oldCount = model.columns.length;
  const at = Math.max(0, Math.min(Math.trunc(index), oldCount));
  model.columns.splice(at, 0, { align: 'c', widthType: 'none', width: '' });

  // vlines[i] is the line before column i; vlines[n] is the right border.
  const vIndex = at < oldCount ? at + 1 : at;
  model.vlines.splice(vIndex, 0, false);
  const expected = oldCount + 2; // new column count + 1
  while (model.vlines.length < expected) {
    model.vlines.push(false);
  }
  if (model.vlines.length > expected) {
    model.vlines.length = expected;
  }

  const newCount = oldCount + 1;
  for (const row of model.rows) {
    const oldOrig = row.origLen ?? row.cells.length;
    if (at < row.cells.length) {
      row.cells.splice(at, 0, '');
      if (at < oldOrig) {
        row.origLen = oldOrig + 1;
      }
    } else if (row.cells.length >= oldCount) {
      // Full row: append the new trailing cell.
      row.cells.push('');
      row.origLen = newCount;
    }
  }
  return at;
}

/**
 * Set the LaTeX content of one cell. Extends the row's cells array when a
 * sparse row does not yet reach `col`. Returns false for out-of-range indices.
 */
export function setTableCellText(
  model: TableOpModel,
  row: number,
  col: number,
  text: string,
): boolean {
  if (row < 0 || row >= model.rows.length || col < 0 || col >= model.columns.length) {
    return false;
  }
  const target = model.rows[row];
  while (target.cells.length <= col) {
    target.cells.push('');
  }
  target.cells[col] = text;
  if (target.origLen !== undefined && target.origLen <= col) {
    target.origLen = col + 1;
  }
  return true;
}

/** Delete a row; returns false when the index is out of range. */
export function deleteTableRow(model: TableOpModel, index: number): boolean {
  if (index < 0 || index >= model.rows.length) {
    return false;
  }
  model.rows.splice(index, 1);
  return true;
}

/**
 * Delete a column; keeps at least one column and keeps vlines/rows consistent.
 * Returns false when the index is out of range or it is the last column.
 */
export function deleteTableColumn(model: TableOpModel, index: number): boolean {
  if (index < 0 || index >= model.columns.length || model.columns.length <= 1) {
    return false;
  }
  model.columns.splice(index, 1);
  if (index < model.vlines.length) {
    model.vlines.splice(index, 1);
  }
  const newCount = model.columns.length;
  const expected = newCount + 1;
  while (model.vlines.length < expected) {
    model.vlines.push(false);
  }
  if (model.vlines.length > expected) {
    model.vlines.length = expected;
  }
  for (const row of model.rows) {
    if (index < row.cells.length) {
      row.cells.splice(index, 1);
    }
    if (row.origLen !== undefined) {
      if (index < row.origLen) {
        row.origLen -= 1;
      }
      row.origLen = Math.min(row.origLen, newCount);
    }
  }
  return true;
}
