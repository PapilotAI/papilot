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

export interface RegexMatch {
  from: number;
  to: number;
  match: RegExpExecArray;
}

const defaultCategorizer = EditorState.create().charCategorizer(0);

function isWordMatch(text: string, from: number, to: number, cat: (ch: string) => CharCategory) {
  if (from === to) return true;
  const before = (pos: number) => text.slice(findClusterBreak(text, pos, false), pos);
  const after = (pos: number) => text.slice(pos, findClusterBreak(text, pos));
  return (cat(before(from)) !== CharCategory.Word || cat(after(from)) !== CharCategory.Word)
    && (cat(after(to)) !== CharCategory.Word || cat(before(to)) !== CharCategory.Word);
}

/** Evaluate regex queries against the full document with native RegExp so
 *  counting, navigation, replacement, highlighting and overview marks share
 *  identical match semantics (including multi-line and hex/Unicode escapes). */
export function* regexMatches(
  doc: Text,
  spec: SearchScanSpec,
  state?: EditorState,
  test?: (match: string, state: EditorState, from: number, to: number) => boolean,
): Generator<RegexMatch> {
  if (!spec.search || !spec.regexp) return;
  let re: RegExp;
  try {
    re = new RegExp(spec.search, spec.caseSensitive ? 'gmu' : 'gmui');
  } catch {
    return;
  }
  const text = doc.toString();
  const cat = spec.wholeWord ? (state ? state.charCategorizer(state.selection.main.head) : defaultCategorizer) : null;
  const testState = test ? (state ?? EditorState.create({ doc })) : null;
  for (;;) {
    const match = re.exec(text);
    if (!match) break;
    const from = match.index, to = from + match[0].length;
    if ((!cat || isWordMatch(text, from, to, cat))
      && (!test || test(match[0], testState!, from, to))) {
      yield { from, to, match };
    }
    if (from === to) {
      if (re.lastIndex >= text.length) break;
      const code = text.codePointAt(re.lastIndex);
      re.lastIndex += code !== undefined && code > 0xffff ? 2 : 1;
    }
  }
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

/** Collect full-document non-empty search marks: regex queries share the exact
 *  full-document `regexMatches` semantics with Find & Replace; literal queries
 *  use CodeMirror's SearchCursor for exact NFKD and whole-word parity. */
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
    for (const { from, to } of regexMatches(doc, spec, state, test)) {
      if (from >= to) continue;
      const line = doc.lineAt(from);
      if (line.number > lastLine) {
        offsets.push(from);
        lastLine = line.number;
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
