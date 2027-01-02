// How a change's before and after are arranged: stacked, old lines above new,
// or side by side in two aligned columns. Each viewer remembers it, and other
// open reviews follow a change through storage.
export type ReviewLayout = "stacked" | "side-by-side";
export const LAYOUT_STORAGE = "papilot:review:layout";
// The manuscript starts side by side. Its choice is independent of task reviews.
export const layoutStorage = (changes = false) => changes ? "papilot:changes:layout" : LAYOUT_STORAGE;
export function readLayout(changes = false): ReviewLayout {
  try {
    const saved = localStorage.getItem(layoutStorage(changes));
    if (saved === "side-by-side" || saved === "stacked") return saved;
  } catch {
    /* Use the initial layout when storage is unavailable. */
  }
  return changes ? "side-by-side" : "stacked";
}
export function saveLayout(layout: ReviewLayout, changes = false) {
  try {
    localStorage.setItem(layoutStorage(changes), layout);
  } catch {
    /* Optional storage: the choice lasts for this page. */
  }
}
