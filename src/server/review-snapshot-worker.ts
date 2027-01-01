import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { ReviewSnapshot } from './ai-review.ts';
import { isCover } from './library-pdf-title.ts';

const { pdf, key, frontPages, engine } = workerData as { pdf: string; key?: string; frontPages?: number; engine: string };
const { PdfDocument }: typeof import('../../engine/src/render/pdf.ts') = await import(pathToFileURL(path.join(engine, 'src/render/pdf.ts')).href);
const bytes = fs.readFileSync(pdf);
const document = new PdfDocument(bytes);
const lines: ReviewSnapshot['lines'] = [];
try {
  const count = Math.min(document.length, frontPages ?? Infinity);
  for (let index = 0; index < count; index++) {
    const start = lines.length;
    const page = document.page(index), [left, top] = page.bounds;
    for (const [number, line] of page.lines.entries()) {
      let text = line.text.trim();
      if (!text) continue;
      const [x0, y0, x1, y1] = line.rect;
      // On book covers PDFium can interleave the letters of a large title
      // and its smaller subtitle. Keep review anchors untouched.
      if (frontPages && y1 - y0 > page.height * .1 && x1 - x0 > page.width * .25) {
        const baselines = new Map<number, string>();
        for (const char of line.chars) {
          const y = Math.round(char.origin?.[1] ?? y0);
          baselines.set(y, (baselines.get(y) ?? '') + char.text);
        }
        if (baselines.size === 2) text = [...baselines].sort(([a], [b]) => a - b).map(([, part]) => part.trim()).join(': ');
      }
      const rect = [(x0 - left) / page.width, (y0 - top) / page.height, (x1 - left) / page.width, (y1 - top) / page.height]
        .map(value => Math.max(0, Math.min(1, value))) as ReviewSnapshot['lines'][number]['rect'];
      if (rect[2] <= rect[0] || rect[3] <= rect[1]) continue;
      lines.push({ id: `p${index + 1}-l${number + 1}`, page: index, text, rect });
    }
    if (frontPages && !isCover(lines.slice(start))) break;
  }
  if (!lines.length) throw new Error('This PDF has no selectable text to review.');
  parentPort!.postMessage({ key: key ?? createHash('sha256').update(bytes).digest('hex').slice(0, 16), lines } satisfies ReviewSnapshot);
} finally { document.close(); }
