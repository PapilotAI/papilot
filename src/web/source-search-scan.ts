import { EditorState, Text } from '@codemirror/state';
import { SearchQuery } from '@codemirror/search';

export const MAX_SEARCH_MARKS = 600;

export interface SearchScanSpec {
  search: string;
  caseSensitive: boolean;
  literal: boolean;
  regexp: boolean;
  wholeWord: boolean;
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

/** Collect full-document non-empty search marks using CodeMirror's own
 *  SearchQuery cursor for exact parity with editor Find highlights.
 *  Downsamples only when matching lines exceed MAX_SEARCH_MARKS. */
export function collectSearchMarkOffsets(
  doc: Text,
  spec: SearchScanSpec,
  state?: EditorState,
  test?: (match: string, state: EditorState, from: number, to: number) => boolean,
): number[] {
  if (!spec.search) return [];
  const query = new SearchQuery({
    search: spec.search,
    caseSensitive: spec.caseSensitive,
    literal: spec.literal,
    regexp: spec.regexp,
    wholeWord: spec.wholeWord,
    test,
  });
  if (!query.valid) return [];
  const searchState = state ?? EditorState.create({ doc });
  // Patterns that cannot span a newline can safely skip long matched lines.
  const canSkipLine = !spec.regexp || !/\\|\n|\r|\[\^/.test(spec.search);
  const offsets: number[] = [];
  let lastLine = 0;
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
    if (canSkipLine) {
      if (line.number >= doc.lines) break;
      const nextLineStart = line.to + 1;
      if (nextLineStart - match.value.to > 64) {
        if (nextLineStart > doc.length) break;
        cursor = query.getCursor(searchState, nextLineStart, doc.length);
      }
    }
  }
  return downsampleMarks(offsets);
}
