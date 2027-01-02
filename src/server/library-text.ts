import pkg from '../../package.json' with { type: 'json' };
import type { ReviewSnapshot } from './ai-review.ts';

// Bump the suffix when the line extractor changes independently of PDFium.
export const extractor = 'pdfium-' + pkg.dependencies['@embedpdf/pdfium'] + '-1';

/** Both the reader and the index use this disposable on-disk snapshot. */
export function validText(value: unknown): value is ReviewSnapshot {
  const snapshot = value as ReviewSnapshot | null;
  return Array.isArray(snapshot?.lines) && snapshot.lines.every(line =>
    typeof line?.id === 'string' && typeof line.text === 'string' &&
    Number.isSafeInteger(line.page) && line.page >= 0 && line.page < 0xffffffff &&
    Array.isArray(line.rect) && line.rect.length === 4 && line.rect.every(Number.isFinite));
}
