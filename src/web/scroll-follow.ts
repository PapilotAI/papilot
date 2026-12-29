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

export class ScrollFollow {
  private top: number | null = null;
  private end = 0;
  constructor(public following: boolean) {}
  /** Records a position the chat itself scrolled to, which is not the author's intent. */
  moved(box: ScrollPosition) { this.top = box.scrollTop; this.end = box.scrollHeight - box.clientHeight; }
  /** The wheel, a key or a finger asks to go up. A chat that fits has nowhere to go. */
  up(box: ScrollPosition) { if (box.scrollTop > 0) this.following = false; }
  /** The same downwards: at the end there is no scroll event left to resume on. */
  down(box: ScrollPosition) { if (distanceFromEnd(box) <= RESUME_DISTANCE_PX) this.following = true; }
  /** A scroll event: covers the scrollbar, momentum and anything the gestures miss. */
  scrolled(box: ScrollPosition) {
    const previous = this.top ?? box.scrollTop, end = this.end;
    this.moved(box);
    // Content that shrinks moves the view up too, but leaves it at the new end.
    // Heights are whole numbers, so a move under a pixel can be layout as well.
    if (this.following) { if (previous - box.scrollTop > .99 && !(this.end < end && distanceFromEnd(box) <= 1)) this.following = false; }
    else if (box.scrollTop > previous && distanceFromEnd(box) <= RESUME_DISTANCE_PX) this.following = true;
  }
}
