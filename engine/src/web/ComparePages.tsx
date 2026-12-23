import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { Strip } from "../types.ts";
import { t } from "./i18n.ts";
import { CMapData } from "./FullPaper.tsx";
import { alignPages, BAR_HEIGHT, BAR_SPACING, freeSlot, locator, scope, type PagePair, type PlacedChange } from "./paper.ts";
import { fullPaperReader } from "./full-paper-reader.ts";

const INDEX_CONCURRENCY = 4;

// Both versions of the paper, whole, side by side: the old version's pages
// on the left and the new version's on the right, paired page by page, with
// a blank page where one version has pages the other has not. Each change is
// marked where it prints, removed words red on the left page and added words
// green on the right, by laying the change's own comparison crops over the
// pages, and the change being reviewed shaded over exactly its lines. Nothing
// cuts through a page: a column between the two has a bar level with each
// change, with its number; a click there, or on the change on either page,
// selects it and opens its decisions.
// Each page has its own size: an appendix may be landscape.
interface Doc { pdf: PDFDocumentProxy; width: number; height: number; labels: string[] | null; words: (string[] | null)[]; sizes: { width: number; height: number }[] }
type Side = "before" | "after";
// A change's crops on one page, in PDF points.
interface Placed { index: number; strip: Strip; page: number }

// Open a version's PDF: its page sizes and labels, without extracting any
// page's words. The words are indexed in the background, in priority order,
// so the first paint of the pages is not blocked by full-page text extraction.
async function open(url: string, tasks: ReturnType<typeof pdfjs.getDocument>[], resource?: (url: string) => Promise<string>): Promise<Doc> {
  const task = pdfjs.getDocument({ url: resource ? await resource(url) : url, enableXfa: false, BinaryDataFactory: CMapData });
  tasks.push(task);
  const pdf = await task.promise, first = (await pdf.getPage(1)).getViewport({ scale: 1 });
  const labels = await pdf.getPageLabels().catch(() => null);
  // Page sizes need no text extraction, so they are taken at once.
  const sizes: { width: number; height: number }[] = new Array(pdf.numPages);
  await Promise.all(Array.from({ length: pdf.numPages }, async (_, index) => {
    const page = await pdf.getPage(index + 1), { width, height } = page.getViewport({ scale: 1 });
    sizes[index] = { width, height };
  }));
  return { pdf, width: first.width, height: first.height, labels, sizes, words: new Array(pdf.numPages).fill(null) };
}

// Extract one page's words.
async function indexPage(doc: Doc, index: number): Promise<void> {
  const page = await doc.pdf.getPage(index + 1);
  const content = await page.getTextContent();
  doc.words[index] = content.items.flatMap((item) => "str" in item ? item.str.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [] : []);
}

// The pages whose words a version's change strips sit on, then the rest, in
// ascending order. Those strips' words are needed first so a modification's
// text is ready as soon as it is shown.
function indexOrder(doc: Doc, changes: PlacedChange[], side: Side): number[] {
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

// Index each version's page words in the background: priority pages first,
// then the rest, in bounded batches. `onProgress` bumps the view so the
// pairing recomputes as words arrive (progressive pairing).
async function indexDoc(doc: Doc, changes: PlacedChange[], side: Side, onProgress: () => void): Promise<void> {
  const order = indexOrder(doc, changes, side);
  for (let start = 0; start < order.length; start += INDEX_CONCURRENCY) {
    const batch = order.slice(start, start + INDEX_CONCURRENCY);
    await Promise.all(batch.map(async (index) => {
      await indexPage(doc, index);
      onProgress();
    }));
  }
}

function place(doc: Doc, changes: PlacedChange[], side: Side): Placed[] {
  const find = locator(doc.pdf.numPages, doc.labels), placed: Placed[] = [];
  for (const { block, index } of changes) {
    // An unchanged passage that only moved or reflowed has nothing to mark.
    if (block.identical) continue;
    for (const strip of block[side]) {
      if (strip.top === undefined) continue;
      const page = find(strip);
      if (page >= 0) placed.push({ index, strip, page });
    }
  }
  return placed;
}

type Extent = { page: number; top: number; bottom: number };
// The span of a change's bar in the row pairing old page b with new page a,
// or null when its bar is in another row: one bar per change, in the row of
// its new lines, or of its old ones for a deletion, covering its lines on
// both pages of that row.
function barSpan(index: number, b: number | null, a: number | null, oldLines: Map<number, Extent>, newLines: Map<number, Extent>) {
  const left = oldLines.get(index), right = newLines.get(index),
    l = left && left.page === b ? left : null, r = right && right.page === a ? right : null;
  if (right ? !r : !l) return null;
  return { top: Math.min(l?.top ?? 1, r?.top ?? 1), bottom: Math.max(l?.bottom ?? 0, r?.bottom ?? 0) };
}

// Where each change prints on both versions' pages, and its bar's extent.
function layout(docs: { before: Doc; after: Doc }, changes: PlacedChange[], pairs: PagePair[]) {
  const old = place(docs.before, changes, "before"), next = place(docs.after, changes, "after");
  // Each change's lines on a page, as a share of the page's height: where
  // its bar in the middle column runs.
  const extents = (list: Placed[], doc: Doc) => {
    const found = new Map<number, { page: number; top: number; bottom: number }>();
    for (const { index, strip, page } of list) {
      const height = doc.sizes[page].height, [, y0, , y1] = scope(strip), top = (strip.top! + y0) / height, bottom = (strip.top! + y1) / height, extent = found.get(index);
      if (!extent) found.set(index, { page, top, bottom });
      else if (extent.page === page) { extent.top = Math.min(extent.top, top); extent.bottom = Math.max(extent.bottom, bottom); }
    }
    return found;
  };
  const oldLines = extents(old, docs.before), newLines = extents(next, docs.after);
  // A change with nothing to mark on the pages, such as an edit that prints
  // the same, still has its bar: just below the change before it, as the
  // full paper shows it after that change, or at the top of the first page.
  let previous: { page: number; top: number; bottom: number; lines: typeof newLines } | null = null;
  for (const { index } of changes) {
    const placedLines = newLines.get(index) ? newLines : oldLines.get(index) ? oldLines : null;
    if (placedLines) { const extent = placedLines.get(index)!; previous = { page: extent.page, top: extent.top, bottom: extent.bottom, lines: placedLines }; continue; }
    const lines: typeof newLines = previous?.lines ?? newLines, page: number = previous?.page ?? 0,
      // The bars the column draws in this page's row, as it draws them.
      [b, a] = pairs.find(([b, a]) => (lines === oldLines ? b : a) === page) ?? (lines === oldLines ? [page, null] : [null, page]),
      taken = [...new Set([...oldLines.keys(), ...newLines.keys()])].flatMap((other) => barSpan(other, b, a, oldLines, newLines) ?? []),
      top = freeSlot(taken, previous ? previous.bottom + BAR_SPACING : 0.03), bottom = top + BAR_HEIGHT;
    lines.set(index, { page, top, bottom });
    previous = { page, top, bottom, lines };
  }
  return { old, next, oldLines, newLines };
}

// Style helper mirroring PdfStrip's non-detailed preview for a strip's text
// line, so the modification's body text shows in the compare mark.
function stripLineStyle(line: { rect: [number, number, number, number] }, image: Strip): { left: string; top: string; fontSize: string } {
  const [x0, y0, , y1] = line.rect, height = Math.max(y1 - y0, 0.1);
  return {
    left: `${(100 * x0) / image.width}%`,
    top: `${(100 * y0) / image.height}%`,
    fontSize: `${(100 * height) / image.width}cqw`,
  };
}

export function ComparePages({ active, restorePlace = true, before, after, resource, files, changes, current, states, controls, onSelect, onDeselected, scrollRoot, readingPlace, onReady, onUnavailable }: {
  /** False while the full paper is shown: both PDFs stay loaded, their pages
   *  are not rendered. */
  active: boolean;
  /** False when the review opens at a change rather than where it was read. */
  restorePlace?: boolean;
  before: string;
  after: string;
  /** A host's own way to load the PDFs, as for the full paper. */
  resource?: (url: string) => Promise<string>;
  /** Where the changes' comparison crops are. */
  files: string;
  changes: PlacedChange[];
  current: number;
  /** Each change's decision state, for its marks. */
  states: (index: number) => string;
  /** The decisions of the change being reviewed. */
  controls: (index: number) => ReactNode;
  onSelect: (index: number) => void;
  /** Whether no change is selected, so that shortcuts decide nothing. */
  onDeselected?: (deselected: boolean) => void;
  scrollRoot: RefObject<HTMLElement | null>;
  /** Where the reading place is kept. */
  readingPlace: string;
  /** The pages exist; `restored` when the reading place was restored. */
  onReady: (restored: boolean) => void;
  onUnavailable: () => void;
}) {
  const [docs, setDocs] = useState<{ before: Doc; after: Doc } | null>(null), [error, setError] = useState(""),
    ready = useRef(onReady), unavailable = useRef(onUnavailable), box = useRef<HTMLDivElement>(null);
  ready.current = onReady; unavailable.current = onUnavailable;
  // The change whose decisions are open. A click on its bar again, a click
  // elsewhere or Escape deselects it: its shade and decisions go until a
  // change is selected again, by a click or by moving through the review.
  const [panel, setPanel] = useState<number | null>(null), [deselected, setDeselected] = useState(false);
  // Moving on, by the keyboard or after a decision, keeps the decisions open
  // for the next change when they were open.
  useEffect(() => { setDeselected(false); setPanel((open) => open === null ? null : current); }, [current]);
  const deselect = () => { setPanel(null); setDeselected(true); };
  const told = useRef(onDeselected); told.current = onDeselected;
  useEffect(() => { told.current?.(active && deselected); }, [active, deselected]);
  useEffect(() => () => told.current?.(false), []);
  useEffect(() => {
    const shown = deselected ? -1 : current;
    if (shown < 0 || !active) return;
    // Only a click on the pages away from any change deselects: the bar,
    // the change map and dialogs keep the change.
    const outside = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (box.current?.contains(target) && !target?.closest(".compare-panel, .compare-bar, .compare-mark")) deselect();
    };
    // Escape first closes what is open over the review: a dialog, the help
    // or a comment being written.
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open], .help-backdrop, .composer")) deselect();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [deselected, active, current]);
  // Pairing is confirmed only once every page of both versions has been
  // indexed; until then the placement of marks/bars is not trustworthy, so
  // review operations (selecting a change) are forbidden.
  const complete = Boolean(docs && docs.before.words.every((words) => words !== null) && docs.after.words.every((words) => words !== null));
  const shown = deselected ? -1 : current;
  const choose = (index: number) => { if (!complete) return; onSelect(index); setDeselected(false); setPanel(index); };
  // Nothing loads until the view is shown: a review that stays stacked never
  // compiles or opens the old version.
  const [wanted, setWanted] = useState(active);
  useEffect(() => { if (active) setWanted(true); }, [active]);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const tasks: ReturnType<typeof pdfjs.getDocument>[] = [];
    setDocs(null); setError("");
    Promise.all([open(before, tasks, resource), open(after, tasks, resource)]).then(
      ([old, next]) => { if (live) setDocs({ before: old, after: next }); },
      (failure: Error) => { if (!live) return; setError(failure.message); unavailable.current(); },
    );
    return () => { live = false; tasks.forEach((task) => void task.destroy()); };
  }, [before, after, resource, wanted]);
  // Index the words in the background, in priority order with bounded
  // concurrency, so the pages can paint before the index is complete.
  useEffect(() => {
    if (!docs) return;
    let live = true;
    const beforeDoc = docs.before, afterDoc = docs.after;
    void indexDoc(beforeDoc, changes, "before", () => live && setDocs((prev) => (prev ? { ...prev } : prev)));
    void indexDoc(afterDoc, changes, "after", () => live && setDocs((prev) => (prev ? { ...prev } : prev)));
    return () => { live = false; };
  }, [docs, changes]);
  useEffect(() => { if (docs && active) return paint(box.current!, docs, scrollRoot.current); }, [docs, scrollRoot, active]);
  // The workspace's page, outline, zoom and find controls read the new
  // version's pages, as in the full paper; fit to width fits both versions.
  useLayoutEffect(() => {
    if (!docs || !active) return;
    const reader = fullPaperReader(box.current!, scrollRoot.current!, docs.after.pdf, readingPlace, restorePlace);
    ready.current(reader.restored);
    return () => reader.dispose();
  }, [docs, readingPlace, scrollRoot, active, restorePlace]);
  // The pages are paired once per pair of PDFs, and the changes placed once
  // per round: a click re-renders the view without either. Pages whose words
  // are not indexed yet count as empty, so the pairing is recomputed (and
  // refined) as the index progresses.
  const wordsOf = (doc: Doc) => doc.words.map((words) => words ?? []);
  const pairs = useMemo(() => docs && alignPages(wordsOf(docs.before), wordsOf(docs.after)), [docs]);
  const marks = useMemo(() => docs && pairs && layout(docs, changes, pairs), [docs, changes, pairs]);
  // Provisional pairing (page i with page i) lets the page grid paint before
  // the real pairing is confirmed.
  const provisionalPairs: PagePair[] | null = docs
    ? Array.from({ length: Math.max(docs.before.sizes.length, docs.after.sizes.length) }, (_, i) => [i < docs.before.sizes.length ? i : null, i < docs.after.sizes.length ? i : null])
    : null;
  const effectivePairs = pairs ?? provisionalPairs;
  if (!active) return null;
  if (error) return <p className="empty" role="alert">{error}</p>;
  // Not the full paper's loading status: the review stays shown meanwhile.
  if (!docs) return <div className="compare-status" role="status"><div className="pulse" /><span>{t("Opening both versions…")}</span></div>;
  if (!effectivePairs) return <div className="compare-status" role="status"><div className="pulse" /><span>{t("Opening both versions…")}</span></div>;
  const { old, next, oldLines, newLines } = marks ?? { old: [] as Placed[], next: [] as Placed[], oldLines: new Map<number, Extent>(), newLines: new Map<number, Extent>() };
  const rows = effectivePairs;
  const page = (side: Side, doc: Doc, number: number | null, placed: Placed[]) => {
    if (number === null) return <div className="compare-page compare-blank" style={{ aspectRatio: `${doc.width} / ${doc.height}` }} aria-hidden="true" />;
    const { width, height } = doc.sizes[number];
    return (
      <div className="compare-page" data-side={side} data-page={number} style={{ aspectRatio: `${width} / ${height}` }}
        data-reader-page={side === "after" ? number : undefined} data-pdf-width={width} data-pdf-height={height}
        aria-label={`${side === "before" ? t("Before") : t("After")} · ${t("p. {pages}", { pages: doc.labels?.[number] ?? String(number + 1) })}`}>
        {side === "after" && (
          // The whole page, for the reader's place and the find marks.
          <div className="paper-slice compare-reading" data-left={0} data-right={width} data-top={0} data-bottom={height}
            data-pdf-top={0} data-pdf-bottom={height} data-reading-anchor={`${number}:0`} />
        )}
        {placed.filter((item) => item.page === number).map(({ index, strip }) => (
          <div key={`${index}:${strip.page}:${strip.top}:${strip.src}`} className={`compare-mark${index === shown ? " current" : ""}`} data-state={states(index)} data-side={side}
            style={{
              left: `${((strip.left ?? 0) / width) * 100}%`, top: `${(strip.top! / height) * 100}%`,
              width: `${(strip.width / width) * 100}%`, height: `${(strip.height / height) * 100}%`,
            }}
            onClick={() => choose(index)}>
            {strip.src && <img src={files + strip.src} alt="" draggable={false} />}
            {strip.text?.length ? (
              <div className="pdf-text compare-strip-text" aria-hidden="true">
                {strip.text.map((line, i) => {
                  const chars = line.chars ?? [];
                  const xs = chars.map((c) => c.rect);
                  const x0 = xs.length ? Math.min(...xs.map((r) => r[0])) : 0;
                  const y0 = xs.length ? Math.min(...xs.map((r) => r[1])) : 0;
                  const x1 = xs.length ? Math.max(...xs.map((r) => r[2])) : strip.width;
                  const y1 = xs.length ? Math.max(...xs.map((r) => r[3])) : strip.height;
                  const rect: [number, number, number, number] = [x0, y0, x1, y1];
                  const style = stripLineStyle({ rect }, strip);
                  return <span key={i} className="pdf-line-preview compare-strip-line" style={style}>{line.text}</span>;
                })}
              </div>
            ) : null}
            {(() => {
              // A light shade over exactly the change's lines.
              const [x0, y0, x1, y1] = scope(strip);
              return <div className="compare-shade" style={{
                left: `${(x0 / strip.width) * 100}%`, top: `${(y0 / strip.height) * 100}%`,
                width: `${((x1 - x0) / strip.width) * 100}%`, height: `${((y1 - y0) / strip.height) * 100}%`,
              }} />;
            })()}
          </div>
        ))}
      </div>
    );
  };
  // The middle column: a bar level with each change's lines, with its number
  // above. A click on it opens the change's decisions under the bar, in the
  // column, so nothing covers the pages.
  const gutter = (b: number | null, a: number | null) => (
    <div className="compare-gutter">
      {changes.flatMap(({ index }) => {
        const span = barSpan(index, b, a, oldLines, newLines);
        if (!span) return [];
        const { top, bottom } = span,
          open = panel === index && index === shown;
        return [
          <div key={index} className={`compare-spot${index === shown ? " current" : ""}`} data-stop={index} data-state={states(index)}
            style={{ top: `${top * 100}%`, height: `${(bottom - top) * 100}%` }}>
            <button type="button" className="compare-bar" aria-label={t("Change {n}", { n: index + 1 })} aria-current={index === shown || undefined}
              aria-expanded={open} onClick={() => open ? deselect() : choose(index)}>
              <span className="compare-index">{index + 1}</span>
            </button>
            {open && <div className="compare-panel">{controls(index)}</div>}
          </div>,
        ];
      })}
    </div>
  );
  return (
    <div className="compare" ref={box}>
      {!complete && (
        <div className="compare-status" role="status" style={{ position: "absolute", top: 0, left: 0, right: 0, zIndex: 10 }}>
          <div className="pulse" /><span>{t("Pairing pages…")}</span>
        </div>
      )}
      {rows.map(([b, a], i) => (
        <div className="compare-row" key={`${b}:${a}:${i}`}>
          {page("before", docs.before, b, old)}
          {marks ? gutter(b, a) : <div className="compare-gutter" />}
          {page("after", docs.after, a, next)}
        </div>
      ))}
    </div>
  );
}

// Paints each page while it is within about a screen of the viewport, and
// frees its canvas further away, so a long thesis scrolls like a short paper.
function paint(container: HTMLElement, docs: { before: Doc; after: Doc }, root: HTMLElement | null) {
  const alive = new Map<HTMLElement, { canvas?: HTMLCanvasElement; task?: RenderTask }>();
  let stopped = false;
  const release = (element: HTMLElement) => {
    const entry = alive.get(element);
    alive.delete(element);
    entry?.task?.cancel();
    // A canvas painted before a resize is freed too, though its entry went.
    element.querySelectorAll<HTMLCanvasElement>(":scope > canvas").forEach((canvas) => { canvas.remove(); canvas.width = canvas.height = 0; });
  };
  const draw = async (element: HTMLElement) => {
    const entry: { canvas?: HTMLCanvasElement; task?: RenderTask } = {};
    alive.set(element, entry);
    try {
      const doc = element.dataset.side === "before" ? docs.before : docs.after,
        page = await doc.pdf.getPage(Number(element.dataset.page) + 1);
      if (stopped || alive.get(element) !== entry) return;
      const scale = (element.clientWidth * Math.min(window.devicePixelRatio || 1, 3)) / page.getViewport({ scale: 1 }).width,
        viewport = page.getViewport({ scale }), canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      entry.task = page.render({ canvas, viewport });
      await entry.task.promise;
      if (stopped || alive.get(element) !== entry) { canvas.width = canvas.height = 0; return; }
      element.querySelectorAll(":scope > canvas").forEach((old) => old.remove());
      entry.canvas = canvas;
      element.prepend(canvas);
    } catch (failure) {
      if (!stopped && (failure as Error)?.name !== "RenderingCancelledException") console.error(failure);
      if (alive.get(element) === entry) alive.delete(element);
    }
  };
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const element = entry.target as HTMLElement;
      if (entry.isIntersecting) { if (!alive.has(element)) void draw(element); }
      else release(element);
    }
  }, { root, rootMargin: "1000px 0px" });
  const pages = () => container.querySelectorAll<HTMLElement>(".compare-page:not(.compare-blank)");
  pages().forEach((element) => observer.observe(element));
  // A wider column needs sharper pages.
  let width = container.clientWidth;
  const resized = new ResizeObserver(() => {
    if (Math.abs(container.clientWidth - width) < 1) return;
    width = container.clientWidth;
    for (const element of [...alive.keys()]) { alive.get(element)?.task?.cancel(); alive.delete(element); }
    pages().forEach((element) => { observer.unobserve(element); observer.observe(element); });
  });
  resized.observe(container);
  return () => {
    stopped = true;
    observer.disconnect(); resized.disconnect();
    for (const element of [...alive.keys()]) release(element);
  };
}
