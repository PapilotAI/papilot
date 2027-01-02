import type { PDFPage } from 'pdf-lib';
import type { NoteGroup } from '../note-groups.ts';

// Page geometry and colors of PDF annotations. The server loads this at
// startup; pdf-lib, which is slow to load, waits until a PDF is opened.
export type Rect = [number, number, number, number];
export type Matrix = [number, number, number, number, number, number];

const POINT_HALF_X = 0.006;
const POINT_HALF_Y = 0.004;

export const round = (value: number, places = 4) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

export const apply = (m: Matrix, x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

const invert = ([a, b, c, d, e, f]: Matrix): Matrix => {
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
};

// Map between displayed crop space (origin top-left, y downward, points) and
// native PDF user space (CropBox intersected with MediaBox, accounting for
// page /Rotate 0/90/180/270).
export function geometry(page: PDFPage) {
  const crop = page.getCropBox(), media = page.getMediaBox();
  let x = Math.max(crop.x, media.x), y = Math.max(crop.y, media.y);
  let width = Math.max(0, Math.min(crop.x + crop.width, media.x + media.width) - x);
  let height = Math.max(0, Math.min(crop.y + crop.height, media.y + media.height) - y);
  if (!width || !height) ({ x, y, width, height } = media);
  const rotation = (page.getRotation().angle % 360 + 360) % 360;
  const toPdf: Matrix = rotation === 90 ? [0, 1, 1, 0, x, y]
    : rotation === 180 ? [-1, 0, 0, 1, x + width, y]
    : rotation === 270 ? [0, -1, -1, 0, x + width, y + height]
    : [1, 0, 0, -1, x, y + height];
  const fromPdf = invert(toPdf);
  return rotation % 180 ? { w: height, h: width, rotation, toPdf, fromPdf } : { w: width, h: height, rotation, toPdf, fromPdf };
}

export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
export const clamp01 = (value: number) => clamp(value, 0, 1);

export function pdfRectToNormalized(raw: number[], w: number, h: number, fromPdf: Matrix): Rect | null {
  if (raw.length < 4 || w <= 0 || h <= 0) return null;
  const [x1, y1, x2, y2] = raw;
  const corners = [
    apply(fromPdf, x1, y1),
    apply(fromPdf, x2, y1),
    apply(fromPdf, x1, y2),
    apply(fromPdf, x2, y2),
  ];
  const minX = clamp01(Math.min(...corners.map(p => p[0])) / w);
  const maxX = clamp01(Math.max(...corners.map(p => p[0])) / w);
  const minY = clamp01(Math.min(...corners.map(p => p[1])) / h);
  const maxY = clamp01(Math.max(...corners.map(p => p[1])) / h);
  if (maxX <= minX || maxY <= minY) return null;
  return [round(minX, 6), round(minY, 6), round(maxX, 6), round(maxY, 6)];
}

export function boundingRect(rects: Rect[]): Rect {
  return [
    Math.min(...rects.map(r => r[0])),
    Math.min(...rects.map(r => r[1])),
    Math.max(...rects.map(r => r[2])),
    Math.max(...rects.map(r => r[3])),
  ];
}

export function pointRectFromCenter(cx: number, cy: number): Rect {
  const x0 = clamp(cx - POINT_HALF_X, 0, 1 - POINT_HALF_X * 2);
  const y0 = clamp(cy - POINT_HALF_Y, 0, 1 - POINT_HALF_Y * 2);
  return [round(x0, 6), round(y0, 6), round(x0 + POINT_HALF_X * 2, 6), round(y0 + POINT_HALF_Y * 2, 6)];
}

export function pointRectFromNormalized(rect: Rect): Rect {
  return pointRectFromCenter((rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2);
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0)
    : max === g ? (b - r) / d + 2
    : (r - g) / d + 4;
  h *= 60;
  return [h, s, l];
}

// Gracefully map external RGB /C colors to a Papilot color group only when the
// color clearly belongs to a group hue (leaving blues, grays, blacks, whites
// and strikeout reds ungrouped rather than forcing them into a group).
export function inferGroupFromColor(color: number[] | null, subtype: string): NoteGroup | undefined {
  if (!color || color.length !== 3) return undefined;
  const [r, g, b] = color.map(clamp01);
  const [h, s, l] = rgbToHsl(r, g, b);
  if (s < 0.25 || l < 0.15 || l > 0.94) return undefined;
  if (h >= 175 && h <= 255) return undefined; // Blue/cyan stays ungrouped
  if (h < 18 || h >= 330) return subtype === 'StrikeOut' ? undefined : 'red';
  if (h < 42) return 'orange';
  if (h < 75) return 'yellow';
  if (h < 175) return 'green';
  return 'purple';
}
