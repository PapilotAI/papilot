// Adapted from LaSuit 0.1.0, src/latex/texScanner.ts.
export interface TextRange {
  start: number;
  end: number;
}

export interface CommandArg extends TextRange {
  /** Offsets of the content between the delimiters. */
  innerStart: number;
  innerEnd: number;
  /** Raw content between the delimiters. */
  raw: string;
}

export interface ParsedCommand {
  name: string;
  /** Offset of the leading backslash. */
  start: number;
  /** Offset just after the last consumed token (name / star / optional arg / mandatory arg). */
  end: number;
  star: boolean;
  option?: CommandArg;
  arg?: CommandArg;
}

/** True if the character at `index` is escaped by an odd number of preceding backslashes. */
export function isEscaped(text: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) {
    count++;
  }
  return count % 2 === 1;
}

/** Index of the matching `}` for the `{` at `openIndex`, or -1. Handles escapes and nesting. */
export function matchBrace(text: string, openIndex: number): number {
  if (text[openIndex] !== '{') {
    return -1;
  }
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++; // skip the escaped character (also skips the second backslash of "\\")
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Index of the matching `]` for the `[` at `openIndex`, or -1. Braces inside brackets are skipped. */
export function matchBracket(text: string, openIndex: number): number {
  if (text[openIndex] !== '[') {
    return -1;
  }
  let braceDepth = 0;
  for (let i = openIndex + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === ']' && braceDepth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Parse a LaTeX command starting at `backslashIndex`:
 * `\name[*] [optional] {mandatory}`. Whitespace between tokens is allowed.
 */
export function parseCommandAt(text: string, backslashIndex: number): ParsedCommand | null {
  if (text[backslashIndex] !== '\\' || isEscaped(text, backslashIndex)) {
    return null;
  }
  let i = backslashIndex + 1;
  let name = '';
  while (i < text.length && /[A-Za-z@]/.test(text[i])) {
    name += text[i];
    i++;
  }
  if (!name) {
    return null;
  }
  let star = false;
  if (text[i] === '*') {
    star = true;
    i++;
  }
  let lastEnd = i;
  let option: CommandArg | undefined;
  let arg: CommandArg | undefined;
  let j = i;
  const skipWs = () => {
    while (j < text.length && /\s/.test(text[j])) {
      j++;
    }
  };
  skipWs();
  if (text[j] === '[') {
    const close = matchBracket(text, j);
    if (close < 0) {
      return { name, start: backslashIndex, end: lastEnd, star };
    }
    option = {
      start: j,
      end: close + 1,
      innerStart: j + 1,
      innerEnd: close,
      raw: text.slice(j + 1, close),
    };
    j = close + 1;
    lastEnd = j;
    skipWs();
  }
  if (text[j] === '{') {
    const close = matchBrace(text, j);
    if (close >= 0) {
      arg = {
        start: j,
        end: close + 1,
        innerStart: j + 1,
        innerEnd: close,
        raw: text.slice(j + 1, close),
      };
      lastEnd = close + 1;
    }
  }
  return { name, start: backslashIndex, end: lastEnd, star, option, arg };
}

/** True if `index` lies inside a TeX comment (after an unescaped `%` on the same line). */
export function isInComment(text: string, index: number): boolean {
  let lineStart = text.lastIndexOf('\n', index - 1) + 1;
  if (lineStart < 0) {
    lineStart = 0;
  }
  for (let i = lineStart; i < index; i++) {
    if (text[i] === '%' && !isEscaped(text, i)) {
      return true;
    }
  }
  return false;
}

/** Find all occurrences of `\name...` in `text` (skipping escaped backslashes and comments). */
export function findCommandOccurrences(text: string, name: string): ParsedCommand[] {
  const out: ParsedCommand[] = [];
  const re = /\\([A-Za-z@]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m[1] !== name || isEscaped(text, m.index) || isInComment(text, m.index)) {
      continue;
    }
    const parsed = parseCommandAt(text, m.index);
    if (parsed) {
      out.push(parsed);
    }
  }
  return out;
}
