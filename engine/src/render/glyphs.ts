import { createHash } from "node:crypto";
import { bitmapBytes, buffer, pdf, view } from "./pdfium.ts";
import type { Rect } from "../types.ts";

export const TEXT = 1,
  PATH = 2,
  IMAGE = 3,
  FORM = 5;
export type Matrix = [number, number, number, number, number, number];
export function point(
  [a, b, c, d, e, f]: Matrix,
  x: number,
  y: number,
): [number, number] {
  return [a * x + c * y + e, b * x + d * y + f];
}
function compose(parent: Matrix, [a, b, c, d, e, f]: Matrix): Matrix {
  const [u, v, w, z] = parent;
  return [
    u * a + w * b,
    v * a + z * b,
    u * c + w * d,
    v * c + z * d,
    ...point(parent, e, f),
  ];
}
export function transform(m: Matrix, [l, b, r, t]: Rect): Rect {
  const corners = [
      point(m, l, b),
      point(m, l, t),
      point(m, r, b),
      point(m, r, t),
    ],
    x = corners.map((p) => p[0]),
    y = corners.map((p) => p[1]);
  return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
}

// PDFium reports object bounds in the enclosing Form's coordinates. Text-page
// coordinates already include the Forms, but still need the page transform.
export function pageMatrix(page: number): Matrix {
  return buffer(16, (ptr) => {
    pdf.FPDF_GetPageBoundingBox(page, ptr);
    const [l, t, r, b] = new Float32Array(view(ptr).buffer, ptr, 4);
    switch (pdf.FPDFPage_GetRotation(page)) {
      case 1:
        return [0, 1, 1, 0, -b, -l];
      case 2:
        return [-1, 0, 0, 1, r, -b];
      case 3:
        return [0, -1, -1, 0, t, r];
      default:
        return [1, 0, 0, -1, -l, t];
    }
  });
}
export interface PageObject {
  id: number;
  type: number;
  rect: Rect;
  frame: Rect;
  matrix: Matrix;
  parent: Matrix;
}
export function pageObjects(page: number, bounds: Rect, matrix: Matrix) {
  const objects: PageObject[] = [];
  buffer(24, (ptr) => {
    function visit(parent: number, m: Matrix, frame: Rect) {
      const count = parent
        ? pdf.FPDFFormObj_CountObjects(parent)
        : pdf.FPDFPage_CountObjects(page);
      for (let i = 0; i < count; i++) {
        const id = parent
            ? pdf.FPDFFormObj_GetObject(parent, i)
            : pdf.FPDFPage_GetObject(page, i),
          type = pdf.FPDFPageObj_GetType(id);
        pdf.FPDFPageObj_GetBounds(id, ptr, ptr + 4, ptr + 8, ptr + 12);
        const [l, b, r, t] = new Float32Array(view(ptr).buffer, ptr, 4),
          rect = transform(m, [l, b, r, t]);
        pdf.FPDFPageObj_GetMatrix(id, ptr);
        const local = Array.from(
            new Float32Array(view(ptr).buffer, ptr, 6),
          ) as Matrix,
          matrix = compose(m, local);
        if (type === FORM) visit(id, matrix, rect);
        else objects.push({ id, type, rect, frame, matrix, parent: m });
      }
    }
    visit(0, matrix, bounds);
  });
  return objects;
}

function color(id: number, stroke: boolean, p: number) {
  const get = stroke
    ? pdf.FPDFPageObj_GetStrokeColor
    : pdf.FPDFPageObj_GetFillColor;
  if (get(id, p, p + 4, p + 8, p + 12))
    return Array.from(new Uint32Array(view(p).buffer, p, 4));
}
export function darkDrawing({ type, id }: PageObject) {
  if (type === IMAGE) return true;
  if (type !== PATH) return false;
  return buffer(16, (p) => {
    pdf.FPDFPath_GetDrawMode(id, p, p + 4);
    const fill = view(p).getInt32(0, true),
      stroke = view(p).getInt32(4, true);
    return [false, true].some((s) => {
      if (!(s ? stroke : fill)) return false;
      const c = color(id, s, p);
      return c && c[3] && 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2] < 204;
    });
  });
}

function localMatrix(parent: Matrix): Matrix {
  const [a, b, c, d, e, f] = parent,
    det = a * d - b * c;
  return [
    d / det,
    b / det,
    -c / det,
    -a / det,
    (c * f - d * e) / det,
    (a * f - b * e) / det,
  ];
}

export function hasGlyphInk(
  document: number,
  page: number,
  object: PageObject,
  box: Rect,
) {
  const bitmap = pdf.FPDFTextObj_GetRenderedBitmap(document, page, object.id, 1);
  if (!bitmap) return false;
  try {
    const local = localMatrix(object.parent),
      rect = transform(local, object.rect),
      [l, b, r, t] = transform(local, box),
      width = pdf.FPDFBitmap_GetWidth(bitmap),
      height = pdf.FPDFBitmap_GetHeight(bitmap),
      stride = pdf.FPDFBitmap_GetStride(bitmap),
      pixels = bitmapBytes(bitmap),
      left = Math.max(0, Math.floor(l) - Math.floor(rect[0]) - 1),
      right = Math.min(width, Math.ceil(r) - Math.floor(rect[0]) + 1),
      top = Math.max(0, Math.floor(b) - Math.floor(rect[1]) - 1),
      bottom = Math.min(height, Math.ceil(t) - Math.floor(rect[1]) + 1);
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++)
        if (pixels[y * stride + x * 4 + 3]) return true;
    return false;
  } finally {
    pdf.FPDFBitmap_Destroy(bitmap);
  }
}

// A Unicode value need not identify the painted glyph. Sample the actual
// text object, including custom encodings, Type 3 fonts and missing mappings.
export function glyphShapes(
  document: number,
  page: number,
  object: PageObject,
  boxes: Rect[],
) {
  const { id, matrix, parent } = object;
  // The text bitmap is local to its enclosing Form (before page rotation).
  // Invert the parent transform and flip the PDF y axis for its scanlines.
  const local = localMatrix(parent);
  const rect = transform(local, object.rect);
  const attributes = buffer(16, (p) => {
    pdf.FPDFTextObj_GetFontSize(id, p);
    const size = view(p).getFloat32(0, true);
    pdf.FPDFPageObj_GetStrokeWidth(id, p);
    const stroke = view(p).getFloat32(0, true);
    return [
      matrix.slice(0, 4),
      size,
      pdf.FPDFTextObj_GetTextRenderMode(id),
      stroke,
      color(id, false, p),
      color(id, true, p),
    ];
  });
  const bitmap = pdf.FPDFTextObj_GetRenderedBitmap(document, page, id, 3);
  if (!bitmap) return boxes.map(() => JSON.stringify([attributes, 0, 0, ""]));
  try {
    const width = pdf.FPDFBitmap_GetWidth(bitmap),
      height = pdf.FPDFBitmap_GetHeight(bitmap),
      stride = pdf.FPDFBitmap_GetStride(bitmap),
      pixels = bitmapBytes(bitmap);
    return boxes.map((box) => {
      const [l, b, r, t] = transform(local, box);
      const left = Math.max(0, Math.floor(l * 3) - Math.floor(rect[0] * 3) - 1),
        right = Math.min(width, Math.ceil(r * 3) - Math.floor(rect[0] * 3) + 1),
        top = Math.max(0, Math.floor(b * 3) - Math.floor(rect[1] * 3) - 1),
        bottom = Math.min(
          height,
          Math.ceil(t * 3) - Math.floor(rect[1] * 3) + 1,
        );
      // Discard transparent padding: the bitmap grid is rounded outwards
      // for the entire run and its edge shifts when surrounding text wraps.
      let x0 = right,
        x1 = left,
        y0 = bottom,
        y1 = top;
      for (let y = top; y < bottom; y++)
        for (let x = left; x < right; x++) {
          if (!pixels[y * stride + x * 4 + 3]) continue;
          x0 = Math.min(x0, x);
          x1 = Math.max(x1, x + 1);
          y0 = Math.min(y0, y);
          y1 = Math.max(y1, y + 1);
        }
      const hash = createHash("sha256");
      for (let y = y0; y < y1; y++)
        hash.update(pixels.subarray(y * stride + x0 * 4, y * stride + x1 * 4));
      return JSON.stringify([
        attributes,
        x1 - x0,
        y1 - y0,
        hash.digest("base64"),
      ]);
    });
  } finally {
    pdf.FPDFBitmap_Destroy(bitmap);
  }
}
