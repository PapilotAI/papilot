import { pdfBytes } from "../pdf.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { PdfDocument } from "../../src/render/pdf.ts";
import { renderDocument, Strips } from "../../src/render/inline.ts";
import type { Build } from "../../src/render/locate.ts";
import type { ChangeBlock, Rect, RoundDetail } from "../../src/types.ts";

test("full-paper review preserves unchanged ink beside a column change", async ({
  page,
}) => {
  const folder = fs.mkdtempSync(
    path.join(os.tmpdir(), "review-paper-columns-"),
  );
  let content = "";
  for (const [side, x] of [
    ["LEFT", 35],
    ["RIGHT", 335],
  ] as const)
    for (let row = 0; row < 14; row++)
      content += `BT /F1 10 Tf ${x} ${530 - row * 26} Td (${side} ROW ${String(row).padStart(2, "0")} must remain fully readable) Tj ET\n`;
  // Draw a black graphic rectangle in the left outer margin beside LEFT ROW 05
  // (PDF y = 530 - 5*26 = 400 -> top-down y ≈ 196 on a 600pt-tall page).
  content += "0 0 0 rg 12 396 10 8 re f\n";
  const bytes = pdfBytes([content]);
  fs.writeFileSync(path.join(folder, "paper.pdf"), bytes);
  const document = new PdfDocument(bytes);
  let block: ChangeBlock,
    unchanged: Rect,
    pageColumns: RoundDetail["pageColumns"];
  try {
    expect(document.page(0).twoColumns).toBe(true);
    const rect = document.page(0).search("LEFT ROW 05")[0];
    unchanged = document.page(0).search("RIGHT ROW 05")[0];
    const build = { document, outline: [] } as unknown as Build;
    const rendered = renderDocument(
      build,
      build,
      [
        {
          id: "fixture",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: rect, label: "1" },
              new: { page: 0, clip: rect, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect }],
            },
          ],
        },
      ],
      new Strips(folder),
      () => false,
    );
    block = rendered.loose[0];
    pageColumns = rendered.pageColumns;
    expect(block.after[0].width).toBeLessThan(300);
    expect(pageColumns).toHaveLength(1);
  } finally {
    document.close();
  }
  try {
    await page.route("**/column-fixture/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({
        body: fs.readFileSync(path.join(folder, name)),
        contentType: name.endsWith(".pdf")
          ? "application/pdf"
          : "image/svg+xml",
      });
    });
    await page.route(
      /\/api\/tasks\/tighten-design\/rounds\/\d+$/,
      async (route) => {
        const response = await route.fetch(),
          detail = (await response.json()) as RoundDetail;
        const unit = {
          ...detail.units[0],
          visual: "text" as const,
          effects: undefined,
        };
        await route.fulfill({
          json: {
            ...detail,
            units: [unit],
            sections: [],
            loose: [{ ...block, units: [unit.id] }],
            pageColumns,
            pdf: "/column-fixture/paper.pdf",
            files: "/column-fixture/",
            passes: undefined,
            references: undefined,
          },
        });
      },
    );
    await page.goto("/?task=tighten-design");
    await expect(page.locator(".paper .change")).toBeVisible();
    await expect
      .poll(() =>
        page
          .locator(".paper .change img")
          .evaluateAll((images) =>
            images.every(
              (image) =>
                (image as HTMLImageElement).complete &&
                (image as HTMLImageElement).naturalWidth > 0,
            ),
          ),
      )
      .toBe(true);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      // The column change must stay confined to the left column track and render
      // its strip at true 1:1 PDF scale, matching the surrounding page slices.
      await expect
        .poll(async () =>
          page.locator(".paper").evaluate((paper) => {
            const pageEl = paper.querySelector<HTMLElement>(".paper-page"),
              changeEl = paper.querySelector<HTMLElement>(".paper-column[data-column=\"0\"] .change"),
              stripEl = changeEl?.querySelector<HTMLElement>(".side.after .pdf-strip");
            if (!pageEl || !changeEl || !stripEl) return null;
            const pageBox = pageEl.getBoundingClientRect(),
              changeBox = changeEl.getBoundingClientRect(),
              stripBox = stripEl.getBoundingClientRect(),
              pdfWidth = Number(pageEl.dataset.pdfWidth || 600),
              stripWidth = Number(stripEl.dataset.stripWidth || 0),
              expectedWidth = (stripWidth / pdfWidth) * pageBox.width;
            return {
              fitsLeftHalf: changeBox.right <= pageBox.left + pageBox.width / 2 + 2,
              scaleRatio: expectedWidth > 0 ? stripBox.width / expectedWidth : 0,
            };
          }),
        )
        .toEqual({
          fitsLeftHalf: true,
          scaleRatio: expect.closeTo(1, 2),
        });
      // Read the actual PDF canvas: the adjacent unchanged word must have
      // a visible owner and dark ink, including after a responsive repaint.
      await expect
        .poll(async () =>
          page.locator(".paper-slice").evaluateAll((slices, rect) => {
            const x = (rect[0] + rect[2]) / 2,
              y = (rect[1] + rect[3]) / 2;
            for (const element of slices) {
              const box = element as HTMLElement,
                left = Number(box.dataset.left ?? 0),
                right = Number(box.dataset.right ?? 600),
                top = Number(box.dataset.top),
                bottom = Number(box.dataset.bottom);
              if (x < left || x >= right || y < top || y >= bottom) continue;
              const canvas = box.querySelector("canvas"),
                context = canvas?.getContext("2d");
              if (!canvas || !context || !canvas.width || !canvas.height)
                continue;
              const x0 = Math.max(
                  0,
                  Math.floor(
                    ((rect[0] - left) / (right - left)) * canvas.width,
                  ),
                ),
                y0 = Math.max(
                  0,
                  Math.floor(
                    ((rect[1] - top) / (bottom - top)) * canvas.height,
                  ),
                );
              const x1 = Math.min(
                  canvas.width,
                  Math.ceil(((rect[2] - left) / (right - left)) * canvas.width),
                ),
                y1 = Math.min(
                  canvas.height,
                  Math.ceil(((rect[3] - top) / (bottom - top)) * canvas.height),
                );
              if (x1 <= x0 || y1 <= y0) continue;
              const pixels = context.getImageData(
                x0,
                y0,
                x1 - x0,
                y1 - y0,
              ).data;
              let dark = 0;
              for (let i = 0; i < pixels.length; i += 4)
                if (pixels[i] < 128 && pixels[i + 3] > 0) dark++;
              if (dark > 10) return true;
            }
            return false;
          }, unchanged),
        )
        .toBe(true);
      // Unchanged margin graphic outside the column strip's text bounds must
      // remain painted and visible (never suppressed as blank margin).
      await expect
        .poll(async () =>
          page.locator(".paper-slice").evaluateAll((slices, rect) => {
            const x = (rect[0] + rect[2]) / 2,
              y = (rect[1] + rect[3]) / 2;
            for (const element of slices) {
              const box = element as HTMLElement;
              if (box.closest('[data-blank="true"], [hidden]')) continue;
              const left = Number(box.dataset.left ?? 0),
                right = Number(box.dataset.right ?? 600),
                top = Number(box.dataset.top),
                bottom = Number(box.dataset.bottom);
              if (x < left || x >= right || y < top || y >= bottom) continue;
              const canvas = box.querySelector("canvas"),
                context = canvas?.getContext("2d");
              if (!canvas || !context || !canvas.width || !canvas.height) continue;
              const x0 = Math.max(0, Math.floor(((rect[0] - left) / (right - left)) * canvas.width)),
                y0 = Math.max(0, Math.floor(((rect[1] - top) / (bottom - top)) * canvas.height)),
                x1 = Math.min(canvas.width, Math.ceil(((rect[2] - left) / (right - left)) * canvas.width)),
                y1 = Math.min(canvas.height, Math.ceil(((rect[3] - top) / (bottom - top)) * canvas.height));
              if (x1 <= x0 || y1 <= y0) continue;
              const pixels = context.getImageData(x0, y0, x1 - x0, y1 - y0).data;
              let dark = 0;
              for (let i = 0; i < pixels.length; i += 4)
                if (pixels[i] < 128 && pixels[i + 3] > 0) dark++;
              if (dark > 5) return true;
            }
            return false;
          }, [12, 196, 22, 204] as Rect),
        )
        .toBe(true);
      await page.screenshot({
        path: `.cache/browser-paper-columns-${width}.png`,
      });
    }
    // Equal-width crop shifts (left column -> right column) must paint newly
    // visible slices, keep slice identities stable for review notes, and omit
    // hidden-column changes from the change map.
    await page.setViewportSize({ width: 1280, height: 1000 });
    const sliceKeysBefore = await page
      .locator(".paper-slice")
      .evaluateAll((els) =>
        els.map((el) => {
          const h = el as HTMLElement;
          return `${h.dataset.left}:${h.dataset.top}:${h.dataset.right}:${h.dataset.bottom}`;
        }),
      );
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 0.5, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="1"]')).toBeHidden();
    await expect(page.locator(".change-map-mark")).toHaveCount(1);
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="0"]')).toBeHidden();
    await expect(page.locator('.paper-column[data-column="1"]')).toBeVisible();
    await expect
      .poll(() =>
        page
          .locator('.paper-column[data-column="1"] .paper-slice canvas')
          .count(),
      )
      .toBeGreaterThan(0);
    await expect
      .poll(() =>
        page
          .locator('.paper-column[data-column="1"] .paper-slice .textLayer span')
          .count(),
      )
      .toBeGreaterThan(0);
    await expect(page.locator(".change-map-mark")).toHaveCount(0);
    // Symmetric margin crop preserves uncropped slice identities for notes.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.05, 0, 0.95, 1] },
        }),
      );
    });
    const sliceKeysAfter = await page
      .locator(".paper-slice")
      .evaluateAll((els) =>
        els.map((el) => {
          const h = el as HTMLElement;
          return `${h.dataset.left}:${h.dataset.top}:${h.dataset.right}:${h.dataset.bottom}`;
        }),
      );
    expect(sliceKeysAfter).toEqual(sliceKeysBefore);
    // Cross-column continuation strip inside a left-column card must not have
    // its interior text clipped by the left column's outer margin crop.
    const continuationClip = await page.locator(".paper").evaluate((paper) => {
      const side = paper.querySelector<HTMLElement>('.paper-column[data-column="0"] .side.after');
      if (!side) return null;
      const clone = side.querySelector<HTMLElement>(".pdf-strip")!.cloneNode(true) as HTMLElement;
      clone.dataset.stripLeft = "300";
      clone.dataset.stripWidth = "260";
      side.append(clone);
      return new Promise<{ width: number; visible: number }>((resolve) => {
        requestAnimationFrame(() => {
          const sBox = side.getBoundingClientRect(),
            cBox = clone.getBoundingClientRect();
          const visible = Math.max(0, Math.min(sBox.right, cBox.right) - Math.max(sBox.left, cBox.left));
          clone.remove();
          resolve({ width: cBox.width, visible });
        });
      });
    });
    expect(continuationClip).not.toBeNull();
    expect(continuationClip!.visible / continuationClip!.width).toBeGreaterThan(0.99);
    // Right-only crop jump must land on the visible right column band.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="1"]')).toBeVisible();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: 1, left: 400, top: 200 },
        }),
      );
    });
    await expect
      .poll(() => page.locator("#paper").evaluate((el) => el.scrollTop))
      .toBeGreaterThan(50);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("cropping guards hidden decisions, rehomes cross-column changes, preserves right-column bookmarks, and keeps ChangeMap keyboard navigable", async ({
  page,
}) => {
  const folder = fs.mkdtempSync(
    path.join(os.tmpdir(), "review-paper-crop-nav-"),
  );
  let content = "";
  for (const [side, x] of [
    ["LEFT", 35],
    ["RIGHT", 335],
  ] as const)
    for (let row = 0; row < 20; row++)
      content += `BT /F1 10 Tf ${x} ${740 - row * 34} Td (${side} LINE ${String(row).padStart(2, "0")} sample prose content) Tj ET\n`;
  const bytes = pdfBytes([content], [600, 800]);
  fs.writeFileSync(path.join(folder, "paper.pdf"), bytes);
  const pdfDoc = new PdfDocument(bytes);
  let leftBlock: ChangeBlock,
    rightBlock: ChangeBlock,
    crossBlock: ChangeBlock,
    pageColumns: RoundDetail["pageColumns"];
  try {
    const leftRect = pdfDoc.page(0).search("LEFT LINE 02")[0],
      crossStart = pdfDoc.page(0).search("LEFT LINE 16")[0],
      crossCont = pdfDoc.page(0).search("RIGHT LINE 01")[0],
      rightRect = pdfDoc.page(0).search("RIGHT LINE 12")[0];
    const build = { document: pdfDoc, outline: [] } as unknown as Build;
    const rendered = renderDocument(
      build,
      build,
      [
        {
          id: "left-only",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: leftRect, label: "1" },
              new: { page: 0, clip: leftRect, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: leftRect }],
            },
          ],
        },
        {
          id: "cross-col",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: crossStart, label: "1" },
              new: { page: 0, clip: crossStart, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: crossStart }],
            },
            {
              old: { page: 0, clip: crossCont, label: "1" },
              new: { page: 0, clip: crossCont, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: crossCont }],
            },
          ],
        },
        {
          id: "right-only",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: rightRect, label: "1" },
              new: { page: 0, clip: rightRect, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: rightRect }],
            },
          ],
        },
      ],
      new Strips(folder),
      () => false,
    );
    [leftBlock, crossBlock, rightBlock] = rendered.loose;
    pageColumns = rendered.pageColumns;
    expect(crossBlock.after).toHaveLength(2);
  } finally {
    pdfDoc.close();
  }
  const decisionPayloads: { changes: string[]; kind: string }[] = [];
  try {
    await page.route("**/crop-nav-fixture/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({
        body: fs.readFileSync(path.join(folder, name)),
        contentType: name.endsWith(".pdf") ? "application/pdf" : "image/svg+xml",
      });
    });
    await page.route(/\/api\/tasks\/tighten-design\/decisions$/, async (route) => {
      decisionPayloads.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, json: {} });
    });
    await page.route(
      /\/api\/tasks\/tighten-design\/rounds\/\d+$/,
      async (route) => {
        const response = await route.fetch(),
          detail = (await response.json()) as RoundDetail;
        const base = detail.units[0];
        const units = [
          { ...base, id: "u-left", visual: "text" as const, effects: undefined },
          { ...base, id: "u-cross", visual: "text" as const, effects: undefined },
          { ...base, id: "u-right", visual: "text" as const, effects: undefined },
        ];
        await route.fulfill({
          json: {
            ...detail,
            units,
            sections: [],
            loose: [
              { ...leftBlock, units: ["u-left"] },
              { ...crossBlock, units: ["u-cross"] },
              { ...rightBlock, units: ["u-right"] },
            ],
            pageColumns,
            pdf: "/crop-nav-fixture/paper.pdf",
            files: "/crop-nav-fixture/",
            passes: undefined,
            references: undefined,
          },
        });
      },
    );
    await page.route(/\/api\/tasks\/tighten-design\/state$/, async (route) => {
      const response = await route.fetch(),
        state = await response.json();
      await route.fulfill({
        json: {
          ...state,
          decisions: {
            "u-left": "pending",
            "u-cross": "pending",
            "u-right": "pending",
          },
        },
      });
    });
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto("/?task=tighten-design");
    await expect(page.locator('.paper .change[data-stop="0"]')).toBeVisible();
    // Blank margin complement beside column changes collapses once painted.
    await expect
      .poll(() =>
        page
          .locator('.paper-context[data-beside-change="true"][data-blank="true"]')
          .count(),
      )
      .toBeGreaterThan(0);

    // Select stop 0 (left column), then crop to right column [0.5, 0, 1, 1].
    await page.locator('.paper .change[data-stop="0"]').click();
    await expect(page.locator('.paper .change[data-stop="0"]')).toHaveClass(/current/);
    await page.evaluate(() => {
      window.addEventListener("papilot:review:pdf-reader-state", (e) => {
        (window as unknown as { lastReaderState: unknown }).lastReaderState = (e as CustomEvent).detail;
      });
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "state" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="0"]')).toBeHidden();
    await expect(page.locator('.paper-column[data-column="1"]')).toBeVisible();

    // R2-5: Cross-column change (stop 1) rehomes into the visible right column
    // as a single actionable card (never dropped or duplicated).
    await expect(page.locator('.paper-column[data-column="1"] .change[data-stop="1"]')).toBeVisible();
    await expect(page.locator('.paper .change[data-stop="1"]')).toHaveCount(1);

    // R2-3: Selection reconciles off the hidden left stop; pressing A never
    // accepts hidden u-left.
    await expect(page.locator('.paper .change[data-stop="0"]')).not.toHaveClass(/current/);
    await expect(page.locator('.paper-column[data-column="1"] .change.current')).toHaveCount(1);

    // R2-7: ChangeMap shows only the 2 visible right-column stops (1 & 2) with
    // an active roving tabIndex=0 and working ArrowDown keyboard focus.
    const marks = page.locator(".change-map-mark");
    await expect(marks).toHaveCount(2);
    await expect(page.locator('.change-map-mark[tabindex="0"]')).toHaveCount(1);
    await page.locator('.change-map-mark[tabindex="0"]').focus();
    const focusedBefore = await page.evaluate(
      () => (document.activeElement as HTMLElement)?.dataset.stopIndex,
    );
    await page.keyboard.press("ArrowDown");
    const focusedAfter = await page.evaluate(
      () => (document.activeElement as HTMLElement)?.dataset.stopIndex,
    );
    expect(focusedBefore).toBe("1");
    expect(focusedAfter).toBe("2");

    // R2-3 continued: Press A while hidden stop 0 is cropped away -> must never
    // send u-left in any decision payload.
    await page.locator("#paper").focus();
    await page.keyboard.press("a");
    await page.waitForTimeout(200);
    expect(decisionPayloads.some((p) => p.changes.includes("u-left"))).toBe(false);

    // R2-6: Capture right-column bookmark while cropped at a y below left-only
    // change 0 (so left and right columns have unequal scroll offsets once
    // uncropped), clear crop, jump back, and verify it lands on the right
    // column (not left column) and retains x>=300.
    await page.locator("#paper").evaluate((el) => {
      el.scrollTop = Math.round(el.scrollHeight * 0.45);
    });
    await page.waitForTimeout(150);
    const captured = await page.evaluate(() => {
      const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
      return st?.capture?.() ?? null;
    });
    expect(captured).not.toBeNull();
    expect(captured!.left).toBeGreaterThanOrEqual(300);

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="0"]')).toBeVisible();
    await expect(page.locator('.paper-column[data-column="1"]')).toBeVisible();

    // Jump to the captured right-column bookmark and verify it lands on the
    // right column's scroll position and retains the right column on capture.
    await page.evaluate((pos) => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: pos.page, left: pos.left, top: pos.top },
        }),
      );
    }, captured!);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          return st?.capture?.()?.left ?? -1;
        }),
      )
      .toBeGreaterThanOrEqual(300);
    // Compare actual scrollTop against the right-column band's position vs left column.
    const jumpCheck = await page.evaluate((pos) => {
      const root = document.getElementById("paper")!;
      const pageEl = document.querySelector<HTMLElement>(".paper-page")!;
      const height = Number(pageEl.dataset.pdfHeight);
      const fromTop = height - pos.top;
      const topOf = (el: HTMLElement) =>
        root.scrollTop + el.getBoundingClientRect().top - root.getBoundingClientRect().top;
      const expectedFor = (colIdx: number) => {
        const bands = [...pageEl.querySelectorAll<HTMLElement>(`.paper-column[data-column="${colIdx}"] [data-pdf-top]`)];
        const band = bands.find((b) => Number(b.dataset.pdfBottom) >= fromTop) ?? bands.at(-1)!;
        const start = Number(band.dataset.pdfTop), end = Number(band.dataset.pdfBottom);
        return topOf(band) + Math.max(0, Math.min(1, (fromTop - start) / Math.max(1, end - start))) * band.offsetHeight;
      };
      return {
        actual: root.scrollTop,
        leftExpected: expectedFor(0),
        rightExpected: expectedFor(1),
      };
    }, captured!);
    expect(Math.abs(jumpCheck.actual - jumpCheck.rightExpected)).toBeLessThan(4);
    expect(Math.abs(jumpCheck.leftExpected - jumpCheck.rightExpected)).toBeGreaterThan(15);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("side by side shows both versions' whole pages, paired with a blank page, and a change's bar opens its decisions", async ({ page }) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "review-compare-pages-"));
  // The old version has one page; the new one rewords a line and adds a page.
  const write = (name: string, pages: string[][]) => {
    const bytes = pdfBytes(pages.map(lines => lines.map((line, row) => `BT /F1 12 Tf 60 ${740 - row * 24} Td (${line}) Tj ET\n`).join("")), [612, 792]);
    fs.writeFileSync(path.join(folder, name), bytes);
    const document = new PdfDocument(bytes);
    return document;
  };
  const lines = (changed: string) => Array.from({ length: 12 }, (_, row) => row === 5 ? changed : `Unchanged line ${row} of the paper`);
  const oldDocument = write("old.pdf", [lines("The OLD wording of this sentence")]),
    newDocument = write("new.pdf", [lines("The NEW wording of this sentence"), ["Appendix on a page of its own"]]);
  let block: ChangeBlock;
  try {
    const oldRect = oldDocument.page(0).search("OLD wording")[0], newRect = newDocument.page(0).search("NEW wording")[0];
    const line = (rect: Rect): Rect => [0, rect[1] - 4, 612, rect[3] + 4];
    block = renderDocument(
      { document: oldDocument, outline: [] } as unknown as Build,
      { document: newDocument, outline: [] } as unknown as Build,
      [{ id: "fixture", file: "paper.tex", comparison: "text", aligned: true, pairs: [{
        old: { page: 0, clip: line(oldRect), label: "1" }, new: { page: 0, clip: line(newRect), label: "1" }, group: 0,
        before_marks: [{ kind: "removed", rect: oldRect }], after_marks: [{ kind: "added", rect: newRect }],
      }] }],
      new Strips(folder),
      () => false,
    ).loose[0];
  } finally {
    oldDocument.close(); newDocument.close();
  }
  try {
    let oldRequests = 0;
    await page.route("**/compare-fixture/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      if (name === "old.pdf") oldRequests++;
      await route.fulfill({ body: fs.readFileSync(path.join(folder, name)), contentType: name.endsWith(".pdf") ? "application/pdf" : "image/svg+xml" });
    });
    await page.route(/\/api\/tasks\/tighten-design\/rounds\/\d+$/, async (route) => {
      const detail = (await (await route.fetch()).json()) as RoundDetail;
      const unit = { ...detail.units[0], visual: "text" as const, effects: undefined },
        added = { ...detail.units[1], visual: "text" as const, effects: undefined };
      // A second change: the appendix the new version adds, on its own page.
      const appendix: ChangeBlock = { ...block, units: [added.id], before: [], after: [{ ...block.after[0], page: 2, label: "2", top: 40, height: 24 }] };
      await route.fulfill({ json: { ...detail, units: [unit, added], sections: [], loose: [{ ...block, units: [unit.id] }, appendix],
        pdf: "/compare-fixture/new.pdf", pdfBefore: "/compare-fixture/old.pdf", files: "/compare-fixture/", passes: undefined, references: undefined } });
    });
    await page.goto("/?task=tighten-design");
    await expect(page.locator(".paper .change").first()).toBeVisible();
    const toggle = page.getByRole("button", { name: "Side by side", exact: true });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    // Commenting on the whole change from its card quotes the words it prints.
    await page.evaluate(() => window.addEventListener("papilot:review:comment", (event) => {
      event.preventDefault(); (window as unknown as { commented: unknown }).commented = (event as CustomEvent).detail;
    }, { once: true }));
    await page.locator('.paper .change[data-stop="0"]').getByRole("button", { name: "Comment", exact: true }).click();
    const stackedQuote = await page.evaluate(() => (window as unknown as { commented: { whole: { quote: string } } }).commented.whole.quote);
    expect(stackedQuote).toContain("NEW wording");
    // A review that stays stacked never asks for the old version.
    await expect.poll(() => page.locator(".paper-page canvas").count()).toBeGreaterThan(0);
    expect(oldRequests).toBe(0);
    // The workspace's page controls follow either layout and are never
    // cleared while switching.
    await page.evaluate(() => {
      const seen: (number | null)[] = [];
      (window as unknown as { readerStates: typeof seen }).readerStates = seen;
      window.addEventListener("papilot:review:pdf-reader-state", (event) => seen.push((event as CustomEvent<{ pages: number } | null>).detail?.pages ?? null));
    });
    await toggle.click();
    // Two rows of pages: the changed pages together, then the new appendix
    // beside a blank page.
    const rows = page.locator(".compare-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator(".compare-page:not(.compare-blank)")).toHaveCount(2);
    await expect(rows.nth(1).locator('.compare-blank')).toHaveCount(1);
    await expect(rows.nth(1).locator('.compare-page[data-side="after"]')).toHaveCount(1);
    await expect.poll(() => page.locator(".compare-page canvas").count()).toBe(3);
    await expect.poll(() => page.locator(".compare-page .textLayer span").count()).toBeGreaterThan(0);
    // The change is marked on both pages, level with each other.
    const marks = page.locator(".compare-mark");
    await expect(marks.locator('rect[fill="#c72938"]')).toHaveCount(1);
    await expect(marks.locator('path[stroke="#c72938"]')).toHaveCount(1);
    await expect(rows.nth(0).locator('.compare-mark rect[fill="#1f8c52"]')).toHaveCount(1);
    await expect(rows.nth(1).locator('.compare-mark rect[fill="#1f8c52"]')).toHaveCount(1);
    await expect(marks).toHaveCount(3);
    const [before, after] = await marks.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
    expect(Math.abs(before.top - after.top)).toBeLessThan(2);
    expect(before.right).toBeLessThan(after.left);
    // The review opens on the change, its lines shaded on both pages. A click
    // on its bar opens its decisions; another deselects it.
    const bar = page.getByRole("button", { name: "Change 1", exact: true }), decisions = page.locator(".compare-panel");
    await expect(page.locator(".compare-mark.current .compare-shade")).toHaveCount(2);
    await bar.click();
    for (const name of ["Accept", "Reject", "Comment", "Copy reference"])
      await expect(decisions.getByRole("button", { name, exact: true })).toBeVisible();
    await expect(decisions.getByRole("button", { name: "Show LaTeX source", exact: true })).toHaveCount(0);
    await page.evaluate(() => { document.documentElement.dataset.papilotSource = "1"; });
    await expect(decisions.getByRole("button", { name: "Show LaTeX source", exact: true })).toBeVisible();
    // A host that takes the comment over finds no change card in this view,
    // so the event names the whole change's place and text itself.
    // It quotes the words the stacked card's crops print.
    await page.evaluate(() => window.addEventListener("papilot:review:comment", (event) => {
      event.preventDefault(); (window as unknown as { commented: unknown }).commented = (event as CustomEvent).detail;
    }, { once: true }));
    await decisions.getByRole("button", { name: "Comment", exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { commented: unknown }).commented)).toMatchObject({ stop: 0, whole: { where: expect.stringMatching(/^After · /), quote: stackedQuote } });
    await page.screenshot({ path: ".cache/browser-compare-pages.png" });
    await bar.click();
    await expect(page.locator(".compare-mark.current")).toHaveCount(0);
    await expect(decisions).toHaveCount(0);
    // Escape closes the help over the review before it deselects anything.
    await bar.click();
    await page.keyboard.press("?");
    await expect(page.locator(".help-backdrop")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".help-backdrop")).toHaveCount(0);
    await expect(decisions).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".compare-mark.current")).toHaveCount(0);
    await expect(decisions).toHaveCount(0);
    // With nothing selected, a shortcut decides nothing.
    await page.keyboard.press("a");
    await page.waitForTimeout(300);
    await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
    // Reading on to the next change selects nothing: change 1 stays the
    // review's change while change 2 comes into view.
    await bar.click();
    await page.locator("#paper").evaluate((root) => root.scrollTo(0, root.scrollHeight));
    await expect(page.getByRole("button", { name: "Change 2", exact: true })).toBeInViewport();
    await page.waitForTimeout(300);
    await expect(page.locator(".compare-spot.current")).toHaveAttribute("data-stop", "0");
    await expect(page.locator(".change-nav-position")).toHaveAttribute("title", "Change 1");
    // Switching back and forth keeps the reader on the new version's pages.
    await toggle.click();
    await expect(page.locator(".paper-page")).toHaveCount(2);
    await toggle.click();
    await expect(page.locator(".compare-row")).toHaveCount(2);
    await page.waitForTimeout(300);
    const states = await page.evaluate(() => (window as unknown as { readerStates: (number | null)[] }).readerStates);
    expect(states.length).toBeGreaterThan(0);
    expect(states).toEqual(states.map(() => 2));
    // The choice is remembered; narrow windows keep the stacked layout.
    await page.reload();
    await expect(page.locator(".compare-row")).toHaveCount(2);
    await page.setViewportSize({ width: 600, height: 1000 });
    await expect(page.locator(".compare-row")).toHaveCount(0);
    await expect(toggle).toHaveCount(0);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
