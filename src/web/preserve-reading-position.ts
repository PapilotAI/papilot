import { viewOf } from './owner-window.ts';

type CaretDocument = Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null; caretRangeFromPoint?: (x: number, y: number) => Range | null };

// Firefox and current Chrome have the standard call, Safari the older one.
function caretAt(doc: CaretDocument, x: number, y: number): { node: Node; offset: number } | null {
  if (doc.caretPositionFromPoint) { const caret = doc.caretPositionFromPoint(x, y); return caret && { node: caret.offsetNode, offset: caret.offset }; }
  const range = doc.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

const boxOf = (range: Range) => range.getClientRects()[0] ?? null;

/** Keeps the line being read in place while the chat's width changes. Text
 *  wraps anew at every width, so the anchor is a character, not an element. */
export class ReadingPosition {
  private anchor: { range: Range; top: number } | null = null;
  private restored: number | null = null;

  forget() { this.anchor = null; this.restored = null; }

  /** Remembers the first whole line in view. Uses the document the chat is
   *  shown in, which may be a pop-out window's. */
  capture(scroller: HTMLElement, thread: HTMLElement) {
    // The scroll a restore causes keeps its anchor, or a long drag would drift.
    if (this.anchor && this.restored !== null && Math.abs(scroller.scrollTop - this.restored) < 1) return;
    this.forget();
    if (!scroller.clientHeight) return;
    const doc = thread.ownerDocument, view = scroller.getBoundingClientRect(), column = thread.getBoundingClientRect();
    // Replies start at the left edge; the author's own messages sit at the right.
    const columns = [column.left + 6, column.left + column.width / 2, column.right - 24];
    for (let y = view.top + 4; y < view.top + view.height * 0.6; y += 8) {
      for (const x of columns) {
        const caret = caretAt(doc, x, y);
        if (caret?.node.nodeType !== 3 || !thread.contains(caret.node)) continue;
        const length = (caret.node as Text).length, range = doc.createRange();
        if (!length) continue;
        const start = Math.min(caret.offset, length - 1);
        range.setStart(caret.node, start); range.setEnd(caret.node, start + 1);
        const box = boxOf(range);
        // A point beside the text can answer with a caret from another line.
        if (!box?.height || box.top < view.top - 1 || box.top > y + 4 || box.bottom < y - 24) continue;
        this.anchor = { range, top: box.top - view.top };
        return;
      }
    }
  }

  /** Puts the remembered line back where it was; true when it had to move. */
  restore(scroller: HTMLElement): boolean {
    const anchor = this.anchor;
    if (!anchor || !scroller.clientHeight || !anchor.range.startContainer.isConnected) return false;
    const box = boxOf(anchor.range);
    if (!box?.height) return false;
    const shift = box.top - scroller.getBoundingClientRect().top - anchor.top;
    if (Math.abs(shift) < 1) { this.restored = scroller.scrollTop; return false; }
    scroller.scrollTop += shift;
    this.restored = scroller.scrollTop;
    return true;
  }
}

/** Keeps `scroller` on the line being read when it is resized, while
 *  `reading()` holds. `resized` runs for every resize, reading or not. */
export function preserveReadingPosition(scroller: HTMLElement, thread: HTMLElement, reading: () => boolean, resized: () => void): () => void {
  const view = viewOf(scroller) as Window & typeof globalThis, position = new ReadingPosition();
  let width = scroller.clientWidth, frame = 0;
  const capture = () => {
    view.cancelAnimationFrame(frame);
    frame = view.requestAnimationFrame(() => {
      if (!reading()) position.forget();
      // At a new width the text has moved already; restoring comes first.
      else if (scroller.clientWidth === width) position.capture(scroller, thread);
    });
  };
  const observer = new view.ResizeObserver(entries => {
    const reflowed = scroller.clientWidth !== width && scroller.clientWidth > 0;
    if (reflowed) width = scroller.clientWidth;
    if (reflowed && reading()) position.restore(scroller);
    // The thread growing or folding on its own moves the line being read.
    else if (entries.some(entry => entry.target === thread)) { position.forget(); capture(); }
    if (entries.some(entry => entry.target === scroller)) resized();
  });
  observer.observe(scroller); observer.observe(thread);
  scroller.addEventListener('scroll', capture, { passive: true });
  capture();
  return () => { view.cancelAnimationFrame(frame); observer.disconnect(); scroller.removeEventListener('scroll', capture); };
}
