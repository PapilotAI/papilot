// Whether the chat keeps its newest message in view. Any move upwards means
// the author is reading, however small, so new text must not pull them down;
// scrolling back to the end resumes. Distance alone cannot tell the two apart.
export const RESUME_DISTANCE_PX = 40;

export type ScrollPosition = Pick<Element, 'scrollTop' | 'scrollHeight' | 'clientHeight'>;
export const distanceFromEnd = (box: ScrollPosition) => Math.max(0, box.scrollHeight - box.scrollTop - box.clientHeight);

export class ScrollFollow {
  private top: number | null = null;
  constructor(public following: boolean) {}
  /** Records a position the chat itself scrolled to, which is not the author's intent. */
  moved(box: ScrollPosition) { this.top = box.scrollTop; }
  /** The wheel, a key or a finger asks to go up. A chat that fits has nowhere to go. */
  up(box: ScrollPosition) { if (box.scrollTop > 0) this.following = false; }
  /** The same downwards: at the end there is no scroll event left to resume on. */
  down(box: ScrollPosition) { if (distanceFromEnd(box) <= RESUME_DISTANCE_PX) this.following = true; }
  /** A scroll event: covers the scrollbar, momentum and anything the gestures miss. */
  scrolled(box: ScrollPosition) {
    const previous = this.top ?? box.scrollTop;
    this.top = box.scrollTop;
    // Content that shrinks moves the view up too, but leaves it at the end.
    if (this.following) { if (box.scrollTop < previous - 1 && distanceFromEnd(box) > 1) this.following = false; }
    else if (box.scrollTop > previous && distanceFromEnd(box) <= RESUME_DISTANCE_PX) this.following = true;
  }
}
