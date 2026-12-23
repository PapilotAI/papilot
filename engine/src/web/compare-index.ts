import type { Strip } from "../types.ts";
import { locator, type PlacedChange } from "./paper.ts";

// How many pages' words are extracted at once: enough to keep the
// extraction busy, few enough that the pages already indexed can be paired
// and painted before the next batch is asked for.
export const INDEX_CONCURRENCY = 4;

// The part of a PDF's document the index reads: the page count, the labels
// that place a strip on its page, and the words extracted so far.
export interface IndexableDoc {
  pdf: { numPages: number; getPage(page: number): Promise<{ getTextContent(): Promise<{ items: unknown[] }> }> };
  labels: string[] | null;
  words: (string[] | null)[];
}

export type IndexSide = "before" | "after";

// The pages whose words a version's change strips sit on, then the rest, in
// ascending order. Those strips' words are needed first so a modification's
// text is ready as soon as it is shown.
export function indexOrder(doc: { pdf: Pick<IndexableDoc["pdf"], "numPages">; labels: string[] | null }, changes: PlacedChange[], side: IndexSide): number[] {
  const find = locator(doc.pdf.numPages, doc.labels);
  const priority = new Set<number>();
  for (const { block } of changes) {
    if (block.identical) continue;
    for (const strip of block[side]) {
      if (strip.top === undefined) continue;
      const page = find(strip);
      if (page >= 0) priority.add(page);
    }
  }
  return [...priority].sort((a, b) => a - b).concat(Array.from({ length: doc.pdf.numPages }, (_, i) => i).filter((i) => !priority.has(i)));
}

// The words of a page, lowercased: what pairing compares between versions.
export function wordsOfPage(items: unknown[]): string[] {
  return items.flatMap((item) => "str" in (item as { str?: unknown }) && typeof (item as { str: unknown }).str === "string"
    ? (item as { str: string }).str.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
    : []);
}

// Extract one page's words into the index, so its pairing can be recomputed
// while the rest of the document is still being indexed (progressive
// pairing). A page whose text cannot be extracted counts as an empty page so
// pairing still finishes instead of staying provisional forever.
async function indexPage(doc: IndexableDoc, index: number): Promise<void> {
  try {
    const page = await doc.pdf.getPage(index + 1);
    doc.words[index] = wordsOfPage((await page.getTextContent()).items);
  } catch (failure) {
    doc.words[index] = [];
    console.error(failure);
  }
}

// Index each version's page words in the background: priority pages first,
// then the rest, in bounded batches. `onProgress` reports the page just
// indexed so the view can recompute the pairing as words arrive (progressive
// pairing). Pages already in the index are skipped, so the same version's
// index is reused rather than extracted again when the changes list is
// replaced.
export async function indexDoc(doc: IndexableDoc, changes: PlacedChange[], side: IndexSide, onProgress: (index: number) => void): Promise<void> {
  const order = indexOrder(doc, changes, side);
  for (let start = 0; start < order.length; start += INDEX_CONCURRENCY) {
    const batch = order.slice(start, start + INDEX_CONCURRENCY);
    await Promise.all(batch.map(async (index) => {
      if (doc.words[index] === null) await indexPage(doc, index);
      onProgress(index);
    }));
    // Let the first paint land between the batches before the next priority
    // page is extracted.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

// Pairing is confirmed only once every page of both versions has been
// indexed. A version's index is fixed-size, so the render checks its own
// snapshot of the index rather than the live array the background index
// fills in.
export const pairingConfirmed = (before: readonly boolean[], after: readonly boolean[]) =>
  before.length > 0 && after.length > 0 && before.every(Boolean) && after.every(Boolean);

// The page whose words an index pass reports next, for the view's snapshot:
// a page whose words were already extracted is not reported, so an index
// pass that reuses the index built for the same version causes no render.
export function nextSnapshot(seen: readonly boolean[], words: readonly (string[] | null)[], index: number): boolean[] | null {
  if (seen[index] || words[index] === null) return null;
  const next = seen.slice();
  next[index] = true;
  return next;
}

// A change strip's body text in the compare mark: the line's place within
// the strip and its size as a fraction of the strip's width, the same cqw
// units PdfStrip uses so the compare mark (which must be a container) sizes
// the text like the strip it mirrors.
export function stripLineStyle(line: { rect: [number, number, number, number] }, image: Pick<Strip, "width" | "height">): { left: string; top: string; fontSize: string } {
  const [x0, y0, , y1] = line.rect, height = Math.max(y1 - y0, 0.1);
  return {
    left: `${(100 * x0) / image.width}%`,
    top: `${(100 * y0) / image.height}%`,
    fontSize: `${(100 * height) / image.width}cqw`,
  };
}
