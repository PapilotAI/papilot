// Adapted from LaSuit 0.1.0, src/latex/imageAlignment.ts.
import { CommandArg, isEscaped, isInComment, matchBrace, matchBracket } from './texScanner.ts';

export type ImageAlign = 'left' | 'center' | 'right';

export interface AlignmentWrapper {
  start: number;
  end: number;
  width: CommandArg;
  pos: 'l' | 'c' | 'r';
  posStart: number;
  posEnd: number;
  content: CommandArg;
}

function isBlankOrComments(slice: string): boolean {
  return slice.replace(/%[^\n]*/g, '').trim() === '';
}

function parseMakeboxAt(text: string, index: number): AlignmentWrapper | null {
  if (text[index] !== '\\' || isEscaped(text, index)) {
    return null;
  }
  const name = 'makebox';
  if (!text.startsWith(name, index + 1)) {
    return null;
  }
  let i = index + 1 + name.length;
  const after = text[i];
  if (after && /[A-Za-z@]/.test(after)) {
    return null;
  }
  while (i < text.length && /\s/.test(text[i])) {
    i++;
  }
  if (text[i] !== '[') {
    return null;
  }
  const wClose = matchBracket(text, i);
  if (wClose < 0) {
    return null;
  }
  const width: CommandArg = {
    start: i,
    end: wClose + 1,
    innerStart: i + 1,
    innerEnd: wClose,
    raw: text.slice(i + 1, wClose),
  };
  i = wClose + 1;
  while (i < text.length && /\s/.test(text[i])) {
    i++;
  }
  if (text[i] !== '[') {
    return null;
  }
  const pClose = matchBracket(text, i);
  if (pClose < 0) {
    return null;
  }
  const posRaw = text.slice(i + 1, pClose).trim();
  if (posRaw !== 'l' && posRaw !== 'c' && posRaw !== 'r') {
    return null;
  }
  const posStart = i + 1;
  const posEnd = pClose;
  i = pClose + 1;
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
  return {
    start: index,
    end: close + 1,
    width,
    pos: posRaw,
    posStart,
    posEnd,
    content: {
      start: i,
      end: close + 1,
      innerStart: i + 1,
      innerEnd: close,
      raw: text.slice(i + 1, close),
    },
  };
}

/** Find all `\makebox[width][l|c|r]{...}` commands in a document. */
export function findAlignmentWrappers(text: string): AlignmentWrapper[] {
  const out: AlignmentWrapper[] = [];
  const re = /\\makebox(?![A-Za-z@])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (isInComment(text, m.index)) {
      continue;
    }
    const cmd = parseMakeboxAt(text, m.index);
    if (cmd) {
      out.push(cmd);
    }
  }
  return out;
}

/** Find the makebox alignment wrapper whose content wraps [spanStart, spanEnd]. */
export function findAlignmentWrapper(
  text: string,
  spanStart: number,
  spanEnd: number,
): AlignmentWrapper | null {
  for (const cmd of findAlignmentWrappers(text)) {
    if (cmd.content.innerStart <= spanStart && cmd.content.innerEnd >= spanEnd) {
      const before = text.slice(cmd.content.innerStart, spanStart);
      const after = text.slice(spanEnd, cmd.content.innerEnd);
      if (isBlankOrComments(before) && isBlankOrComments(after.replace(/^\\kern-?[\d.]+cm/, ''))) {
        return cmd;
      }
    }
  }
  return null;
}

const ALIGN_ENVS = new Set(['figure', 'figure*', 'minipage', 'subfigure', 'subtable']);

/**
 * Effective alignment for an image that is not wrapped in our `\makebox`:
 * look at the innermost enclosing layout container (figure / figure* / minipage
 * / subfigure / subtable) and take the last `\centering` / `\raggedleft` /
 * `\raggedright` written inside it before the image. This makes a half-column
 * minipage use its own local width instead of the outer figure/page width.
 */
export function effectiveImageAlignment(text: string, offset: number): ImageAlign {
  const re = /\\(begin|end)\s*\{(figure\*?|minipage|subfigure|subtable)\}/g;
  const stack: { env: string; start: number; beginEnd: number }[] = [];
  let chosen: { start: number; beginEnd: number } | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (isEscaped(text, m.index) || isInComment(text, m.index)) {
      continue;
    }
    if (m[1] === 'begin') {
      if (ALIGN_ENVS.has(m[2])) {
        stack.push({ env: m[2], start: m.index, beginEnd: re.lastIndex });
      }
    } else {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].env === m[2]) {
          const b = stack[k];
          if (offset >= b.start && offset <= re.lastIndex) {
            if (!chosen || b.start > chosen.start) {
              chosen = { start: b.start, beginEnd: b.beginEnd };
            }
          }
          stack.length = k;
          break;
        }
      }
    }
  }
  if (!chosen || chosen.beginEnd > offset) {
    return 'left';
  }
  const before = text.slice(chosen.beginEnd, offset);
  let last: ImageAlign = 'left';
  let lastIndex = -1;
  const cmdRe = /\\(centering|raggedleft|raggedright)(?![A-Za-z@])/g;
  let cm: RegExpExecArray | null;
  while ((cm = cmdRe.exec(before))) {
    if (isEscaped(before, cm.index) || isInComment(before, cm.index)) {
      continue;
    }
    if (cm.index > lastIndex) {
      lastIndex = cm.index;
      last = cm[1] === 'centering' ? 'center' : cm[1] === 'raggedleft' ? 'right' : 'left';
    }
  }
  return last;
}
