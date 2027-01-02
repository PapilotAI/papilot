// Adapted from LaSuit 0.1.0, src/latex/figureEditor.ts.
import { TextEdit } from './edits.ts';
import { findIncludegraphicsAt, parseOptionSegments } from './includegraphics.ts';
import {
  ImageAlign,
  effectiveImageAlignment,
  findAlignmentWrapper,
} from './imageAlignment.ts';
import { findOffsetWrapper } from './imageDrag.ts';
import { LineIndex, detectEol } from './position.ts';
import {
  CommandArg,
  ParsedCommand,
  TextRange,
  findCommandOccurrences,
  isEscaped,
  matchBracket,
  parseCommandAt,
} from './texScanner.ts';

export const GRAPHICS_KEYS = ['width', 'height', 'scale', 'angle'] as const;
export type GraphicsKey = (typeof GRAPHICS_KEYS)[number];
const GRAPHICS_KEY_SET: ReadonlySet<string> = new Set(GRAPHICS_KEYS);

export interface GraphicsOptionsState {
  width: string;
  height: string;
  scale: string;
  angle: string;
}

export interface FigureBlock {
  env: 'figure' | 'figure*';
  start: number;
  end: number;
  beginStart: number;
  /** Offset just after `\begin{figure}` (the closing brace). */
  beginEnd: number;
  endStart: number;
  endEnd: number;
  placement?: CommandArg;
  centering?: { command: TextRange; lineOnly: boolean; lineStart: number; lineEnd: number };
  caption?: { command: TextRange; arg: CommandArg };
  label?: { command: TextRange; arg: CommandArg };
}

export interface FigureEnvState {
  exists: boolean;
  env: string;
  placement: string;
  centering: boolean;
  hasCaption: boolean;
  caption: string;
  hasLabel: boolean;
  label: string;
}

export interface FigureModel {
  docName: string;
  /** 1-based line number of the `\includegraphics` command. */
  line: number;
  graphicsPath: string;
  graphics: GraphicsOptionsState;
  figure: FigureEnvState;
  /** Alignment relative to the current container's `\linewidth`. */
  align: ImageAlign;
  warnings: string[];
}

export interface FigureDesired extends GraphicsOptionsState {
  placement: string;
  centering: boolean;
  hasCaption: boolean;
  caption: string;
  hasLabel: boolean;
  label: string;
  /**
   * When provided, wraps/updates the image in `\makebox[\linewidth][l|c|r]{...}`
   * so alignment uses the current container width (half-column minipage,
   * two-column column, or page text width). Omitted = legacy behavior.
   */
  align?: ImageAlign;
}

export interface FigureEditOutcome {
  edits: TextEdit[];
  warnings: string[];
  error?: string;
}

function findFirstCommandInRange(
  text: string,
  name: string,
  from: number,
  to: number,
): ParsedCommand | undefined {
  return findCommandOccurrences(text, name).find((c) => c.start >= from && c.end <= to);
}

function buildFigureBlock(
  text: string,
  env: 'figure' | 'figure*',
  beginStart: number,
  beginCmdEnd: number,
  endStart: number,
  endEnd: number,
): FigureBlock {
  const lineIdx = new LineIndex(text);
  const block: FigureBlock = {
    env,
    start: beginStart,
    end: endEnd,
    beginStart,
    beginEnd: beginCmdEnd,
    endStart,
    endEnd,
  };

  // Optional placement directly after \begin{figure}
  let j = beginCmdEnd;
  while (j < endStart && /\s/.test(text[j])) {
    j++;
  }
  if (text[j] === '[') {
    const close = matchBracket(text, j);
    if (close >= 0 && close < endStart) {
      block.placement = {
        start: j,
        end: close + 1,
        innerStart: j + 1,
        innerEnd: close,
        raw: text.slice(j + 1, close),
      };
    }
  }

  // \centering
  const reC = /\\centering(?![A-Za-z@])/g;
  let cm: RegExpExecArray | null;
  while ((cm = reC.exec(text))) {
    if (cm.index < beginCmdEnd) {
      continue;
    }
    if (cm.index >= endStart) {
      break;
    }
    if (isEscaped(text, cm.index)) {
      continue;
    }
    const cmdStart = cm.index;
    const cmdEnd = cm.index + '\\centering'.length;
    const line = lineIdx.positionAt(cmdStart).line;
    const ls = lineIdx.lineStart(line);
    const le = lineIdx.lineEnd(line);
    const ns = lineIdx.nextLineStart(line);
    const before = text.slice(ls, cmdStart);
    const after = text.slice(cmdEnd, le);
    block.centering = {
      command: { start: cmdStart, end: cmdEnd },
      lineOnly: before.trim() === '' && after.trim() === '',
      lineStart: ls,
      lineEnd: ns,
    };
    break;
  }

  const cap = findFirstCommandInRange(text, 'caption', beginCmdEnd, endStart);
  if (cap && cap.arg) {
    block.caption = { command: { start: cap.start, end: cap.end }, arg: cap.arg };
  }
  const lab = findFirstCommandInRange(text, 'label', beginCmdEnd, endStart);
  if (lab && lab.arg) {
    block.label = { command: { start: lab.start, end: lab.end }, arg: lab.arg };
  }
  return block;
}

/** Find the `figure` / `figure*` environment that contains `offset`. */
export function findEnclosingFigure(text: string, offset: number): FigureBlock | null {
  const re = /\\(begin|end)\s*\{(figure\*?)\}/g;
  const stack: { env: 'figure' | 'figure*'; start: number; beginCmdEnd: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (isEscaped(text, m.index)) {
      continue;
    }
    if (m[1] === 'begin') {
      const cmd = parseCommandAt(text, m.index);
      stack.push({
        env: m[2] as 'figure' | 'figure*',
        start: m.index,
        beginCmdEnd: cmd ? cmd.end : re.lastIndex,
      });
    } else {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].env === m[2]) {
          const b = stack[k];
          if (offset >= b.start && offset <= re.lastIndex) {
            return buildFigureBlock(text, b.env, b.start, b.beginCmdEnd, m.index, re.lastIndex);
          }
          stack.length = k;
          break;
        }
      }
    }
  }
  return null;
}

const EMPTY_FIGURE_STATE: FigureEnvState = {
  exists: false,
  env: '',
  placement: '',
  centering: false,
  hasCaption: false,
  caption: '',
  hasLabel: false,
  label: '',
};

export function figureStateOf(block: FigureBlock | null): FigureEnvState {
  if (!block) {
    return { ...EMPTY_FIGURE_STATE };
  }
  return {
    exists: true,
    env: block.env,
    placement: block.placement ? block.placement.raw.trim() : '',
    centering: !!block.centering,
    hasCaption: !!block.caption,
    caption: block.caption ? block.caption.arg.raw : '',
    hasLabel: !!block.label,
    label: block.label ? block.label.arg.raw : '',
  };
}

export function buildFigureModel(text: string, offset: number, docName: string): FigureModel | null {
  const info = findIncludegraphicsAt(text, offset);
  if (!info) {
    return null;
  }
  const map: Record<string, string> = {};
  for (const seg of parseOptionSegments(info.rawOptions)) {
    if (GRAPHICS_KEY_SET.has(seg.key) && seg.hasValue) {
      map[seg.key] = seg.value;
    }
  }
  const block = findEnclosingFigure(text, info.start);
  const line = new LineIndex(text).positionAt(info.start).line + 1;
  const offsetWrapper = findOffsetWrapper(text, info.start, info.end);
  const spanStart = offsetWrapper.hspace?.start ?? offsetWrapper.raisebox?.start ?? info.start;
  const spanEnd = offsetWrapper.raisebox?.contentEnd ?? info.end;
  const alignWrapper =
    findAlignmentWrapper(text, spanStart, spanEnd) ?? findAlignmentWrapper(text, info.start, info.end);
  const align: ImageAlign = alignWrapper
    ? alignWrapper.pos === 'c'
      ? 'center'
      : alignWrapper.pos === 'r'
        ? 'right'
        : 'left'
    : effectiveImageAlignment(text, info.start);
  return {
    docName,
    line,
    graphicsPath: info.path,
    graphics: {
      width: map.width ?? '',
      height: map.height ?? '',
      scale: map.scale ?? '',
      angle: map.angle ?? '',
    },
    figure: figureStateOf(block),
    align,
    warnings: [],
  };
}

function removeCommandEdit(text: string, lineIdx: LineIndex, command: TextRange): TextEdit {
  const line = lineIdx.positionAt(command.start).line;
  const ls = lineIdx.lineStart(line);
  const le = lineIdx.lineEnd(line);
  const ns = lineIdx.nextLineStart(line);
  const before = text.slice(ls, command.start);
  const after = text.slice(command.end, le);
  if (before.trim() === '' && after.trim() === '') {
    return { start: ls, end: ns, newText: '' };
  }
  return { start: command.start, end: command.end, newText: '' };
}

/**
 * Compute minimal edits for `\includegraphics` options and its enclosing figure
 * environment. Only the changed pieces of source are replaced; everything else
 * (unknown options, comments, surrounding text) is preserved.
 */
export function computeFigureEdits(text: string, offset: number, desired: FigureDesired): FigureEditOutcome {
  const info = findIncludegraphicsAt(text, offset);
  if (!info) {
    return { edits: [], warnings: [], error: '未在当前光标位置找到 \\includegraphics 命令' };
  }
  const edits: TextEdit[] = [];
  const warnings: string[] = [];
  const inserts: { pos: number; text: string }[] = [];
  const insertAt = (pos: number, t: string) => {
    inserts.push({ pos, text: t });
  };

  // ---- \includegraphics options ----
  const segs = parseOptionSegments(info.rawOptions);
  const desiredVals: Record<GraphicsKey, string> = {
    width: desired.width.trim(),
    height: desired.height.trim(),
    scale: desired.scale.trim(),
    angle: desired.angle.trim(),
  };
  const outParts: string[] = [];
  const seen = new Set<string>();
  for (const seg of segs) {
    if (GRAPHICS_KEY_SET.has(seg.key)) {
      const k = seg.key as GraphicsKey;
      seen.add(k);
      const v = desiredVals[k];
      if (v === '') {
        continue;
      }
      outParts.push(seg.hasValue && seg.value === v ? seg.raw : `${k}=${v}`);
    } else {
      outParts.push(seg.raw); // preserve unknown options verbatim
    }
  }
  for (const k of GRAPHICS_KEYS) {
    if (!seen.has(k) && desiredVals[k] !== '') {
      outParts.push(`${k}=${desiredVals[k]}`);
    }
  }
  const newOptions = outParts.join(', ');
  const oldNormalized = segs.map((s) => s.raw).join(', ');
  if (newOptions !== oldNormalized) {
    if (info.option) {
      if (newOptions === '') {
        edits.push({ start: info.option.start, end: info.option.end, newText: '' });
      } else {
        edits.push({ start: info.option.innerStart, end: info.option.innerEnd, newText: newOptions });
      }
    } else if (newOptions !== '') {
      const at = info.command.start + 1 + 'includegraphics'.length + (info.command.star ? 1 : 0);
      insertAt(at, `[${newOptions}]`);
    }
  }

  // ---- enclosing figure environment ----
  const block = findEnclosingFigure(text, info.start);
  if (block) {
    const eol = detectEol(text);
    const lineIdx = new LineIndex(text);

    // placement
    const placement = desired.placement.trim();
    const oldPlacement = block.placement ? block.placement.raw.trim() : '';
    if (placement !== oldPlacement) {
      if (block.placement) {
        if (placement === '') {
          edits.push({ start: block.placement.start, end: block.placement.end, newText: '' });
        } else {
          edits.push({
            start: block.placement.innerStart,
            end: block.placement.innerEnd,
            newText: placement,
          });
        }
      } else if (placement !== '') {
        insertAt(block.beginEnd, `[${placement}]`);
      }
    }
    if (placement.includes('H') && !/\\usepackage\s*(?:\[[^\]]*\])?\s*\{[^}]*\bfloat\b[^}]*\}/.test(text)) {
      warnings.push('浮动参数 H 需要导言区加载 float 宏包（\\usepackage{float}）。');
    }

    // \centering
    if (desired.centering && !block.centering) {
      const beginLine = lineIdx.positionAt(block.beginEnd).line;
      if (beginLine < lineIdx.lineCount - 1) {
        const pos = lineIdx.nextLineStart(beginLine);
        const indentMatch = /^[ \t]*/.exec(text.slice(pos, Math.min(text.length, pos + 80)));
        insertAt(pos, `${indentMatch ? indentMatch[0] : ''}\\centering${eol}`);
      } else {
        insertAt(text.length, `${eol}\\centering`);
      }
    } else if (!desired.centering && block.centering) {
      if (block.centering.lineOnly) {
        edits.push({ start: block.centering.lineStart, end: block.centering.lineEnd, newText: '' });
      } else {
        edits.push({ start: block.centering.command.start, end: block.centering.command.end, newText: '' });
      }
    }

    const endLineStart = lineIdx.lineStart(lineIdx.positionAt(block.endStart).line);
    const insertAfterLineOf = (pos: number): number => {
      const line = lineIdx.positionAt(pos).line;
      const next = lineIdx.nextLineStart(line);
      return next > block.endStart ? endLineStart : next;
    };

    // caption
    let captionInsertPos: number | null = null;
    if (desired.hasCaption) {
      if (block.caption) {
        if (block.caption.arg.raw !== desired.caption) {
          edits.push({
            start: block.caption.arg.innerStart,
            end: block.caption.arg.innerEnd,
            newText: desired.caption,
          });
        }
      } else {
        captionInsertPos = insertAfterLineOf(info.end);
        insertAt(captionInsertPos, `\\caption{${desired.caption}}${eol}`);
      }
    } else if (block.caption) {
      edits.push(removeCommandEdit(text, lineIdx, block.caption.command));
    }

    // label
    const wantLabel = desired.hasLabel && desired.label.trim() !== '';
    if (wantLabel) {
      if (block.label) {
        if (block.label.arg.raw !== desired.label) {
          edits.push({
            start: block.label.arg.innerStart,
            end: block.label.arg.innerEnd,
            newText: desired.label,
          });
        }
      } else {
        let pos: number;
        if (block.caption) {
          pos = lineIdx.nextLineStart(lineIdx.positionAt(block.caption.command.end).line);
          if (pos > block.endStart) {
            pos = endLineStart;
          }
        } else if (captionInsertPos !== null) {
          pos = captionInsertPos;
        } else {
          pos = insertAfterLineOf(info.end);
        }
        insertAt(pos, `\\label{${desired.label}}${eol}`);
      }
    } else if (block.label) {
      edits.push(removeCommandEdit(text, lineIdx, block.label.command));
    }
  }

  // ---- alignment relative to the current container width (\linewidth) ----
  if (desired.align) {
    const posChar = desired.align === 'left' ? 'l' : desired.align === 'center' ? 'c' : 'r';
    const offsetWrapper = findOffsetWrapper(text, info.start, info.end);
    const spanStart = offsetWrapper.hspace?.start ?? offsetWrapper.raisebox?.start ?? info.start;
    const spanEnd = offsetWrapper.raisebox?.contentEnd ?? info.end;
    const wrapper =
      findAlignmentWrapper(text, spanStart, spanEnd) ??
      findAlignmentWrapper(text, info.start, info.end);
    if (wrapper) {
      if (wrapper.width.raw.trim() !== '\\linewidth') {
        edits.push({
          start: wrapper.width.innerStart,
          end: wrapper.width.innerEnd,
          newText: '\\linewidth',
        });
      }
      if (text.slice(wrapper.posStart, wrapper.posEnd).trim() !== posChar) {
        edits.push({ start: wrapper.posStart, end: wrapper.posEnd, newText: posChar });
      }
    } else {
      insertAt(spanStart, `\\makebox[\\linewidth][${posChar}]{`);
      insertAt(spanEnd, '}');
    }
  }

  // Merge insertions at the same offset (preserving insertion order).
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
      return {
        edits: [],
        warnings,
        error: '无法生成互不重叠的局部替换（编辑区间冲突），请刷新面板后重试',
      };
    }
  }
  return { edits, warnings };
}
