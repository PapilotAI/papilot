import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { BaseCanvasFactory } from 'pdfjs-dist/types/src/display/canvas_factory';
import type { Annotation } from '../../shared.ts';
import { mergeLines, type Rect } from '../note-geometry.ts';
import { parseSyncTeX } from './synctex.ts';

interface Result { type: 'result'; id: string; success: boolean; pdf?: ArrayBuffer; synctex?: ArrayBuffer; log: string; error?: string }
interface Progress { type: 'progress'; id: string; phase: 'init' | 'download' | 'compile'; percent?: number }
type Message = { type: 'ready' } | Progress | Result;
declare global { interface Window { __papilotDemoCompilerUrl?: string } }

export async function paperAsset(name: string) {
  const response = await fetch(import.meta.env.BASE_URL + 'paper-assets/' + name);
  if (!response.ok) throw new Error(`Cannot load ${name} (${response.status}).`);
  return response;
}

export interface TextSpan { str: string; rect: Rect }
const tokens = (text: string) => text.matchAll(/[\p{L}\p{M}\p{N}]+|\S/gu);
const unit = (value: number) => Math.min(1, Math.max(0, value));

export function projectNote(note: Annotation, key: string, text: TextSpan[][]) {
  if (note.key === key || !text.length) return note;
  const quote = Array.from(tokens(note.quote.normalize('NFKC').replace('‸', ' ')), match => match[0]);
  if (!quote.length) return note;
  let best = note, distance = Infinity;
  for (const [page, spans] of text.entries()) {
    for (let i = 0; i <= spans.length - quote.length; i++) {
      if (!quote.every((word, j) => spans[i + j].str === word)) continue;
      const [x, y] = spans[i].rect;
      const score = (page === note.page ? 0 : 2) + Math.hypot(x - note.rect[0], y - note.rect[1]);
      if (score >= distance) continue;
      distance = score;
      const rects = mergeLines(spans.slice(i, i + quote.length).map(span => span.rect));
      const rect = rects.reduce<Rect>(([l, t, r, b], [x0, y0, x1, y1]) =>
        [Math.min(l, x0), Math.min(t, y0), Math.max(r, x1), Math.max(b, y1)], rects[0]);
      best = { ...note, key, page, rect, rects };
    }
  }
  return best;
}

export async function readPdf(pdf: ArrayBuffer, synctex?: ArrayBuffer) {
  const { getDocument } = await import('pdfjs-dist');
  // PDF.js transfers the buffer to its worker. Keep the immutable blob for the viewer.
  const blob = new Blob([pdf], { type: 'application/pdf' }), key = bytesToHex(sha256(new Uint8Array(pdf)));
  const task = getDocument({ data: new Uint8Array(pdf) });
  const pages: [number, number][] = [], text: TextSpan[][] = [];
  try {
    const document = await task.promise;
    // PDF.js can return a whole line as one item. Scale proportional word
    // advances to its measured width so a short quote selects only its words.
    const ctx: CanvasRenderingContext2D = (document.canvasFactory as BaseCanvasFactory).create(1, 1).context;
    ctx.font = '100px serif';
    for (let i = 1; i <= document.numPages; i++) {
      const page = await document.getPage(i), viewport = page.getViewport({ scale: 1 });
      const { width, height } = viewport, spans: TextSpan[] = [];
      pages.push([width, height]);
      const { items, styles } = await page.getTextContent();
      for (const item of items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const [left, baseline] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        const style = styles[item.fontName], str = item.str.normalize('NFKC');
        const top = unit((baseline - item.height * style.ascent) / height);
        const bottom = unit((baseline - item.height * style.descent) / height);
        const advance = ctx.measureText(str).width;
        if (!advance) continue;
        const scale = item.width / advance;
        const x = (end: number) => unit((left + ctx.measureText(str.slice(0, end)).width * scale) / width);
        for (const match of tokens(str)) {
          spans.push({ str: match[0], rect: [x(match.index), top, x(match.index + match[0].length), bottom] });
        }
      }
      text.push(spans);
    }
  } finally { await task.destroy(); }
  let sync = null;
  if (synctex?.byteLength && typeof DecompressionStream !== 'undefined') {
    try {
      const stream = new Blob([synctex]).stream().pipeThrough(new DecompressionStream('gzip'));
      sync = parseSyncTeX(await new Response(stream).text(), pages);
    } catch { /* Source navigation is optional. Keep the PDF and its log. */ }
  }
  return { key, pages, blob, sync, text };
}

export function createCompiler() {
  const url = new URL(window.__papilotDemoCompilerUrl || import.meta.env.VITE_PLAYGROUND_COMPILER_URL || 'https://papilotai.github.io/texlyre-busytex/embed.html', location.href);
  const frame = document.createElement('iframe');
  frame.title = 'LaTeX compiler';
  frame.hidden = true;
  frame.src = url.href;
  let active: { id: string; progress: (message: Progress) => void; finish: (result?: Result) => void } | undefined;
  let ready!: () => void;
  const loaded = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The LaTeX compiler did not load.')), 30000);
    ready = () => { clearTimeout(timer); resolve(); };
  });
  function receive({ source, origin, data }: MessageEvent<Message>) {
    if (source !== frame.contentWindow || origin === 'null' || origin !== url.origin || !data) return;
    if (data.type === 'ready') ready();
    else if (active && data.id === active.id) {
      if (data.type === 'progress') active.progress(data);
      if (data.type === 'result') active.finish(data);
    }
  }
  window.addEventListener('message', receive);
  document.body.append(frame);
  const send = (message: unknown) => frame.contentWindow!.postMessage(message, url.origin);
  function cancel() {
    if (!active) return;
    send({ type: 'cancel', id: active.id });
    active.finish();
    active = undefined;
  }
  const inputs = ['wordmark.pdf', 'agents.pdf', 'agents.tex', 'review.png', 'notes.png'];
  const assets = Promise.all(inputs.map(async name => ({
    path: 'assets/' + name, content: await (await paperAsset(name)).arrayBuffer(),
  })));
  async function compile(id: string, files: Record<string, string>, progress: (message: Progress) => void) {
    cancel();
    const result = new Promise<Result | undefined>(finish => { active = { id, progress, finish }; });
    const [images] = await Promise.all([assets, loaded]);
    if (active?.id !== id) return;
    const { 'main.tex': input, ...other } = files;
    const additionalFiles = [
      ...images.filter(item => !Object.hasOwn(other, item.path)),
      ...Object.entries(other).map(([path, content]) => ({ path, content })),
    ];
    send({ type: 'compile', id, input, additionalFiles });
    const answer = await result;
    if (!answer) return;
    const document = answer.success && answer.pdf ? await readPdf(answer.pdf, answer.synctex) : null;
    if (active?.id !== id) return;
    active = undefined;
    return { document, log: answer.log, error: answer.error };
  }
  function dispose() {
    cancel();
    ready();
    frame.remove();
    window.removeEventListener('message', receive);
  }
  return { compile, cancel, dispose };
}
