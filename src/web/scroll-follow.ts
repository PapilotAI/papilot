// Whether the chat keeps its newest message in view. Any move upwards means
// the author is reading, however small, so new text must not pull them down;
// scrolling back to the end resumes. Distance alone cannot tell the two apart.
export const RESUME_DISTANCE_PX = 40;

export type ScrollPosition = Pick<Element, 'scrollTop' | 'scrollHeight' | 'clientHeight'>;
export const distanceFromEnd = (box: ScrollPosition) => Math.max(0, box.scrollHeight - box.scrollTop - box.clientHeight);

/** Whether a nested scroller has room to consume the gesture before it chains. */
export function canScrollInDirection(box: ScrollPosition, direction: number) {
  return box.scrollHeight > box.clientHeight && (direction < 0 ? box.scrollTop > 0 : distanceFromEnd(box) > 0);
}

// A swipe across wide code can drift vertically without scrolling the chat.
export function verticalDelta(dx: number, dy: number) {
  return Math.abs(dy) > Math.abs(dx) ? dy : 0;
}

export class ScrollFollow {
  private scrollingUp = false;
  private top: number | null = null;
  private end = 0;
  constructor(public following: boolean) {}
  /** Records a position the chat itself scrolled to, which is not the author's intent. */
  moved(box: ScrollPosition) {
    this.end = Math.max(0, box.scrollHeight - box.clientHeight);
    // Safari can report elastic travel past either edge, then rebound.
    this.top = Math.max(0, Math.min(this.end, box.scrollTop));
    return this.top;
  }
  /** The wheel, a key or a finger asks to go up. A chat that fits has nowhere to go. */
  up(box: ScrollPosition) {
    if (box.scrollTop > 0) { this.scrollingUp = true; this.following = false; }
  }
  settled() { this.scrollingUp = false; }
  /** The same downwards: at the end there is no scroll event left to resume on. */
  down(box: ScrollPosition) {
    this.scrollingUp = false;
    if (distanceFromEnd(box) <= RESUME_DISTANCE_PX) this.following = true;
  }
  /** A scroll event: covers the scrollbar, momentum and anything the gestures miss. */
  scrolled(box: ScrollPosition) {
    const previous = this.top, end = this.end, top = this.moved(box);
    if (previous === null) return;
    // Content that shrinks moves the view up too, but leaves it at the new end.
    // Heights are whole numbers, so a move under a pixel can be layout as well.
    if (this.following) { if (previous - top > .99 && !(this.end < end && this.end - top <= 1)) this.following = false; }
    // On macOS an upward gesture can rebound several pixels before scrollend.
    // A new down gesture can still reverse it immediately.
    else if (!this.scrollingUp && top > previous && this.end - top <= RESUME_DISTANCE_PX) this.following = true;
  }
}
