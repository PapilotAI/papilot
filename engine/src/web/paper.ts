import type { ChangeBlock, PageColumnLayout, Rect, Span, Strip } from "../types.ts";
import { partition } from "../core/rectangles.ts";

// A change block in the numbering of the changes view, for the full paper.
export interface PlacedChange {
  block: ChangeBlock;
  index: number;
}

// The full paper can show the changes when at least one strip knows where
// it starts on its page; a change whose strips do not follows the change
// before it.
export const placeable = (changes: PlacedChange[]) =>
  changes.some((c) => c.block.after.some((s) => s.top !== undefined));

export interface Cut {
  top: number;
  bottom: number;
  // Changes shown at this cut: the one whose new lines start here, and
  // changes without new lines of their own that follow it.
  shown: PlacedChange[];
  context: Rect[];
}

export interface ColumnTrack {
  /** PDF x-range owned by this column: [0, split] or [split, width]. */
  left: number;
  right: number;
  cuts: Cut[];
}

export type PageBand =
  | { kind: "full"; top: number; bottom: number; cuts: Cut[] }
  | {
      kind: "columns";
      top: number;
      bottom: number;
      split: number;
      columns: [ColumnTrack, ColumnTrack];
    };

// Infer spanning [top, bottom] bands (titles, abstracts, wide figures/tables,
// centered footers) from text line boxes when backend pageColumns metadata is
// absent (e.g. older stored rounds or synthetic test fixtures).
export function inferSpanning(
  boxes: readonly { rect: Rect; words: number }[],
  width: number,
  split = width / 2,
): Span[] {
  const gutter = (r: Rect) => r[0] < split + 4 && r[2] > split - 4;
  const inked: Span[] = boxes
    .filter((b) => gutter(b.rect))
    .map((b): Span => [b.rect[1], b.rect[3]])
    .sort((a, b) => a[0] - b[0]);
  if (!inked.length) return [];
  const prose = boxes.filter(
    (b) =>
      (b.rect[2] <= split || b.rect[0] >= split) &&
      b.words >= 5 &&
      b.rect[2] - b.rect[0] > width * 0.25,
  );
  const bands: Span[] = [];
  for (const [y0, y1] of inked) {
    const last = bands.at(-1);
    if (
      last &&
      (y0 <= last[1] ||
        !prose.some((l) => l.rect[1] >= last[1] - 1 && l.rect[3] <= y0 + 1))
    ) {
      last[1] = Math.max(last[1], y1);
    } else {
      bands.push([y0, y1]);
    }
  }
  return bands;
}

// The page of this PDF that shows a strip of the round's PDF. A round may
// compile only the changed chapters, so pages are matched by their labels,
// moving forward through the paper.
export function locator(count: number, labels: string[] | null) {
  let cursor = 0;
  return (strip: Strip) => {
    if (!labels) return strip.page - 1 < count ? strip.page - 1 : -1;
    for (const from of [cursor, 0]) {
      const found = labels.indexOf(strip.label, from);
      if (found >= 0) return (cursor = found);
    }
    return -1;
  };
}

function stripColumn(left: number, right: number, split: number): -1 | 0 | 1 {
  if (right <= split + 2) return 0;
  if (left >= split - 2) return 1;
  return -1;
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = spans
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Span[] = [];
  for (const [a, b] of sorted) {
    const prev = out.at(-1);
    if (prev && a <= prev[1] + 0.5) prev[1] = Math.max(prev[1], b);
    else out.push([a, b]);
  }
  return out;
}

// Resolve per-page column layouts from the rendered build onto the full PDF's
// 0-based page indices. Matching advances forward so duplicate page labels
// (e.g. ["1", "2", "1"]) map to distinct physical pages without colliding.
export function resolvePageColumns(
  count: number,
  labels: string[] | null,
  entries?: readonly PageColumnLayout[],
): Map<number, PageColumnLayout> {
  const map = new Map<number, PageColumnLayout>();
  if (!entries?.length) return map;
  if (!labels) {
    for (const entry of entries) {
      const idx = entry.page - 1;
      if (idx >= 0 && idx < count) map.set(idx, entry);
    }
    return map;
  }
  // When every entry's physical page already carries its exact label in the
  // full PDF (the common full-build case), map directly by physical index so
  // duplicate labels never shift onto earlier pages.
  const exactPhysical = entries.every((entry) => {
    const idx = entry.page - 1;
    return idx >= 0 && idx < count && labels[idx] === entry.label;
  });
  if (exactPhysical) {
    for (const entry of entries) map.set(entry.page - 1, entry);
    return map;
  }
  // Partial-chapter build: align entries forward through the full PDF's labels.
  let cursor = 0;
  for (const entry of entries) {
    let found = labels.indexOf(entry.label, cursor);
    if (found < 0) found = labels.indexOf(entry.label, 0);
    if (found >= 0) {
      map.set(found, entry);
      cursor = found + 1;
    }
  }
  return map;
}

export function paperPlan({
  count,
  labels,
  changes,
  width,
  height,
  pageColumns,
}: {
  count: number;
  labels: string[] | null;
  changes: PlacedChange[];
  width: number;
  height: number;
  pageColumns?: readonly PageColumnLayout[];
}) {
  type Footprint = {
    page: number;
    top: number;
    bottom: number;
    shown: PlacedChange[];
    regions: Rect[];
    column: -1 | 0 | 1;
  };
  const pages: Footprint[][] = Array.from({ length: count }, () => []),
    before: PlacedChange[] = [],
    find = locator(count, labels),
    resolvedColumns = resolvePageColumns(count, labels, pageColumns);
  const splitOf = (page: number) => resolvedColumns.get(page)?.split ?? width / 2;
  const maxColWidth = (page: number) => {
    const split = splitOf(page);
    return Math.max(split, width - split) + 4;
  };
  const fitsColumn = (change: PlacedChange, page: number) => {
    const limit = maxColWidth(page);
    return [...change.block.before, ...change.block.after].every(
      (s) => s.width <= limit,
    );
  };
  let last: Footprint | null = null;
  for (const change of changes) {
    const spots = change.block.after.map((strip) => ({
      strip,
      page: strip.top === undefined ? -1 : find(strip),
    }));
    if (!spots.length || spots.some((s) => s.page < 0)) {
      // No new lines here (a deletion), or none this PDF has: after the
      // previous change, or before the paper when it is the first.
      if (last) {
        last.shown.push(change);
        // A wide deletion attached to a column change cannot be squeezed into
        // half the page; promote the host footprint to full width.
        if (last.column >= 0 && !fitsColumn(change, last.page)) {
          last.column = -1;
        }
      } else {
        before.push(change);
      }
      continue;
    }
    for (const [k, { strip, page }] of spots.entries()) {
      const top = Math.max(0, strip.top!),
        bottom = Math.min(height, strip.top! + strip.height),
        left = strip.left ?? 0,
        right = left + strip.width,
        split = splitOf(page);
      let column = stripColumn(left, right, split);
      if (k === 0 && column >= 0 && !fitsColumn(change, page)) {
        column = -1;
      }
      const cut: Footprint = {
        page,
        top,
        bottom,
        shown: k ? [] : [change],
        regions: [[left, top, right, bottom]],
        column,
      };
      pages[page].push(cut);
      if (!k) last = cut;
    }
  }
  const buildCuts = (
    page: number,
    bandTop: number,
    bandBottom: number,
    xLeft: number,
    xRight: number,
    list: Footprint[],
    isColumnTrack: boolean,
  ): Cut[] => {
    const merged: Footprint[] = [];
    for (const raw of list.sort((a, b) => a.top - b.top)) {
      const top = Math.max(bandTop, raw.top),
        bottom = Math.min(bandBottom, raw.bottom);
      if (bottom < top) continue;
      const previous = merged.at(-1);
      if (previous && top <= previous.bottom) {
        previous.bottom = Math.max(previous.bottom, bottom);
        previous.shown.push(...raw.shown);
        previous.regions.push(...raw.regions);
      } else {
        merged.push({
          page,
          top,
          bottom,
          shown: [...raw.shown],
          regions: [...raw.regions],
          column: raw.column,
        });
      }
    }
    const result: Cut[] = [];
    const emit = (
      top: number,
      bottom: number,
      shown: PlacedChange[] = [],
      regions: Rect[] = [],
    ) => {
      if (bottom <= top && !shown.length) return;
      let context: Rect[];
      if (!regions.length) {
        context = bottom > top ? [[xLeft, top, xRight, bottom]] : [];
      } else if (isColumnTrack) {
        // Inside a dedicated column track, the change replaces its full column
        // band so no dangling empty outer-margin row renders beneath the card.
        context = [];
      } else {
        const mid = (xLeft + xRight) / 2;
        if (regions.every((r) => r[0] < mid && r[2] > mid)) {
          // Every merged region genuinely spans across the page center, so the
          // horizontal band is fully replaced without erasing opposite-column ink.
          context = [];
        } else {
          context = partition(
            [
              { page, rect: [xLeft, top, xRight, bottom] as Rect, value: false },
              ...regions.map((rect) => ({ page, rect, value: true })),
            ],
            (values) => (values.includes(true) ? undefined : false),
          ).map((tile) => tile.rect);
        }
      }
      result.push({
        top,
        bottom,
        shown: shown.sort((a, b) => a.index - b.index),
        context,
      });
    };
    let cursor = bandTop;
    for (const cut of merged) {
      emit(cursor, cut.top);
      emit(cut.top, cut.bottom, cut.shown, cut.regions);
      cursor = cut.bottom;
    }
    emit(cursor, bandBottom);
    return result;
  };
  return {
    before,
    pages: pages.map((footprints, page): PageBand[] => {
      const hasColumn = footprints.some((f) => f.column >= 0);
      if (!hasColumn) {
        return [
          {
            kind: "full",
            top: 0,
            bottom: height,
            cuts: buildCuts(page, 0, height, 0, width, footprints, false),
          },
        ];
      }
      const layout = resolvedColumns.get(page),
        split = layout?.split ?? width / 2;
      let colFootprints = footprints.filter((f) => f.column >= 0);
      const fullFootprints = footprints.filter((f) => f.column < 0);
      const rawSpans: Span[] = [
        ...(layout?.spanning ?? []).map(
          ([a, b]): Span => [Math.max(0, a), Math.min(height, b)],
        ),
        ...fullFootprints.map((f): Span => [f.top, f.bottom]),
      ];
      // Iterate to a fixed point so promoting a column footprint that expands
      // a full-width barrier also promotes any newly overlapped column footprints.
      let fullSpans = mergeSpans(rawSpans);
      let changed = true;
      while (changed) {
        changed = false;
        const nextSpans: Span[] = [];
        for (let [a, b] of fullSpans) {
          const nextCol: Footprint[] = [];
          for (const fp of colFootprints) {
            const overlap = Math.min(b, fp.bottom) - Math.max(a, fp.top);
            if (overlap <= 0) {
              nextCol.push(fp);
              continue;
            }
            if (overlap <= 3 && fp.top >= a && fp.bottom > b) {
              b = Math.min(b, fp.top);
              nextCol.push(fp);
            } else if (overlap <= 3 && fp.bottom <= b && fp.top < a) {
              a = Math.max(a, fp.bottom);
              nextCol.push(fp);
            } else {
              fullFootprints.push({ ...fp, column: -1 });
              a = Math.min(a, fp.top);
              b = Math.max(b, fp.bottom);
              changed = true;
            }
          }
          colFootprints = nextCol;
          if (b > a) nextSpans.push([a, b]);
        }
        fullSpans = mergeSpans(nextSpans);
      }
      if (!colFootprints.length) {
        return [
          {
            kind: "full",
            top: 0,
            bottom: height,
            cuts: buildCuts(page, 0, height, 0, width, fullFootprints, false),
          },
        ];
      }
      // Absorb empty top/bottom margins outside column footprints into adjacent
      // spanning barriers so headers/footers don't create empty column bands.
      if (
        fullSpans.length &&
        fullSpans[0][0] > 0 &&
        !colFootprints.some((f) => f.top < fullSpans[0][0])
      ) {
        fullSpans[0][0] = 0;
      }
      const tail = fullSpans.at(-1);
      if (
        tail &&
        tail[1] < height &&
        !colFootprints.some((f) => f.bottom > tail[1])
      ) {
        tail[1] = height;
      }
      // Partition [0, height] into alternating full-width and two-column zones,
      // keeping zones without column changes as full-width bands.
      const zones: { kind: "full" | "columns"; top: number; bottom: number }[] =
        [];
      const pushZone = (
        kind: "full" | "columns",
        top: number,
        bottom: number,
      ) => {
        if (bottom <= top) return;
        const prev = zones.at(-1);
        if (prev && prev.kind === "full" && kind === "full") {
          prev.bottom = bottom;
        } else {
          zones.push({ kind, top, bottom });
        }
      };
      let cursor = 0;
      for (const [a, b] of fullSpans) {
        if (a > cursor) {
          const hasCol = colFootprints.some(
            (f) => f.bottom > cursor && f.top < a,
          );
          pushZone(hasCol ? "columns" : "full", cursor, a);
        }
        pushZone("full", a, b);
        cursor = b;
      }
      if (cursor < height) {
        const hasCol = colFootprints.some(
          (f) => f.bottom > cursor && f.top < height,
        );
        pushZone(hasCol ? "columns" : "full", cursor, height);
      }
      return zones.map((zone): PageBand => {
        if (zone.kind === "full") {
          const inside = fullFootprints.filter(
            (f) => f.bottom > zone.top && f.top < zone.bottom,
          );
          return {
            kind: "full",
            top: zone.top,
            bottom: zone.bottom,
            cuts: buildCuts(
              page,
              zone.top,
              zone.bottom,
              0,
              width,
              inside,
              false,
            ),
          };
        }
        const leftItems = colFootprints.filter(
          (f) => f.column === 0 && f.bottom > zone.top && f.top < zone.bottom,
        );
        const rightItems = colFootprints.filter(
          (f) => f.column === 1 && f.bottom > zone.top && f.top < zone.bottom,
        );
        return {
          kind: "columns",
          top: zone.top,
          bottom: zone.bottom,
          split,
          columns: [
            {
              left: 0,
              right: split,
              cuts: buildCuts(
                page,
                zone.top,
                zone.bottom,
                0,
                split,
                leftItems,
                true,
              ),
            },
            {
              left: split,
              right: width,
              cuts: buildCuts(
                page,
                zone.top,
                zone.bottom,
                split,
                width,
                rightItems,
                true,
              ),
            },
          ],
        };
      });
    }),
  };
}

// Both versions side by side (ComparePages).

// The lines a crop shows, within it: its words' box, a little wider, or the
// whole crop when it has no words, such as a figure.
export function scope(strip: Strip): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const line of strip.text ?? []) for (const { rect } of line.chars) {
    x0 = Math.min(x0, rect[0]); y0 = Math.min(y0, rect[1]); x1 = Math.max(x1, rect[2]); y1 = Math.max(y1, rect[3]);
  }
  if (!(x1 > x0 && y1 > y0)) return [0, 0, strip.width, strip.height];
  return [Math.max(0, x0 - 3), Math.max(0, y0 - 2), Math.min(strip.width, x1 + 3), Math.min(strip.height, y1 + 2)];
}

// Old and new pages, paired by what they say, as Draftable's comparison
// export does. Each page is its words; two pages score the share of words
// they have in common, and a global alignment (Needleman–Wunsch) pairs them
// in order, so that text that only moved down a little keeps its pages
// paired, and a page one version alone has (null on the other side) is left
// beside a blank page, where the versions part.
export type PagePair = [number | null, number | null];
const GAP = 0.4;
function bag(words: string[]) {
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return { counts, size: words.length };
}
export function alignPages(before: string[][], after: string[][]): PagePair[] {
  const old = before.map(bag), next = after.map(bag), n = old.length, m = next.length;
  // Pages a long way off the diagonal never pair: the search keeps to a band
  // around it, wide enough for the difference in length and a margin, so a
  // long thesis aligns in time linear in its length.
  const band = Math.abs(n - m) + 24, near = (i: number, j: number) => Math.abs(i * Math.max(1, m) - j * Math.max(1, n)) <= band * Math.max(n, m, 1);
  const likes = new Map<number, number>();
  const like = (i: number, j: number) => {
    const key = i * (m + 1) + j, known = likes.get(key);
    if (known !== undefined) return known;
    const a = old[i], b = next[j];
    let shared = 0;
    if (a.size && b.size) for (const [word, count] of a.counts) shared += Math.min(count, b.counts.get(word) ?? 0);
    const value = !a.size && !b.size ? 1 : (2 * shared) / (a.size + b.size);
    likes.set(key, value);
    return value;
  };
  const score = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(-Infinity));
  score[0][0] = 0;
  for (let i = 0; i <= n; i++)
    for (let j = 0; j <= m; j++) {
      if (!i && !j) continue;
      if (!near(i, j) && i && j) continue;
      score[i][j] = Math.max(
        i && j ? score[i - 1][j - 1] + like(i - 1, j - 1) : -Infinity,
        i ? score[i - 1][j] - GAP : -Infinity,
        j ? score[i][j - 1] - GAP : -Infinity,
      );
    }
  const rows: PagePair[] = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && score[i][j] === score[i - 1][j - 1] + like(i - 1, j - 1)) rows.push([--i, --j]);
    else if (i > 0 && (j === 0 || score[i][j] === score[i - 1][j] - GAP)) rows.push([--i, null]);
    else rows.push([null, --j]);
  }
  return rows.reverse();
}

// The nearest place in a row of pages, as shares of their height, for a short
// bar that keeps clear of the row's other bars (`taken`, from either page)
// and of their numbers above them: below `from` while there is room,
// otherwise above it.
export const BAR_HEIGHT = 0.02, BAR_SPACING = 0.025;
export function freeSlot(taken: { top: number; bottom: number }[], from: number) {
  const fits = (top: number) => taken.every((extent) => top + BAR_HEIGHT + BAR_SPACING <= extent.top || top >= extent.bottom + BAR_SPACING);
  for (let top = Math.max(BAR_SPACING, from); top + BAR_HEIGHT <= 1; top += 0.005) if (fits(top)) return top;
  for (let top = Math.min(from, 1 - BAR_HEIGHT); top >= BAR_SPACING; top -= 0.005) if (fits(top)) return top;
  return Math.min(Math.max(from, BAR_SPACING), 1 - BAR_HEIGHT);
}
