import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { parseSyncTeX } from './synctex.ts';

interface Result { type: 'result'; id: string; success: boolean; pdf?: ArrayBuffer; synctex?: ArrayBuffer; log: string; error?: string }
interface Progress { type: 'progress'; id: string; phase: 'init' | 'download' | 'compile'; message: string; percent?: number }
type Message = { type: 'ready' } | Progress | Result;
declare global { interface Window { __papilotDemoCompilerUrl?: string } }

export async function paperAsset(name: string) {
  const response = await fetch(import.meta.env.BASE_URL + 'paper-assets/' + name);
  if (!response.ok) throw new Error(`Cannot load ${name} (${response.status}).`);
  return response;
}

async function readPdf(pdf: ArrayBuffer, synctex?: ArrayBuffer) {
  const { getDocument } = await import('pdfjs-dist');
  // PDF.js transfers the buffer to its worker. Keep the immutable blob for the viewer.
  const blob = new Blob([pdf], { type: 'application/pdf' }), key = bytesToHex(sha256(new Uint8Array(pdf)));
  const task = getDocument({ data: new Uint8Array(pdf) });
  const pages: [number, number][] = [];
  try {
    const document = await task.promise;
    for (let i = 1; i <= document.numPages; i++) {
      const { width, height } = (await document.getPage(i)).getViewport({ scale: 1 });
      pages.push([width, height]);
    }
  } finally { await task.destroy(); }
  const stream = synctex && typeof DecompressionStream !== 'undefined' && new Blob([synctex]).stream().pipeThrough(new DecompressionStream('gzip'));
  const sync = stream ? parseSyncTeX(await new Response(stream).text(), pages) : null;
  return { key, pages, blob, sync };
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
