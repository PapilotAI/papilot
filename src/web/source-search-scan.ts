import { CharCategory, EditorState, Text, findClusterBreak } from '@codemirror/state';
import { SearchQuery } from '@codemirror/search';

export const MAX_SEARCH_MARKS = 600;

export interface SearchScanSpec {
  search: string;
  caseSensitive: boolean;
  literal: boolean;
  regexp: boolean;
  wholeWord: boolean;
}

const defaultCategorizer = EditorState.create().charCategorizer(0);

const charBefore = (text: string, index: number) => text.slice(findClusterBreak(text, index, false), index);
const charAfter = (text: string, index: number) => text.slice(index, findClusterBreak(text, index));

function isWholeWord(text: string, from: number, to: number, cat: (ch: string) => CharCategory) {
  return (cat(charBefore(text, from)) !== CharCategory.Word || cat(charAfter(text, from)) !== CharCategory.Word)
    && (cat(charAfter(text, to)) !== CharCategory.Word || cat(charBefore(text, to)) !== CharCategory.Word);
}

/** Preserve every mark when within budget, or sample evenly from first to last. */
export function downsampleMarks(offsets: number[], max = MAX_SEARCH_MARKS): number[] {
  if (offsets.length <= max) return offsets;
  if (max <= 1) return offsets.slice(0, max);
  const sampled: number[] = [];
  const last = offsets.length - 1;
  for (let i = 0; i < max; i++) {
    sampled.push(offsets[Math.round(i * last / (max - 1))]);
  }
  return sampled;
}

/** Collect full-document non-empty search marks (one per matching line,
 *  downsampled only when matches exceed MAX_SEARCH_MARKS). Safe to run inside
 *  a Web Worker or synchronously in tests / fallback environments. */
export function collectSearchMarkOffsets(
  doc: Text,
  spec: SearchScanSpec,
  state?: EditorState,
  test?: (match: string, state: EditorState, from: number, to: number) => boolean,
): number[] {
  if (!spec.search) return [];
  const offsets: number[] = [];
  let lastLine = 0;

  if (spec.regexp) {
    let re: RegExp;
    try {
      re = new RegExp(spec.search, spec.caseSensitive ? 'gmu' : 'gmui');
    } catch {
      return [];
    }
    const text = doc.toString();
    const wordAt = spec.wholeWord ? (state ? state.charCategorizer(state.selection.main.head) : defaultCategorizer) : null;
    const testState = test ? (state ?? EditorState.create({ doc })) : null;
    // Patterns without escapes, negated classes or line breaks cannot cross a
    // newline, so jumping to the next line after marking a line stays exact.
    const singleLineOnly = !/\\|\n|\r|\[\^/.test(spec.search);
    let pos = 0;
    while (pos <= text.length) {
      re.lastIndex = pos;
      const match = re.exec(text);
      if (!match) break;
      const matchFrom = match.index, matchTo = matchFrom + match[0].length;
      if (matchFrom < matchTo
        && (!wordAt || isWholeWord(text, matchFrom, matchTo, wordAt))
        && (!test || test(match[0], testState!, matchFrom, matchTo))) {
        const line = doc.lineAt(matchFrom);
        if (line.number > lastLine) {
          offsets.push(matchFrom);
          lastLine = line.number;
        }
        if (singleLineOnly) {
          if (line.number >= doc.lines) break;
          pos = Math.max(matchTo, line.to + 1);
        } else {
          pos = matchTo;
        }
      } else if (matchFrom < matchTo) {
        pos = matchTo;
      } else {
        if (matchFrom >= text.length) break;
        const cp = text.codePointAt(matchFrom)!;
        pos = matchFrom + (cp > 0xffff ? 2 : 1);
      }
    }
    return downsampleMarks(offsets);
  }

  const query = new SearchQuery({
    search: spec.search,
    caseSensitive: spec.caseSensitive,
    literal: spec.literal,
    regexp: false,
    wholeWord: spec.wholeWord,
    test,
  });
  if (!query.valid) return [];
  const searchState = state ?? EditorState.create({ doc });
  let cursor = query.getCursor(searchState, 0, doc.length);
  for (;;) {
    const match = cursor.next();
    if (match.done) break;
    if (match.value.from >= match.value.to) continue;
    const line = doc.lineAt(match.value.from);
    if (line.number > lastLine) {
      offsets.push(match.value.from);
      lastLine = line.number;
    }
    if (line.number >= doc.lines) break;
    const nextLineStart = line.to + 1;
    if (nextLineStart - match.value.to > 64) {
      if (nextLineStart > doc.length) break;
      cursor = query.getCursor(searchState, nextLineStart, doc.length);
    }
  }
  return downsampleMarks(offsets);
}
