// Adapted from LaSuit 0.1.0, src/latex/edits.ts.
/** A minimal text replacement, using absolute offsets into a document string. */
export interface TextEdit {
  start: number;
  end: number;
  newText: string;
}

/**
 * Apply non-overlapping edits to `text`. Edits are applied from the end towards
 * the start so offsets stay valid. Used by unit tests and for verification; in
 * the extension the same ranges are converted to `vscode.TextEdit`s.
 */
export function applyTextEdits(text: string, edits: readonly TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  let prevStart = Number.POSITIVE_INFINITY;
  for (const e of sorted) {
    if (e.end > prevStart) {
      throw new Error(`Overlapping text edits: [${e.start}, ${e.end}) overlaps [?, ${prevStart})`);
    }
    out = out.slice(0, e.start) + e.newText + out.slice(e.end);
    prevStart = e.start;
  }
  return out;
}
