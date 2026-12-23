import { expect, it } from "vitest";
import {
  INDEX_CONCURRENCY,
  indexDoc,
  indexOrder,
  nextSnapshot,
  pairingConfirmed,
  stripLineStyle,
  wordsOfPage,
  type IndexableDoc,
} from "../../src/web/compare-index.ts";
import type { PlacedChange } from "../../src/web/paper.ts";
import type { Rect, Strip } from "../../src/types.ts";

const strip = ([left, top, right, bottom]: Rect, page = 1, label = String(page)): Strip => ({
  left,
  top,
  width: right - left,
  height: bottom - top,
  page,
  label,
  src: "crop.svg",
  clean: "crop.svg",
});
const change = (index: number, before: Strip[], after: Strip[]): PlacedChange => ({
  index,
  block: { kind: "change", units: [String(index)], before, after, identical: false },
});

// A fake PDF whose pages hand out their words after a delay, recording how
// many extractions are in flight at once and in what order pages start.
function fakeDoc(pages: string[][], delay = 0) {
  let inFlight = 0, peak = 0;
  const started: number[] = [];
  const doc: IndexableDoc = {
    pdf: {
      numPages: pages.length,
      async getPage(number) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return {
          async getTextContent() {
            inFlight++;
            peak = Math.max(peak, inFlight);
            started.push(number - 1);
            await new Promise((resolve) => setTimeout(resolve, delay));
            inFlight--;
            return { items: pages[number - 1].map((str) => ({ str })) };
          },
        };
      },
    },
    labels: null,
    words: new Array(pages.length).fill(null),
  };
  return { doc, peak: () => peak, started };
}

it("extracts the change pages first, then the rest in ascending order", () => {
  const doc = { pdf: { numPages: 6 }, labels: null };
  const changes = [change(0, [strip([0, 10, 50, 30], 5)], [strip([0, 10, 50, 30], 2)]), change(1, [strip([0, 40, 50, 60], 5)], [])];
  expect(indexOrder(doc, changes, "before")).toEqual([4, 0, 1, 2, 3, 5]);
  expect(indexOrder(doc, changes, "after")).toEqual([1, 0, 2, 3, 4, 5]);
});

it("ignores identical changes and strips without a page position", () => {
  const doc = { pdf: { numPages: 4 }, labels: null };
  const placed = { ...change(0, [strip([0, 10, 50, 30], 3)], [strip([0, 10, 50, 30], 3)]), block: { ...change(0, [], []).block, identical: true } };
  const unplaced = { ...change(1, [], [strip([0, 10, 50, 30], 2)]), block: { ...change(1, [], []).block, after: [{ ...strip([0, 10, 50, 30], 2), top: undefined }] } };
  expect(indexOrder(doc, [placed, unplaced], "after")).toEqual([0, 1, 2, 3]);
});

it("uses page labels to place a strip, as the full paper does", () => {
  const doc = { pdf: { numPages: 4 }, labels: ["cover", "1", "2", "3"] };
  const changes = [change(0, [], [strip([0, 10, 50, 30], 1, "2")])];
  expect(indexOrder(doc, changes, "after")).toEqual([2, 0, 1, 3]);
});

it("bounds how many pages are extracted at once and reports each one as it arrives", async () => {
  const { doc, peak, started } = fakeDoc(Array.from({ length: 10 }, (_, i) => [`page${i + 1}`]), 5);
  const seen: number[] = [];
  await indexDoc(doc, [], "after", (index) => seen.push(index));
  expect(peak()).toBeLessThanOrEqual(INDEX_CONCURRENCY);
  expect(peak()).toBeGreaterThan(1);
  expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, i) => i));
  expect(doc.words).toEqual(Array.from({ length: 10 }, (_, i) => [`page${i + 1}`]));
  // Every page of the first batch starts before any page of the second.
  expect(started.slice(0, INDEX_CONCURRENCY).sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
  expect(started[INDEX_CONCURRENCY]).toBe(4);
});

it("extracts the pages of the changes before the pages without them", async () => {
  const { doc, started } = fakeDoc(Array.from({ length: 6 }, (_, i) => [`page${i + 1}`]), 2);
  const changes = [change(0, [], [strip([0, 10, 50, 30], 5)])];
  await indexDoc(doc, changes, "after", () => {});
  expect(started[0]).toBe(4);
  expect(started.slice(0, 2).sort((a, b) => a - b)).toEqual([0, 4]);
  expect(started.slice(2).sort((a, b) => a - b)).toEqual([1, 2, 3, 5]);
});

it("reuses the pages already indexed instead of extracting them again", async () => {
  const { doc } = fakeDoc([["one"], ["two"], ["three"]]);
  doc.words[0] = ["one"];
  const seen: number[] = [];
  await indexDoc(doc, [], "before", (index) => seen.push(index));
  expect(seen.sort((a, b) => a - b)).toEqual([0, 1, 2]);
  expect(doc.words).toEqual([["one"], ["two"], ["three"]]);
});

it("counts a page whose text cannot be extracted as an empty page", async () => {
  const doc: IndexableDoc = {
    pdf: {
      numPages: 2,
      async getPage(number) {
        if (number === 2) throw new Error("broken page");
        return { async getTextContent() { return { items: [{ str: "Ok" }] }; } };
      },
    },
    labels: null,
    words: [null, null],
  };
  const original = console.error;
  console.error = () => {};
  try {
    const seen: number[] = [];
    await indexDoc(doc, [], "after", (index) => seen.push(index));
    expect(seen.sort((a, b) => a - b)).toEqual([0, 1]);
    expect(doc.words).toEqual([["ok"], []]);
  } finally {
    console.error = original;
  }
});

it("confirms pairing only once both versions have every page indexed", () => {
  expect(pairingConfirmed([], [])).toBe(false);
  expect(pairingConfirmed([true], [])).toBe(false);
  expect(pairingConfirmed([true, false], [true, true])).toBe(false);
  expect(pairingConfirmed([true, true], [true, false])).toBe(false);
  expect(pairingConfirmed([true, true], [true, true])).toBe(true);
  // A version with more pages than the other still confirms both once each
  // page of each version is indexed.
  expect(pairingConfirmed([true, true], [true])).toBe(true);
});

it("snapshots only pages whose words are new, so a reused index causes no render", () => {
  expect(nextSnapshot([false, false], [["a"], null], 0)).toEqual([true, false]);
  expect(nextSnapshot([true, false], [["a"], ["b"]], 0)).toBeNull();
  expect(nextSnapshot([false, false], [null, ["b"]], 0)).toBeNull();
  const seen = [false, false];
  const next = nextSnapshot(seen, [["a"], ["b"]], 1)!;
  expect(seen).toEqual([false, false]);
  expect(next).toEqual([false, true]);
});

it("lowercases page words and drops punctuation and non-text items", () => {
  expect(wordsOfPage([{ str: "Hello, World!" }, { str: "中文 42" }, { width: 10 }, { str: 7 }])).toEqual(["hello", "world", "中文", "42"]);
});

it("places a strip's line text within the mark, sized by the strip's width", () => {
  expect(stripLineStyle({ rect: [10, 20, 110, 32] }, { width: 400, height: 200 })).toEqual({
    left: "2.5%",
    top: "10%",
    fontSize: "3cqw",
  });
  // A zero-height rect still has a usable size.
  expect(stripLineStyle({ rect: [0, 0, 10, 0] }, { width: 100, height: 100 }).fontSize).toBe("0.1cqw");
});
