// Adapted from LaSuit 0.1.0, src/latex/includegraphics.ts.
import { CommandArg, ParsedCommand, findCommandOccurrences } from './texScanner.ts';

export interface IncludegraphicsInfo {
  command: ParsedCommand;
  start: number;
  end: number;
  path: string;
  pathArg: CommandArg;
  option?: CommandArg;
  rawOptions: string;
}

export interface OptionSegment {
  key: string;
  value: string;
  /** Trimmed raw segment, e.g. `width=0.5\linewidth`. */
  raw: string;
  hasValue: boolean;
}

/** Find all `\includegraphics[*][options]{path}` commands in a document. */
export function findIncludegraphics(text: string): IncludegraphicsInfo[] {
  const out: IncludegraphicsInfo[] = [];
  for (const cmd of findCommandOccurrences(text, 'includegraphics')) {
    if (!cmd.arg) {
      continue;
    }
    out.push({
      command: cmd,
      start: cmd.start,
      end: cmd.end,
      path: cmd.arg.raw.trim(),
      pathArg: cmd.arg,
      option: cmd.option,
      rawOptions: cmd.option ? cmd.option.raw : '',
    });
  }
  return out;
}

/**
 * Find the `\includegraphics` occurrence containing `offset`, or the first one
 * on the same line (e.g. cursor sits right after the command).
 */
export function findIncludegraphicsAt(text: string, offset: number): IncludegraphicsInfo | null {
  const all = findIncludegraphics(text);
  const containing = all.find((i) => offset >= i.start && offset <= i.end);
  if (containing) {
    return containing;
  }
  let lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  if (lineStart < 0) {
    lineStart = 0;
  }
  let lineEnd = text.indexOf('\n', offset);
  if (lineEnd < 0) {
    lineEnd = text.length;
  }
  return all.find((i) => i.start >= lineStart && i.start <= lineEnd) ?? null;
}

function findTopLevelEquals(s: string): number {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === '=' && depth === 0) {
      return i;
    }
  }
  return -1;
}

/** Split an option string like `width=5cm, trim={1 2 3 4}` on top-level commas. */
export function parseOptionSegments(raw: string): OptionSegment[] {
  const segments: OptionSegment[] = [];
  let depth = 0;
  let start = 0;
  const push = (s: string) => {
    const trimmed = s.trim();
    if (!trimmed) {
      return;
    }
    const eq = findTopLevelEquals(trimmed);
    if (eq < 0) {
      segments.push({ key: trimmed, value: '', raw: trimmed, hasValue: false });
    } else {
      segments.push({
        key: trimmed.slice(0, eq).trim(),
        value: trimmed.slice(eq + 1).trim(),
        raw: trimmed,
        hasValue: true,
      });
    }
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      push(raw.slice(start, i));
      start = i + 1;
    }
  }
  push(raw.slice(start));
  return segments;
}
