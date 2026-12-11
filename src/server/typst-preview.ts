import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProblem } from '../shared.ts';
import { typstProblems } from './build-problems.ts';
import { relativeInside } from './note-location.ts';

const MAX_TEXT_BYTES = 2_000_000;
const MAX_PDF_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export type TypstPreviewResult =
  | { ok: true; pdf: Buffer }
  | { ok: false; aborted?: boolean; error?: string; problems?: BuildProblem[] };

const inFlight = new Map<string, AbortController>();

function safeProjectRelative(root: string, file: string): string {
  const normalized = file.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) throw Object.assign(new Error('Invalid file path.'), { statusCode: 400 });
  const resolved = path.resolve(root, normalized);
  const rel = relativeInside(root, resolved);
  if (rel === null) throw Object.assign(new Error('Invalid file path.'), { statusCode: 400 });
  // Reject symlinks escaping the project root when the target already exists.
  if (fs.existsSync(resolved)) {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(resolved);
    if (relativeInside(realRoot, realTarget) === null) {
      throw Object.assign(new Error('Invalid file path.'), { statusCode: 400 });
    }
  }
  return rel;
}

/** Builds a lightweight overlay of `root` where only `relFile` holds `text`,
 *  using hard links (zero extra bytes, valid inside Typst's `--root` sandbox)
 *  with a copy fallback across devices. Multi-file Typst projects (#include /
 *  #import) compile unsaved edits without touching the user's repository. */
function makeOverlay(root: string, relFile: string, text: string): string {
  const overlay = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-typst-live-'));
  const targetRel = relFile.split('/');
  const populate = (srcDir: string, dstDir: string, depth: number, onPath: boolean) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(srcDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const from = path.join(srcDir, entry.name);
      const to = path.join(dstDir, entry.name);
      const matchesSegment = onPath && entry.name === targetRel[depth];
      if (matchesSegment && depth === targetRel.length - 1) continue;
      if (entry.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        populate(from, to, depth + 1, matchesSegment);
      } else if (entry.isFile()) {
        try { fs.linkSync(from, to); }
        catch { try { fs.copyFileSync(from, to); } catch { /* ignore unreadable */ } }
      }
    }
  };
  populate(root, overlay, 0, true);
  const dstLeaf = path.join(overlay, ...targetRel);
  fs.mkdirSync(path.dirname(dstLeaf), { recursive: true });
  fs.writeFileSync(dstLeaf, text, 'utf8');
  return overlay;
}

/** Compiles an unsaved Typst editor buffer directly to PDF bytes in memory
 *  without writing to the project folder or waiting for a full build + map.
 *  Cancels any older in-flight live compile for the same project. */
export async function compileTypstPreview(options: {
  projectId: string;
  root: string;
  document: string;
  file: string;
  text: string;
  signal?: AbortSignal;
}): Promise<TypstPreviewResult> {
  const { projectId, root, text, signal } = options;
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw Object.assign(new Error('This source file is too large for live preview.'), { statusCode: 400 });
  }
  const main = safeProjectRelative(root, options.document);
  if (!/\.typ$/i.test(main)) {
    throw Object.assign(new Error('Live preview is available for Typst documents only.'), { statusCode: 400 });
  }
  const file = safeProjectRelative(root, options.file);

  inFlight.get(projectId)?.abort();
  const controller = new AbortController();
  inFlight.set(projectId, controller);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  const useStdin = file === main && !main.includes('/');
  let overlay: string | null = null;
  try {
    if (controller.signal.aborted) return { ok: false, aborted: true };
    const compileRoot = useStdin ? root : (overlay = makeOverlay(root, file, text));
    const inputArg = useStdin ? '-' : (main.startsWith('-') ? './' + main : main);
    const args = ['compile', '--root', compileRoot, '--diagnostic-format', 'short', '-f', 'pdf', inputArg, '-'];

    return await new Promise<TypstPreviewResult>(resolve => {
      let settled = false;
      const done = (result: TypstPreviewResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', killChild);
        resolve(result);
      };

      const child = spawn('typst', args, {
        cwd: compileRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const killChild = () => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        done({ ok: false, aborted: true });
      };
      controller.signal.addEventListener('abort', killChild, { once: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        done({ ok: false, error: 'Typst live preview timed out.' });
      }, TIMEOUT_MS);

      const chunks: Buffer[] = [];
      let pdfBytes = 0;
      let overflowed = false;
      let stderr = '';

      child.stdout.on('data', (chunk: Buffer) => {
        pdfBytes += chunk.length;
        if (pdfBytes <= MAX_PDF_BYTES) chunks.push(chunk);
        else { overflowed = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 64_000) stderr += chunk.toString('utf8');
      });
      child.on('error', err => {
        if (controller.signal.aborted) { done({ ok: false, aborted: true }); return; }
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
        done({ ok: false, error: missing ? 'Typst was not found.' : err.message });
      });
      child.on('close', code => {
        if (controller.signal.aborted) { done({ ok: false, aborted: true }); return; }
        if (overflowed) { done({ ok: false, error: 'Preview PDF exceeded the size limit.' }); return; }
        if (code === 0 && chunks.length > 0) {
          done({ ok: true, pdf: Buffer.concat(chunks) });
          return;
        }
        const rawLines = stderr.split(/\r?\n/).map(line => useStdin ? line.replace(/^<stdin>:/, `${main}:`) : line);
        const problems = typstProblems(rawLines, { cwd: compileRoot, root: compileRoot, sourceDir: '' })
          .map(({ source: _source, ...problem }) => problem);
        done({
          ok: false,
          problems,
          error: problems[0]?.message || rawLines.filter(Boolean).slice(-1)[0] || 'Typst failed to compile.',
        });
      });

      if (useStdin) {
        child.stdin.on('error', () => { /* child may exit early on syntax error */ });
        child.stdin.end(text, 'utf8');
      } else {
        child.stdin.end();
      }
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (inFlight.get(projectId) === controller) inFlight.delete(projectId);
    if (overlay) {
      await fs.promises.rm(overlay, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
