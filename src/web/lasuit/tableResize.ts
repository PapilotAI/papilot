// Adapted from LaSuit 0.1.0, src/latex/tableResize.ts.
import { TextEdit } from './edits.ts';
import { fmtNumber } from './imageDrag.ts';
import {
  CommandArg,
  isEscaped,
  isInComment,
  matchBrace,
} from './texScanner.ts';

export interface ResizeboxCommand {
  start: number;
  end: number;
  star: boolean;
  width: CommandArg;
  height: CommandArg;
  content: CommandArg;
}

function parseResizeboxAt(text: string, index: number): ResizeboxCommand | null {
  if (text[index] !== '\\' || isEscaped(text, index)) {
    return null;
  }
  const name = 'resizebox';
  if (!text.startsWith(name, index + 1)) {
    return null;
  }
  let i = index + 1 + name.length;
  const after = text[i];
  if (after && /[A-Za-z@]/.test(after)) {
    return null;
  }
  let star = false;
  if (text[i] === '*') {
    star = true;
    i++;
  }
  const args: CommandArg[] = [];
  for (let k = 0; k < 3; k++) {
    while (i < text.length && /\s/.test(text[i])) {
      i++;
    }
    if (text[i] !== '{') {
      return null;
    }
    const close = matchBrace(text, i);
    if (close < 0) {
      return null;
    }
    args.push({
      start: i,
      end: close + 1,
      innerStart: i + 1,
      innerEnd: close,
      raw: text.slice(i + 1, close),
    });
    i = close + 1;
  }
  return { start: index, end: i, star, width: args[0], height: args[1], content: args[2] };
}

/** Find all `\resizebox*{w}{h}{content}` commands in a document. */
export function findResizeboxCommands(text: string): ResizeboxCommand[] {
  const out: ResizeboxCommand[] = [];
  const re = /\\resizebox(?![A-Za-z@])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (isInComment(text, m.index)) {
      continue;
    }
    const cmd = parseResizeboxAt(text, m.index);
    if (cmd) {
      out.push(cmd);
    }
  }
  return out;
}

function isBlankOrComments(slice: string): boolean {
  return slice.replace(/%[^\n]*/g, '').trim() === '';
}

/** Find the `\resizebox{...}{...}{...}` command whose content wraps [envStart, envEnd]. */
export function findResizeboxWrapper(
  text: string,
  envStart: number,
  envEnd: number,
): ResizeboxCommand | null {
  for (const cmd of findResizeboxCommands(text)) {
    if (cmd.content.innerStart <= envStart && cmd.content.innerEnd >= envEnd) {
      const before = text.slice(cmd.content.innerStart, envStart);
      const after = text.slice(envEnd, cmd.content.innerEnd);
      if (isBlankOrComments(before) && isBlankOrComments(after)) {
        return cmd;
      }
    }
  }
  return null;
}

const DEFAULT_TABCOLSEP_PT = 6;
/** PDF points (bp) -> TeX points (pt, used by \tabcolsep). */
const BP_TO_TEX_PT = 72.27 / 72;
const MIN_ARRAYSTRETCH = 0.5;

function layoutPrefix(tabcolsepPt: number, arraystretch: number): string {
  return `{\\setlength{\\tabcolsep}{${fmtNumber(tabcolsepPt, 2)}pt}\\renewcommand{\\arraystretch}{${fmtNumber(arraystretch, 3)}}`;
}

const LAYOUT_PREFIX_RE =
  /(\{\\setlength\{\\tabcolsep\}\{([0-9]*\.?[0-9]+)pt\}\\renewcommand\{\\arraystretch\}\{([0-9]*\.?[0-9]+)\})((?:\s|%[^\n]*(?:\r?\n|$))*)$/;

interface LayoutWrapper {
  /** Start offset of the opening `{` of our layout group. */
  prefixStart: number;
  /** End offset just after the `\renewcommand{...}` arguments. */
  prefixEnd: number;
  raw: string;
  tabcolsepPt: number;
  arraystretch: number;
}

/**
 * Detect the layout group this extension inserts around a tabular:
 *   {\setlength{\tabcolsep}{..pt}\renewcommand{\arraystretch}{..}<tabular>}
 * The closing `}` must still directly follow the tabular (allowing whitespace
 * or comments), otherwise we treat the group as user-modified and re-wrap.
 */
export function findLayoutWrapper(text: string, envStart: number, envEnd: number): LayoutWrapper | null {
  const before = text.slice(0, envStart);
  const m = LAYOUT_PREFIX_RE.exec(before);
  if (!m) {
    return null;
  }
  const after = text.slice(envEnd);
  if (!/^\s*(?:%[^\n]*(?:\r?\n|$)\s*)*\}/.test(after)) {
    return null;
  }
  const prefixEnd = m.index + m[1].length;
  return {
    prefixStart: m.index,
    prefixEnd,
    raw: m[1],
    tabcolsepPt: Number(m[2]),
    arraystretch: Number(m[3]),
  };
}

export interface TableResizeInput {
  text: string;
  envStart: number;
  envEnd: number;
  /** Current rendered size of the table on the PDF page, in PDF points. */
  boxWidthPt: number;
  boxHeightPt: number;
  /** New size from the drag gesture, in PDF points. */
  newWidthPt: number;
  newHeightPt: number;
  /** Number of columns in the tabular (used to distribute width via \tabcolsep). */
  columnCount?: number;
  /**
   * Unscaled inner tabular size when the table is currently wrapped in
   * `\resizebox` (from SyncTeX). Ignored when no resizebox wrapper is present.
   */
  baseWidthPt?: number;
  baseHeightPt?: number;
  /** Smallest requested outer column when also writing fixed widths (bp). */
  narrowestColumnBp?: number;
}

export interface TableResizeOutcome {
  edits: TextEdit[];
  warnings: string[];
  tabcolsepPt?: number;
  arraystretch?: number;
  /** True when the edit removes an old \resizebox wrapper (text had been scaled). */
  removedResizebox?: boolean;
  error?: string;
}

/**
 * Turn a width/height drag gesture on a tabular into minimal source edits
 * WITHOUT scaling the text:
 *
 * - Width is controlled by column padding `\tabcolsep` (adjusted via
 *   `\setlength{\tabcolsep}{..pt}`); growing widens the inter-column gaps,
 *   shrinking tightens them down to 0pt and then reports a warning instead of
 *   scaling glyphs.
 * - Height is controlled by row spacing `\renewcommand{\arraystretch}{..}`.
 * - Both settings are scoped inside a brace group around the tabular, so the
 *   rest of the document is unaffected.
 * - If the table is currently wrapped in a legacy `\resizebox{...}{...}{...}`
 *   (from the earlier font-scaling implementation), the wrapper is removed and
 *   replaced by the layout group, using the inner unscaled SyncTeX box when
 *   provided to keep the requested rendered width/height.
 * - Dragging one edge passes the original size for the other dimension, so
 *   width-only and height-only adjustments are exact and independent.
 */
export function computeTableResizeEdits(input: TableResizeInput): TableResizeOutcome {
  const { text, envStart, envEnd } = input;
  if (envStart < 0 || envEnd <= envStart || envEnd > text.length) {
    return { edits: [], warnings: [], error: '表格源码范围无效' };
  }
  const columnCount = input.columnCount ?? 0;
  if (!Number.isFinite(columnCount) || columnCount < 1) {
    return { edits: [], warnings: [], error: '无法确定表格列数' };
  }
  const boxW = Math.max(0.01, input.boxWidthPt);
  const boxH = Math.max(0.01, input.boxHeightPt);
  const newW = Math.max(2, input.newWidthPt);
  const newH = Math.max(2, input.newHeightPt);
  const warnings: string[] = [];

  const layout = findLayoutWrapper(text, envStart, envEnd);
  const resizebox = layout ? null : findResizeboxWrapper(text, envStart, envEnd);

  let oldColsep: number;
  let oldStretch: number;
  let baseW: number;
  let baseH: number;
  if (layout) {
    oldColsep = layout.tabcolsepPt;
    oldStretch = layout.arraystretch;
    baseW = boxW;
    baseH = boxH;
  } else if (resizebox) {
    // Removing \resizebox reveals the natural (unscaled) table; start from
    // default spacing/stretch and the inner unscaled box.
    oldColsep = DEFAULT_TABCOLSEP_PT;
    oldStretch = 1;
    baseW = input.baseWidthPt && input.baseWidthPt > 0 ? input.baseWidthPt : boxW;
    baseH = input.baseHeightPt && input.baseHeightPt > 0 ? input.baseHeightPt : boxH;
  } else {
    oldColsep = DEFAULT_TABCOLSEP_PT;
    oldStretch = 1;
    baseW = boxW;
    baseH = boxH;
  }

  if (!layout && !resizebox) {
    if (Math.abs(newW - baseW) < 0.05 && Math.abs(newH - baseH) < 0.05) {
      return { edits: [], warnings: [] };
    }
  }

  let colsep = oldColsep + ((newW - baseW) * BP_TO_TEX_PT) / (2 * columnCount);
  if (colsep < 0) {
    colsep = 0;
    warnings.push(
      '列间距已压缩到 0pt，无法继续缩小表格宽度（不会缩放文字）；如需更窄请调整列内容或换行方式。',
    );
  }
  let stretch = oldStretch * (newH / baseH);
  if (stretch < MIN_ARRAYSTRETCH) {
    stretch = MIN_ARRAYSTRETCH;
    warnings.push('行高已压缩到下限（arraystretch=0.5），无法继续降低表格高度。');
  }
  colsep = Math.round(colsep * 100) / 100;
  // TeX cannot shrink an empty paragraph below zero. Round down so both
  // sides of the padding still fit inside the narrowest fixed column.
  if (input.narrowestColumnBp && input.narrowestColumnBp > 0) {
    colsep = Math.min(colsep, Math.floor(input.narrowestColumnBp * BP_TO_TEX_PT * 50) / 100);
  }
  stretch = Math.round(stretch * 1000) / 1000;
  const prefix = layoutPrefix(colsep, stretch);

  let edits: TextEdit[];
  let removedResizebox = false;
  if (layout) {
    if (prefix === layout.raw) {
      return { edits: [], warnings, tabcolsepPt: colsep, arraystretch: stretch };
    }
    edits = [{ start: layout.prefixStart, end: layout.prefixEnd, newText: prefix }];
  } else if (resizebox) {
    // Replace `\resizebox{w}{h}{` (including its opening brace) with the
    // layout group prefix; the wrapper's closing `}` becomes the group's `}`.
    edits = [{ start: resizebox.start, end: resizebox.content.innerStart, newText: prefix }];
    removedResizebox = true;
  } else {
    edits = [
      { start: envStart, end: envStart, newText: prefix },
      { start: envEnd, end: envEnd, newText: '}' },
    ];
  }
  return { edits, warnings, tabcolsepPt: colsep, arraystretch: stretch, removedResizebox };
}
