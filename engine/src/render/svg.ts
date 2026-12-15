import fs from "node:fs";
import type { Rect } from "../types.ts";

interface HayroExports {
  memory: WebAssembly.Memory;
  wasm_alloc(len: number): number;
  wasm_dealloc(ptr: number, len: number): void;
  doc_open(ptr: number, len: number): number;
  doc_close(handle: number): void;
  page_svg(handle: number, pageIndex: number): number;
  output_ptr(): number;
  clear_output(): void;
}

let exports: HayroExports | undefined;

function hayro(): HayroExports {
  if (!exports) {
    const bytes = fs.readFileSync(new URL("./hayro-svg.wasm", import.meta.url));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    exports = instance.exports as unknown as HayroExports;
  }
  return exports;
}

export function openSvgDocument(bytes: Uint8Array): number {
  const api = hayro();
  const ptr = api.wasm_alloc(bytes.length);
  if (!ptr) throw new Error("hayro-svg could not allocate document bytes");
  try {
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
    const handle = api.doc_open(ptr, bytes.length);
    if (handle < 0) throw new Error("hayro-svg could not open PDF document");
    return handle;
  } finally {
    api.wasm_dealloc(ptr, bytes.length);
  }
}

export function closeSvgDocument(handle: number) {
  if (handle >= 0) hayro().doc_close(handle);
}

export function renderPageSvg(handle: number, pageIndex: number): string {
  const api = hayro();
  const length = api.page_svg(handle, pageIndex);
  if (length < 0)
    throw new Error(`hayro-svg could not render page ${pageIndex + 1}`);
  try {
    return Buffer.from(api.memory.buffer, api.output_ptr(), length).toString(
      "utf8",
    );
  } finally {
    api.clear_output();
  }
}

export function cropSvg(
  svg: string,
  [left, top, right, bottom]: Rect,
): string {
  const width = Math.round((right - left) * 1000) / 1000,
    height = Math.round((bottom - top) * 1000) / 1000,
    x = Math.round(left * 1000) / 1000,
    y = Math.round(top * 1000) / 1000,
    end = svg.indexOf(">");
  if (end < 0) return svg;
  const selfClosing = svg[end - 1] === "/";
  const open = svg
    .slice(0, selfClosing ? end - 1 : end)
    .replace(/\s+(?:viewBox|width|height)="[^"]*"/g, "");
  return `${open} viewBox="${x} ${y} ${width} ${height}" width="${width}" height="${height}"${selfClosing ? "/>" : ">"}${svg.slice(end + 1)}`;
}
