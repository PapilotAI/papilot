import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("initializes PDFium with a non-ASCII Node entry point", () => {
  const moduleUrl = new URL("../../src/render/pdfium.ts", import.meta.url).href;
  const script = `
    process.argv[1] = "C:/\\u4e2d\\u6587/cli.js";
    await import(${JSON.stringify(moduleUrl)});
  `;
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", script],
    { encoding: "utf8", timeout: 15000 },
  );
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
}, 20000);
