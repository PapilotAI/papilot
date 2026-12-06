import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BuildInfo, Effect, Rect } from '../../engine/src/types.ts';
import type { Build } from '../../engine/src/render/locate.ts';
import type { Comparison, Words } from '../../engine/src/render/effects.ts';
import type { GitPdfComparison, GitPdfPlace } from '../shared.ts';

export interface HistoryPdfRequest { before: BuildInfo; after: BuildInfo; main: string; sourceDir: string }

// The engine pairs moved words for attribution, but intentionally omits them
// from its changed-word ranges. A history reader wants both ends of a move.
function movedPassages(comparison: Comparison): Effect[] {
  const moves: Effect[] = [];
  for (const [i, j] of comparison.paired.entries()) {
    if (j < 0 || comparison.tokens[i] >= 0 || comparison.old.tokens[i].flow === 'edge') continue;
    const previous = moves.at(-1);
    if (previous && previous.old[1] === i && previous.new[1] === j) {
      previous.old[1]++;
      previous.new[1]++;
    } else moves.push({ old: [i, i + 1], new: [j, j + 1] });
  }
  return moves;
}

/** Map the review engine's whole-document effects onto the two full-page PDFs. */
export async function historyPdfDifferences(engine: string, { before, after, main, sourceDir }: HistoryPdfRequest): Promise<GitPdfComparison['differences']> {
  if (before.pdf === after.pdf) return [];
  const renderModule = (name: string) => pathToFileURL(path.join(engine, 'src/render', name)).href;
  const [{ Build }, { compareDocuments, changesOf }, { tokenGlyphs, mergeRects }] = await Promise.all([
    import(renderModule('locate.ts')) as Promise<typeof import('../../engine/src/render/locate.ts')>,
    import(renderModule('effects.ts')) as Promise<typeof import('../../engine/src/render/effects.ts')>,
    import(renderModule('pdfdiff.ts')) as Promise<typeof import('../../engine/src/render/pdfdiff.ts')>,
  ]);

  function areas(build: Build, boxes: { page: number; rect: Rect }[]): GitPdfPlace[] {
    const pages = new Map<number, Rect[]>();
    for (const { page, rect } of boxes) {
      if (!pages.has(page)) pages.set(page, []);
      pages.get(page)!.push(rect);
    }
    const result: GitPdfPlace[] = [];
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    for (const [page, pageBoxes] of pages) {
      const sheet = build.document.page(page), [x, y] = sheet.bounds;
      const rects = mergeRects(pageBoxes, sheet.words).map(([x0, y0, x1, y1]): Rect => [
        clamp((x0 - x) / sheet.width), clamp((y0 - y) / sheet.height),
        clamp((x1 - x) / sheet.width), clamp((y1 - y) / sheet.height),
      ]).filter(r => r[0] < r[2] && r[1] < r[3]);
      if (rects.length) result.push({ page, rects });
    }
    return result.sort((a, b) => a.page - b.page);
  }
  const wordAreas = (build: Build, words: Words, [start, end]: [number, number]) =>
    areas(build, words.tokens.slice(start, end).flatMap(token => tokenGlyphs(token).map(i => words.glyphs[i])));

  const old = new Build(before, main, sourceDir);
  let current: Build | undefined;
  try {
    current = new Build(after, main, sourceDir);
    const compared = compareDocuments(old, current), differences: GitPdfComparison['differences'] = [];
    const effects = changesOf(old, current, []).map(change => change.effect);
    for (const effect of [...effects, ...movedPassages(compared)]) {
      const places = effect.kind === 'paint'
        ? { before: areas(old, effect.before.map(p => ({ page: p.page, rect: p.clip }))), after: areas(current, effect.after.map(p => ({ page: p.page, rect: p.clip }))) }
        : { before: wordAreas(old, compared.old, effect.old), after: wordAreas(current, compared.new, effect.new) };
      if (places.before.length || places.after.length) differences.push(places);
    }
    return differences.sort((a, b) => {
      const left = a.after[0] ?? a.before[0], right = b.after[0] ?? b.before[0];
      return left.page - right.page || left.rects[0][1] - right.rects[0][1] || left.rects[0][0] - right.rects[0][0];
    });
  } finally { current?.close(); old.close(); }
}
