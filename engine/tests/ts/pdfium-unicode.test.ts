import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { pdfBytes } from "../pdf.ts";

it.each(["paper", "论文"])(
  "renders a PDF from a Node entry point under %s",
  (name) => {
    const dir = mkdtempSync(path.join(tmpdir(), `papilot-${name}-`));
    try {
      const entry = path.join(dir, "render.mjs");
      const input = path.join(dir, "page.pdf");
      // One black pixel on the left, one white pixel on the right.
      writeFileSync(input, pdfBytes(["0 0 1 1 re f"], [2, 1]));
      const moduleUrl = new URL("../../src/render/pdf.ts", import.meta.url);
      writeFileSync(entry, `
        import { PdfDocument } from ${JSON.stringify(moduleUrl.href)};
        const doc = new PdfDocument(process.argv[2]);
        try {
          const page = doc.page(0);
          process.stdout.write(page.raster(page.bounds, 1).pixels);
        } finally {
          doc.close();
        }
      `);
      const result = spawnSync(process.execPath, ["--import", "tsx", entry, input], {
        timeout: 15000,
      });
      if (result.error) throw result.error;
      expect(result.status, result.stderr.toString()).toBe(0);
      expect([...result.stdout]).toEqual([0, 0, 0, 255, 255, 255]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20000,
);
