// Adapted from LaSuit 0.1.0, src/latex/position.ts.
export interface LineColumn {
  /** 0-based line number */
  line: number;
  /** 0-based column (UTF-16 code unit offset within the line) */
  column: number;
}

/** Maps between absolute string offsets and 0-based line/column positions. */
export class LineIndex {
  private readonly starts: number[] = [0];
  private readonly length: number;

  constructor(private readonly text: string) {
    this.length = text.length;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        this.starts.push(i + 1);
      }
    }
  }

  get lineCount(): number {
    return this.starts.length;
  }

  positionAt(offset: number): LineColumn {
    const off = Math.max(0, Math.min(offset, this.length));
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= off) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return { line: lo, column: off - this.starts[lo] };
  }

  offsetAt(pos: LineColumn): number {
    const line = Math.max(0, Math.min(pos.line, this.starts.length - 1));
    const off = this.starts[line] + Math.max(0, pos.column);
    return Math.min(off, this.length);
  }

  lineStart(line: number): number {
    const l = Math.max(0, Math.min(line, this.starts.length - 1));
    return this.starts[l];
  }

  /** End offset of the line, excluding its line break characters. */
  lineEnd(line: number): number {
    const l = Math.max(0, Math.min(line, this.starts.length - 1));
    if (l + 1 < this.starts.length) {
      let e = this.starts[l + 1] - 1;
      if (e > this.starts[l] && this.text.charCodeAt(e - 1) === 13) {
        e--;
      }
      return e;
    }
    return this.length;
  }

  /** Offset just after the line's line break (start of next line), or text length for the last line. */
  nextLineStart(line: number): number {
    const l = Math.max(0, Math.min(line, this.starts.length - 1));
    return l + 1 < this.starts.length ? this.starts[l + 1] : this.length;
  }

  eolAt(line: number): string {
    const l = Math.max(0, Math.min(line, this.starts.length - 1));
    const slice = this.text.slice(this.lineEnd(l), this.nextLineStart(l));
    return slice.length > 0 ? slice : detectEol(this.text);
  }
}

export function detectEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}
