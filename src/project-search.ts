import type { ProjectSearchHit, ProjectSearchResult } from './shared.ts';

export const PROJECT_SEARCH_LIMIT = 500, PROJECT_QUERY_LIMIT = 4096;
export const isProjectSource = (file: string) => /\.(?:tex|ltx|bib|sty|cls|tikz|bst|bbx|cbx|lbx|clo|dtx|ins|def|pgf|typ|md|markdown|txt)$/i.test(file);
export const validProjectQuery = (query: unknown): query is string =>
  typeof query === 'string' && query.length > 0 && query.length <= PROJECT_QUERY_LIMIT && !/[\0\r\n]/.test(query);

/** Literal, single-line matches. Keep the original indices even when case folding
 *  would change the length of a character elsewhere in the line. */
export function searchSource(file: string, text: string, query: string, caseSensitive = false, limit = PROJECT_SEARCH_LIMIT): ProjectSearchResult {
  const hits: ProjectSearchHit[] = [];
  if (!validProjectQuery(query)) return { hits, truncated: false };
  const literal = new RegExp(query.replace(/[.*+?^$()|{}[\]\\]/g, '\\$&'), caseSensitive ? 'gu' : 'giu');
  const source = text.replace(/\r\n?/g, '\n');
  let line = 0, start = 0, end = source.indexOf('\n');
  for (const found of source.matchAll(literal)) {
    if (hits.length >= limit) return { hits, truncated: true };
    const at = found.index, match = found[0];
    while (end >= 0 && end < at) {
      start = end + 1;
      end = source.indexOf('\n', start);
      line++;
    }
    // Do not show half a surrogate pair at either clipped edge.
    const before = source.slice(Math.max(start, at - 70), at).replace(/^[\uDC00-\uDFFF]/, '');
    const after = source.slice(at + match.length, Math.min(end < 0 ? source.length : end, at + match.length + 110)).replace(/[\uD800-\uDBFF]$/, '');
    hits.push({ file, line, column: at - start, before, match, after });
  }
  return { hits, truncated: false };
}
