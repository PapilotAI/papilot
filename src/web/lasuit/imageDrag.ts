// Adapted from LaSuit 0.1.0, src/latex/imageDrag.ts.
import { TextEdit } from './edits.ts';
import { GraphicsOptionsState } from './figureEditor.ts';
import { findIncludegraphicsAt } from './includegraphics.ts';
import { LineIndex, detectEol } from './position.ts';
import { isEscaped, isInComment, matchBrace, parseCommandAt } from './texScanner.ts';

export function ptToCm(pt: number): number {
  return (pt * 2.54) / 72;
}

export function cmToPt(cm: number): number {
  return (cm * 72) / 2.54;
}

/** Parse a TeX length in a unit we can convert exactly; returns centimetres or null. */
export function parseTexLengthCm(raw: string): number | null {
  const s = raw.trim();
  const m = /^(-?(?:\d+\.?\d*|\.\d+))\s*(cm|mm|pt|bp|in)$/.exec(s);
  if (!m) {
    return null;
  }
  const n = Number(m[1]);
  if (!Number.isFinite(n)) {
    return null;
  }
  switch (m[2]) {
    case 'cm':
      return n;
    case 'mm':
      return n / 10;
    case 'pt':
      return (n * 2.54) / 72.27;
    case 'bp':
      return (n * 2.54) / 72;
    case 'in':
      return n * 2.54;
    default:
      return null;
  }
}

export function fmtNumber(n: number, digits: number): string {
  const f = 10 ** digits;
  const r = Math.round(n * f) / f;
  if (Object.is(r, -0) || Math.abs(r) < 1e-9) {
    return '0';
  }
  let s = r.toFixed(digits);
  if (s.includes('.')) {
    s = s.replace(/\.?0+$/, '');
  }
  return s;
}

export function fmtCm(cm: number): string {
  return fmtNumber(cm, 2);
}

export interface OffsetHspace {
  value: string;
  innerStart: number;
  innerEnd: number;
  start: number;
  end: number;
}

export interface OffsetRaisebox {
  value: string;
  distanceInnerStart: number;
  distanceInnerEnd: number;
  start: number;
  /** Offset of the `{` that opens the content argument. */
  contentStart: number;
  contentInnerStart: number;
  contentInnerEnd: number;
  /** Offset just after the `}` that closes the content argument. */
  contentEnd: number;
}

export interface OffsetWrapper {
  hspace?: OffsetHspace;
  raisebox?: OffsetRaisebox;
}

/**
 * Detect the offset wrapper this extension writes around `\includegraphics` when
 * the user drags an image:
 *   \hspace*{Xcm}\raisebox{Ycm}{\includegraphics[...]{...}}
 * Either part may be absent.
 */
export function findOffsetWrapper(text: string, start: number, end: number): OffsetWrapper {
  const wrapper: OffsetWrapper = {};

  const re = /\\raisebox(?![A-Za-z@])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (isEscaped(text, m.index) || isInComment(text, m.index)) {
      continue;
    }
    const cmd = parseCommandAt(text, m.index);
    if (!cmd || !cmd.arg) {
      continue;
    }
    let j = cmd.arg.end;
    while (j < text.length && /\s/.test(text[j])) {
      j++;
    }
    if (text[j] !== '{') {
      continue;
    }
    const close = matchBrace(text, j);
    if (close < 0) {
      continue;
    }
    const innerStart = j + 1;
    const innerEnd = close;
    if (
      innerStart <= start &&
      innerEnd >= end &&
      text.slice(innerStart, start).trim() === '' &&
      text.slice(end, innerEnd).trim() === ''
    ) {
      wrapper.raisebox = {
        value: cmd.arg.raw.trim(),
        distanceInnerStart: cmd.arg.innerStart,
        distanceInnerEnd: cmd.arg.innerEnd,
        start: m.index,
        contentStart: j,
        contentInnerStart: innerStart,
        contentInnerEnd: innerEnd,
        contentEnd: close + 1,
      };
      break;
    }
  }

  // \hspace*{...} immediately before the raisebox (or the includegraphics)
  const outerStart = wrapper.raisebox ? wrapper.raisebox.start : start;
  let j = outerStart - 1;
  while (j >= 0 && /\s/.test(text[j])) {
    j--;
  }
  if (j >= 0 && text[j] === '}') {
    let depth = 0;
    let k = j;
    for (; k >= 0; k--) {
      const ch = text[k];
      if (ch === '}' && !isEscaped(text, k)) {
        depth++;
      } else if (ch === '{' && !isEscaped(text, k)) {
        depth--;
        if (depth === 0) {
          break;
        }
      }
    }
    if (k >= 0) {
      const before = text.slice(0, k);
      const hm = /\\hspace\*?\s*$/.exec(before);
      if (hm && !isEscaped(text, hm.index) && !isInComment(text, hm.index)) {
        wrapper.hspace = {
          value: text.slice(k + 1, j).trim(),
          innerStart: k + 1,
          innerEnd: j,
          start: hm.index,
          end: j + 1,
        };
      }
    }
  }
  return wrapper;
}

export interface ImageMoveOutcome {
  edits: TextEdit[];
  /** The effective offsets (cm) after applying the drag, for diagnostics/tests. */
  hspaceCm?: number;
  raiseboxCm?: number;
  /** Signed `\vspace*` offset (cm, positive = down) used for captioned figures. */
  vspaceCm?: number;
  error?: string;
}

/**
 * Clamp an upward image drag so the image/caption block does not move into
 * content above it. `obstacleBottomPt` is the bottom edge (PDF points) of the
 * nearest content above the image on the same page; null means no obstacle.
 * Downward moves (dyPt >= 0) are returned unchanged because LaTeX reflows the
 * following content instead of overlapping it.
 */
export function clampImageUpwardMove(
  dyPt: number,
  imageTopPt: number,
  obstacleBottomPt: number | null,
  marginPt = 1,
): number {
  if (dyPt >= 0 || obstacleBottomPt === null) {
    return dyPt;
  }
  const gap = imageTopPt - obstacleBottomPt;
  if (gap <= marginPt) {
    return 0;
  }
  const maxUp = gap - marginPt;
  return -dyPt > maxUp ? -maxUp : dyPt;
}

interface VspaceLine {
  value: string;
  innerStart: number;
  innerEnd: number;
  start: number;
  end: number;
}

/** Find a standalone `\vspace*{...}` line directly above `line`. */
function findVspaceLineAbove(
  text: string,
  lineIdx: LineIndex,
  line: number,
): VspaceLine | null {
  if (line <= 0) {
    return null;
  }
  const prev = line - 1;
  const ls = lineIdx.lineStart(prev);
  const le = lineIdx.lineEnd(prev);
  const ns = lineIdx.nextLineStart(prev);
  const raw = text.slice(ls, le);
  const m = /^([ \t]*)\\vspace\*?\s*\{([^}]*)\}[ \t]*$/.exec(raw);
  if (!m) {
    return null;
  }
  const innerStart = ls + m[0].indexOf('{') + 1;
  return {
    value: m[2],
    innerStart,
    innerEnd: innerStart + m[2].length,
    start: ls,
    end: Math.min(ns, text.length),
  };
}

/**
 * Turn a drag gesture (dx to the right, dy downwards, in PDF points) into minimal
 * source edits around `\includegraphics`.
 *
 * Representation: `\hspace*{Xcm}` before the image and `\raisebox{Ycm}{image}` around it.
 * Inside a `\centering` figure the whole line (leading space + image) is centred, so
 * the visual horizontal shift is half of the inserted `\hspace*`; we compensate by
 * writing twice the requested offset. Vertical offsets map 1:1 (positive raisebox = up).
 */
export function computeImageMoveEdits(
  text: string,
  offset: number,
  dxPt: number,
  dyPt: number,
  centered: boolean,
  captionFollow = false,
): ImageMoveOutcome {
  const info = findIncludegraphicsAt(text, offset);
  if (!info) {
    return { edits: [], error: '未找到 \\includegraphics 命令' };
  }
  if (Math.abs(dxPt) < 0.05 && Math.abs(dyPt) < 0.05) {
    return { edits: [] };
  }
  const wrapper = findOffsetWrapper(text, info.start, info.end);
  let curH = 0;
  let curR = 0;
  if (wrapper.hspace) {
    const v = parseTexLengthCm(wrapper.hspace.value);
    if (v === null) {
      return {
        edits: [],
        error: `已存在的 \\hspace 偏移 "${wrapper.hspace.value}" 无法解析（仅支持 cm/mm/pt/bp/in），请在源码中手动调整`,
      };
    }
    curH = v;
  }
  if (wrapper.raisebox) {
    const v = parseTexLengthCm(wrapper.raisebox.value);
    if (v === null) {
      return {
        edits: [],
        error: `已存在的 \\raisebox 偏移 "${wrapper.raisebox.value}" 无法解析（仅支持 cm/mm/pt/bp/in），请在源码中手动调整`,
      };
    }
    curR = v;
  }

  const factor = centered ? 2 : 1;
  const dyCm = ptToCm(dyPt);
  let newH = curH + factor * ptToCm(dxPt);
  let newR = curR - dyCm;
  if (Math.abs(newH) < 0.005) {
    newH = 0;
  }
  if (Math.abs(newR) < 0.005) {
    newR = 0;
  }

  const lineIdx = new LineIndex(text);
  const outerStart = wrapper.hspace?.start ?? wrapper.raisebox?.start ?? info.start;
  const outerLine = lineIdx.positionAt(outerStart).line;
  const existingVspace = captionFollow ? findVspaceLineAbove(text, lineIdx, outerLine) : null;

  let vspaceDown = 0;
  if (captionFollow) {
    if (existingVspace) {
      const v = parseTexLengthCm(existingVspace.value);
      if (v === null) {
        return {
          edits: [],
          error: `已存在的 \\vspace 偏移 "${existingVspace.value}" 无法解析（仅支持 cm/mm/pt/bp/in），请在源码中手动调整`,
        };
      }
      vspaceDown = v + dyCm;
    } else {
      // Migrate an existing \raisebox lift (up-positive) into \vspace*.
      vspaceDown = -curR + dyCm;
    }
    if (Math.abs(vspaceDown) < 0.005) {
      vspaceDown = 0;
    }
  }

  const edits: TextEdit[] = [];
  const inserts: { pos: number; text: string }[] = [];
  const insertAt = (pos: number, t: string) => {
    inserts.push({ pos, text: t });
  };
  const hStr = `${fmtCm(newH)}cm`;
  const rStr = `${fmtCm(newR)}cm`;

  if (wrapper.hspace) {
    if (newH === 0) {
      edits.push({ start: wrapper.hspace.start, end: wrapper.hspace.end, newText: '' });
    } else if (fmtCm(curH) !== fmtCm(newH)) {
      edits.push({ start: wrapper.hspace.innerStart, end: wrapper.hspace.innerEnd, newText: hStr });
    }
  }
  if (captionFollow) {
    if (wrapper.raisebox) {
      // Vertical offset now lives in \vspace* before the image line; remove the old raisebox wrapper.
      edits.push({
        start: wrapper.raisebox.start,
        end: wrapper.raisebox.contentInnerStart,
        newText: '',
      });
      edits.push({
        start: wrapper.raisebox.contentInnerEnd,
        end: wrapper.raisebox.contentEnd,
        newText: '',
      });
    }
    if (existingVspace) {
      if (vspaceDown === 0) {
        edits.push({ start: existingVspace.start, end: existingVspace.end, newText: '' });
      } else if (fmtCm(parseTexLengthCm(existingVspace.value)!) !== fmtCm(vspaceDown)) {
        edits.push({
          start: existingVspace.innerStart,
          end: existingVspace.innerEnd,
          newText: `${fmtCm(vspaceDown)}cm`,
        });
      }
    } else if (vspaceDown !== 0) {
      const lineStart = lineIdx.lineStart(outerLine);
      const indent = /^[ \t]*/.exec(text.slice(lineStart, Math.min(text.length, lineStart + 80)))?.[0] ?? '';
      insertAt(lineStart, `${indent}\\vspace*{${fmtCm(vspaceDown)}cm}${detectEol(text)}`);
    }
  } else if (wrapper.raisebox) {
    if (newR === 0) {
      // Unwrap: remove "\raisebox{...}{" prefix and the matching "}".
      edits.push({ start: wrapper.raisebox.start, end: wrapper.raisebox.contentInnerStart, newText: '' });
      edits.push({ start: wrapper.raisebox.contentInnerEnd, end: wrapper.raisebox.contentEnd, newText: '' });
    } else if (fmtCm(curR) !== fmtCm(newR)) {
      edits.push({
        start: wrapper.raisebox.distanceInnerStart,
        end: wrapper.raisebox.distanceInnerEnd,
        newText: rStr,
      });
    }
  }

  if (!wrapper.hspace && newH !== 0) {
    const pos = wrapper.raisebox ? wrapper.raisebox.start : info.start;
    insertAt(pos, `\\hspace*{${hStr}}`);
  }
  if (!captionFollow && !wrapper.raisebox && newR !== 0) {
    insertAt(info.start, `\\raisebox{${rStr}}{`);
    insertAt(info.end, '}');
  }

  if (inserts.length > 0) {
    const byPos = new Map<number, string>();
    for (const ins of inserts) {
      byPos.set(ins.pos, (byPos.get(ins.pos) ?? '') + ins.text);
    }
    for (const [pos, t] of byPos) {
      edits.push({ start: pos, end: pos, newText: t });
    }
  }

  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let k = 1; k < edits.length; k++) {
    if (edits[k].start < edits[k - 1].end) {
      return { edits: [], error: '无法生成互不重叠的局部替换（编辑区间冲突）' };
    }
  }
  return {
    edits,
    hspaceCm: newH,
    raiseboxCm: captionFollow ? 0 : newR,
    vspaceCm: captionFollow ? vspaceDown : undefined,
  };
}

function scaleLength(original: string, ratio: number, newPt: number): string {
  const s = original.trim();
  const macro = /^(\d*\.?\d+)?\s*\\(linewidth|textwidth|columnwidth|hsize|paperwidth|textheight)$/.exec(s);
  if (macro) {
    const coeff = macro[1] ? parseFloat(macro[1]) : 1;
    return `${fmtNumber(coeff * ratio, 3)}\\${macro[2]}`;
  }
  const unit = /^(\d*\.?\d+)\s*(cm|mm|pt|bp|in)$/.exec(s);
  if (unit) {
    return `${fmtNumber(parseFloat(unit[1]) * ratio, 2)}${unit[2]}`;
  }
  return `${fmtCm(ptToCm(newPt))}cm`;
}

/**
 * Compute new `\includegraphics` size options for a corner-resize gesture.
 * - Proportional resize (aspect preserved): keeps the existing style where possible
 *   (`0.5\linewidth` scales its coefficient, `scale=0.5` updates scale, `10cm` scales).
 * - Free resize (aspect changed, e.g. Shift-drag): writes explicit `width`/`height` in cm
 *   and drops `scale`.
 */
export function computeResizedGraphicsOptions(input: {
  current: GraphicsOptionsState;
  boxWidthPt: number;
  boxHeightPt: number;
  newWidthPt: number;
  newHeightPt: number;
  /** Edge-handle drags and Shift-drag corners: always write width and height independently. */
  forceFree?: boolean;
}): GraphicsOptionsState {
  const { current } = input;
  const boxW = Math.max(0.01, input.boxWidthPt);
  const boxH = Math.max(0.01, input.boxHeightPt);
  const newW = Math.max(1, input.newWidthPt);
  const newH = Math.max(1, input.newHeightPt);
  const boxAspect = boxW / boxH;
  const newAspect = newW / newH;
  const proportional = !input.forceFree && Math.abs(newAspect - boxAspect) / boxAspect < 0.02;

  const width = current.width.trim();
  const height = current.height.trim();
  const scale = current.scale.trim();

  if (!proportional) {
    return {
      width: `${fmtCm(ptToCm(newW))}cm`,
      height: `${fmtCm(ptToCm(newH))}cm`,
      scale: '',
      angle: current.angle,
    };
  }

  const ratio = (newW / boxW + newH / boxH) / 2;
  if (width && height) {
    return {
      width: scaleLength(width, ratio, newW),
      height: scaleLength(height, ratio, newH),
      scale,
      angle: current.angle,
    };
  }
  if (width) {
    return { width: scaleLength(width, ratio, newW), height, scale, angle: current.angle };
  }
  if (height) {
    return { width, height: scaleLength(height, ratio, newH), scale, angle: current.angle };
  }
  if (scale) {
    const s = parseFloat(scale);
    if (Number.isFinite(s) && s > 0) {
      return { width, height, scale: fmtNumber(s * ratio, 4), angle: current.angle };
    }
    return {
      width: `${fmtCm(ptToCm(newW))}cm`,
      height: '',
      scale: '',
      angle: current.angle,
    };
  }
  return { width: `${fmtCm(ptToCm(newW))}cm`, height, scale, angle: current.angle };
}
