// Benchmarks concurrent LaTeX compilation across four execution paths:
//   1. papilot-builder    Real Papilot Builder (adaptive pool + latexmk)
//   2. latexmk-parallel   Unthrottled warm incremental latexmk (all N jobs in parallel)
//   3. pdflatex-direct    Unthrottled warm 1-pass pdflatex (skipping latexmk Perl overhead)
//   4. pdflatex-fmt       Unthrottled warm 1-pass pdflatex with precompiled preamble (.fmt)
//
// Usage:
//   node --import tsx scripts/bench-compile.ts [--paper DIR] [--file RELPATH] [--concurrency 1,2,4,6,8] [--json PATH]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { Builder } from '../engine/src/core/build.ts';
import { loadProject, writeSettings } from '../engine/src/core/config.ts';
import { Repo } from '../engine/src/core/git.ts';
import { poolSlots } from '../engine/src/core/pool.ts';
import { PdfDocument } from '../engine/src/render/pdf.ts';

const execFileAsync = promisify(execFile);

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const paper = path.resolve(get('--paper') || path.join(process.cwd(), 'examples', 'papilot-paper'));
  const file = get('--file');
  const concurrency = (get('--concurrency') || '1,2,4,6,8')
    .split(',')
    .map(v => Number(v.trim()))
    .filter(v => Number.isInteger(v) && v > 0);
  const jsonPath = get('--json');
  return { paper, file, concurrency: concurrency.length ? concurrency : [1, 2, 4, 6, 8], jsonPath };
}

function isStrictlyInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** Validates that `rel` resolves to a regular, non-symlink file inside `root`
 *  before writing, guaranteeing the benchmark can never overwrite files outside
 *  its disposable temporary copy. */
function safeWriteInside(root: string, rel: string, content: string): void {
  const realRoot = fs.realpathSync(root);
  const target = path.resolve(realRoot, rel);
  if (!isStrictlyInside(realRoot, target)) {
    throw new Error(`Refusing to write outside disposable benchmark directory: ${rel}`);
  }
  const lstat = fs.lstatSync(target);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`Refusing to overwrite symlink or non-file target: ${rel}`);
  }
  const realTarget = fs.realpathSync(target);
  if (!isStrictlyInside(realRoot, realTarget)) {
    throw new Error(`Resolved target escapes disposable benchmark directory: ${rel}`);
  }
  fs.writeFileSync(realTarget, content);
}

function findEditableFile(paperRoot: string, docDir: string, mainBase: string, explicit?: string): string {
  const realRoot = fs.realpathSync(paperRoot);
  const verify = (rel: string): string => {
    const target = path.resolve(realRoot, rel);
    if (!isStrictlyInside(realRoot, target)) {
      throw new Error(`Editable file escapes paper directory: ${rel}`);
    }
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Editable file must be a regular file inside the paper copy: ${rel}`);
    }
    return path.relative(realRoot, target);
  };
  if (explicit) return verify(explicit);
  const docPrefix = docDir && docDir !== '.' ? docDir : '';
  const candidateRel = path.join(docPrefix, 'sections', '01-introduction.tex');
  if (fs.existsSync(path.join(realRoot, candidateRel))) return verify(candidateRel);
  const mainPath = path.join(realRoot, docPrefix, mainBase);
  const mainText = fs.readFileSync(mainPath, 'utf8');
  const match = mainText.match(/\\(?:input|include)\{([^}]+)\}/);
  if (match) {
    const rel = match[1].endsWith('.tex') ? match[1] : `${match[1]}.tex`;
    const resolved = path.resolve(path.dirname(mainPath), rel);
    if (isStrictlyInside(realRoot, resolved) && fs.existsSync(resolved)) {
      return verify(path.relative(realRoot, resolved));
    }
  }
  return verify(path.join(docPrefix, mainBase));
}

function injectProseEdit(content: string, marker: string): string {
  // Fixed-length wording replacement keeps incremental edits single-pass across all modes.
  if (content.includes('small decisions.')) {
    return content.replace('small decisions.', `small choices (${marker}).`);
  }
  const snippet = `\n% bench-${marker}\nBenchmark iteration ${marker}.\n`;
  const endDoc = content.lastIndexOf('\\end{document}');
  if (endDoc >= 0) return content.slice(0, endDoc) + snippet + content.slice(endDoc);
  return content + snippet;
}

const INHERITED_GIT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
];

function clearInheritedGitEnv() {
  for (const key of INHERITED_GIT_ENV) delete process.env[key];
}

function readSourceSettings(paperDir: string): Record<string, unknown> | null {
  try {
    let gitDir = path.join(paperDir, '.git');
    const stat = fs.lstatSync(gitDir);
    if (stat.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (!m) return null;
      gitDir = path.resolve(paperDir, m[1].trim());
    } else if (!stat.isDirectory()) {
      return null;
    }
    const raw = fs.readFileSync(path.join(gitDir, 'papilot', 'settings.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Awaits every sibling job to settle before rethrowing the first rejection so
 *  batch or finally cleanup never deletes working directories of running jobs. */
async function allOrSettle<T>(promises: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(promises);
  const values: T[] = [];
  for (const item of settled) {
    if (item.status === 'rejected') throw item.reason;
    values.push(item.value);
  }
  return values;
}

function copyMaterialized(src: string, dst: string) {
  const topBuild = path.resolve(src, 'build');
  fs.cpSync(src, dst, {
    recursive: true,
    dereference: true,
    filter: entry => path.basename(entry) !== '.git' && path.resolve(entry) !== topBuild,
  });
}

function cloneDir(src: string, dst: string) {
  if (process.platform === 'darwin') {
    execFileSync('cp', ['-cR', src, dst]);
    return;
  }
  fs.cpSync(src, dst, { recursive: true });
}

function verifyPdfContains(pdfPath: string, expectedText: string) {
  const doc = new PdfDocument(pdfPath);
  try {
    const text = Array.from({ length: doc.length }, (_, i) => doc.page(i).text()).join(' ').replace(/\s+/g, ' ');
    if (!text.includes(expectedText)) {
      throw new Error(`Compiled PDF ${pdfPath} did not contain expected edit marker "${expectedText}"`);
    }
  } finally {
    doc.close();
  }
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function round1(ms: number): number {
  return Math.round(ms * 10) / 10;
}

interface JobMetric {
  jobIndex: number;
  wallMs: number;
  texRunMs?: number;
  queueAndPrepMs?: number;
  texPasses?: number;
}

interface ModeResult {
  mode: string;
  concurrency: number;
  batchWallMs: number;
  throughputPerMin: number;
  minMs: number;
  p50Ms: number;
  meanMs: number;
  p95Ms: number;
  maxMs: number;
  meanTexRunMs?: number;
  meanQueueAndPrepMs?: number;
  meanPasses?: number;
  eventLoopMaxLagMs?: number;
  jobs: JobMetric[];
}

function summarize(
  mode: string,
  concurrency: number,
  batchWallMs: number,
  jobs: JobMetric[],
  eventLoopMaxLagMs?: number,
): ModeResult {
  const walls = jobs.map(j => j.wallMs).sort((a, b) => a - b);
  const sum = walls.reduce((a, b) => a + b, 0);
  const texRuns = jobs.map(j => j.texRunMs).filter((v): v is number => typeof v === 'number');
  const queues = jobs.map(j => j.queueAndPrepMs).filter((v): v is number => typeof v === 'number');
  const passes = jobs.map(j => j.texPasses).filter((v): v is number => typeof v === 'number');
  return {
    mode,
    concurrency,
    batchWallMs: round1(batchWallMs),
    throughputPerMin: Math.round((concurrency / (batchWallMs / 60000)) * 10) / 10,
    minMs: round1(walls[0] ?? 0),
    p50Ms: round1(percentile(walls, 50)),
    meanMs: round1(sum / Math.max(1, walls.length)),
    p95Ms: round1(percentile(walls, 95)),
    maxMs: round1(walls[walls.length - 1] ?? 0),
    ...(texRuns.length ? { meanTexRunMs: round1(texRuns.reduce((a, b) => a + b, 0) / texRuns.length) } : {}),
    ...(queues.length ? { meanQueueAndPrepMs: round1(queues.reduce((a, b) => a + b, 0) / queues.length) } : {}),
    ...(passes.length ? { meanPasses: Math.round((passes.reduce((a, b) => a + b, 0) / passes.length) * 100) / 100 } : {}),
    ...(eventLoopMaxLagMs !== undefined ? { eventLoopMaxLagMs: round1(eventLoopMaxLagMs) } : {}),
    jobs,
  };
}

function createLagMonitor() {
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last);
    last = now;
  }, 2);
  timer.unref();
  return {
    reset() {
      max = 0;
      last = performance.now();
    },
    read() {
      return max;
    },
    stop() {
      clearInterval(timer);
    },
  };
}

function countTexPasses(logPath: string): number {
  try {
    const text = fs.readFileSync(logPath, 'utf8');
    return (text.match(/^Running '(?:pdf|xe|lua)latex/gm) ?? []).length;
  } catch {
    return 0;
  }
}

async function main() {
  clearInheritedGitEnv();
  const { paper, file: explicitFile, concurrency, jsonPath } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(paper)) throw new Error(`Paper directory not found: ${paper}`);
  const sourceSettings = readSourceSettings(paper);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-compile-bench-'));
  const poolDir = path.join(tmpRoot, 'tex-pool');
  fs.mkdirSync(poolDir, { recursive: true });
  process.env.PAPILOT_TEX_POOL = poolDir;
  process.env.PAPILOT_DATA = path.join(tmpRoot, 'papilot-data');
  fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });

  const lag = createLagMonitor();

  try {
    const repoDir = path.join(tmpRoot, 'repo');
    copyMaterialized(paper, repoDir);

    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Papilot Bench'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'bench@papilot.ai'], { cwd: repoDir });
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-qm', 'Baseline paper'], { cwd: repoDir });
    if (sourceSettings) writeSettings(repoDir, sourceSettings);

    const repo = new Repo(repoDir);
    const project = { ...loadProject(repoDir), compiler: 'latexmk' as const };
    const docDir = project.doc_dir || '';
    const mainBase = path.posix.basename(project.main);
    const jobName = path.posix.basename(mainBase, '.tex');
    const editRel = findEditableFile(repoDir, docDir, mainBase, explicitFile);
    const baseRev = repo.rev('HEAD');
    const baseEditContent = fs.readFileSync(path.join(repoDir, editRel), 'utf8');
    const builder = new Builder(project, repo);
    const slots = poolSlots();

    console.error(`[bench] Paper: ${paper} (docDir=${docDir || '.'}, main=${mainBase}, edit=${editRel}, engine=${project.engine})`);
    console.error(`[bench] Host: ${os.cpus().length} logical CPUs (${os.cpus()[0]?.model || 'unknown'}), Papilot pool SLOTS=${slots}`);

    // 1. Cold clean build via Papilot Builder (warms the baseline seed for incremental Builder runs)
    console.error('[bench] Running cold clean build (Papilot Builder)...');
    const coldStart = performance.now();
    const seedBuild = await builder.build(baseRev, ['full'], null, { force: true });
    const coldWallMs = performance.now() - coldStart;
    const coldPasses = countTexPasses(path.join(path.dirname(seedBuild.root), 'latexmk.log'));
    console.error(`[bench] Cold build done: ${(coldWallMs / 1000).toFixed(2)}s (${coldPasses} TeX passes)`);

    // 2. Prepare a clean warmed baseline folder matching Builder's docDir
    const rawBaseDir = path.join(tmpRoot, 'raw-base');
    copyMaterialized(paper, rawBaseDir);
    const rawBaseCwd = docDir ? path.join(rawBaseDir, docDir) : rawBaseDir;
    fs.mkdirSync(path.join(rawBaseCwd, 'build'), { recursive: true });
    const engineFlag = { pdflatex: '-pdf', xelatex: '-xelatex', lualatex: '-lualatex' }[project.engine];
    console.error('[bench] Warming standalone baseline folder...');
    await execFileAsync(
      'latexmk',
      ['-norc', engineFlag, '-outdir=build', '-synctex=1', '-interaction=nonstopmode', '-f', mainBase],
      { cwd: rawBaseCwd, maxBuffer: 32 * 1024 * 1024 },
    );

    // 3. Precompile preamble (.fmt) using mylatexformat (pdfLaTeX only)
    let fmtAvailable = false;
    let fmtDumpMs = 0;
    const fmtBaseDir = path.join(tmpRoot, 'fmt-base');
    const fmtBaseCwd = docDir ? path.join(fmtBaseDir, docDir) : fmtBaseDir;
    const fmtFileBase = path.join(fmtBaseCwd, 'build', `${jobName}-preamble`);
    if (project.engine === 'pdflatex') {
      cloneDir(rawBaseDir, fmtBaseDir);
      console.error('[bench] Dumping precompiled preamble (.fmt) via mylatexformat...');
      const fmtStart = performance.now();
      try {
        await execFileAsync(
          'pdftex',
          [
            '-ini',
            '-interaction=nonstopmode',
            `-output-directory=${path.join(fmtBaseCwd, 'build')}`,
            `-jobname=${jobName}-preamble`,
            '&pdflatex',
            'mylatexformat.ltx',
            mainBase,
          ],
          { cwd: fmtBaseCwd, maxBuffer: 32 * 1024 * 1024 },
        );
        fmtDumpMs = performance.now() - fmtStart;
        if (fs.existsSync(`${fmtFileBase}.fmt`)) {
          await execFileAsync(
            'pdflatex',
            [
              `-fmt=${fmtFileBase}`,
              '-output-directory=build',
              `-jobname=${jobName}`,
              '-synctex=1',
              '-interaction=nonstopmode',
              mainBase,
            ],
            { cwd: fmtBaseCwd, maxBuffer: 32 * 1024 * 1024 },
          );
          fmtAvailable = true;
          console.error(`[bench] Preamble .fmt ready in ${(fmtDumpMs / 1000).toFixed(2)}s`);
        }
      } catch (err) {
        console.error(`[bench] Preamble .fmt unavailable for this paper: ${(err as Error).message.split('\n')[0]}`);
      }
    }

    const results: ModeResult[] = [];
    let editCounter = 0;

    function makeDistinctRevs(count: number, tag: string): { rev: string; marker: string }[] {
      const items: { rev: string; marker: string }[] = [];
      for (let i = 0; i < count; i++) {
        const marker = `${tag}-${i}-${++editCounter}`;
        execFileSync('git', ['checkout', '-q', '-B', `bench-${marker}`, baseRev], { cwd: repoDir });
        safeWriteInside(repoDir, editRel, injectProseEdit(baseEditContent, marker));
        execFileSync('git', ['add', editRel], { cwd: repoDir });
        execFileSync('git', ['commit', '-qm', `Bench edit ${marker}`], { cwd: repoDir });
        items.push({ rev: repo.rev('HEAD'), marker });
      }
      execFileSync('git', ['checkout', '-q', baseRev], { cwd: repoDir });
      return items;
    }

    for (const n of concurrency) {
      // Mode 1: Real Papilot Builder
      {
        const items = makeDistinctRevs(n, `b${n}`);
        console.error(`[bench] N=${n} | papilot-builder (SLOTS=${slots})...`);
        lag.reset();
        const batchStart = performance.now();
        const verifyTargets: { pdf: string; marker: string }[] = [];
        const jobs = await allOrSettle(
          items.map(async ({ rev, marker }, jobIndex): Promise<JobMetric> => {
            const t0 = performance.now();
            const built = await builder.build(rev, ['full'], null, { priority: 'normal' });
            const wallMs = performance.now() - t0;
            const texRunMs = built.seconds * 1000;
            const passes = countTexPasses(path.join(path.dirname(built.root), 'latexmk.log'));
            verifyTargets.push({ pdf: built.pdf, marker });
            return {
              jobIndex,
              wallMs: round1(wallMs),
              texRunMs: round1(texRunMs),
              queueAndPrepMs: round1(Math.max(0, wallMs - texRunMs)),
              texPasses: passes,
            };
          }),
        );
        const batchWallMs = performance.now() - batchStart;
        const maxLag = lag.read();
        for (const target of verifyTargets) verifyPdfContains(target.pdf, target.marker);
        results.push(summarize('papilot-builder', n, batchWallMs, jobs, maxLag));
      }

      // Mode 2: Unthrottled warm latexmk (all N parallel)
      {
        console.error(`[bench] N=${n} | latexmk-parallel...`);
        const specs = Array.from({ length: n }, (_, i) => {
          const dir = path.join(tmpRoot, `lmk-n${n}-${i}`);
          const marker = `lmk${n}-${i}`;
          cloneDir(rawBaseDir, dir);
          safeWriteInside(dir, editRel, injectProseEdit(baseEditContent, marker));
          return { dir, cwd: docDir ? path.join(dir, docDir) : dir, marker };
        });
        const batchStart = performance.now();
        const jobs = await allOrSettle(
          specs.map(async ({ cwd }, jobIndex): Promise<JobMetric> => {
            const t0 = performance.now();
            const { stdout } = await execFileAsync(
              'latexmk',
              ['-norc', engineFlag, '-outdir=build', '-synctex=1', '-interaction=nonstopmode', '-f', mainBase],
              { cwd, maxBuffer: 32 * 1024 * 1024 },
            );
            const wallMs = performance.now() - t0;
            const passes = (stdout.match(/^Running '(?:pdf|xe|lua)latex/gm) ?? []).length;
            return { jobIndex, wallMs: round1(wallMs), texPasses: passes };
          }),
        );
        const batchWallMs = performance.now() - batchStart;
        for (const spec of specs) verifyPdfContains(path.join(spec.cwd, 'build', `${jobName}.pdf`), spec.marker);
        results.push(summarize('latexmk-parallel', n, batchWallMs, jobs));
        for (const { dir } of specs) fs.rmSync(dir, { recursive: true, force: true });
      }

      // Mode 3: Unthrottled direct 1-pass pdflatex/xelatex/lualatex
      {
        console.error(`[bench] N=${n} | ${project.engine}-direct...`);
        const specs = Array.from({ length: n }, (_, i) => {
          const dir = path.join(tmpRoot, `direct-n${n}-${i}`);
          const marker = `dir${n}-${i}`;
          cloneDir(rawBaseDir, dir);
          safeWriteInside(dir, editRel, injectProseEdit(baseEditContent, marker));
          return { dir, cwd: docDir ? path.join(dir, docDir) : dir, marker };
        });
        const batchStart = performance.now();
        const jobs = await allOrSettle(
          specs.map(async ({ cwd }, jobIndex): Promise<JobMetric> => {
            const t0 = performance.now();
            await execFileAsync(
              project.engine,
              ['-output-directory=build', `-jobname=${jobName}`, '-synctex=1', '-interaction=nonstopmode', mainBase],
              { cwd, maxBuffer: 32 * 1024 * 1024 },
            );
            const wallMs = performance.now() - t0;
            return { jobIndex, wallMs: round1(wallMs), texPasses: 1 };
          }),
        );
        const batchWallMs = performance.now() - batchStart;
        for (const spec of specs) verifyPdfContains(path.join(spec.cwd, 'build', `${jobName}.pdf`), spec.marker);
        results.push(summarize(`${project.engine}-direct`, n, batchWallMs, jobs));
        for (const { dir } of specs) fs.rmSync(dir, { recursive: true, force: true });
      }

      // Mode 4: Unthrottled direct 1-pass pdflatex + precompiled preamble (.fmt)
      if (fmtAvailable) {
        console.error(`[bench] N=${n} | pdflatex-fmt...`);
        const specs = Array.from({ length: n }, (_, i) => {
          const dir = path.join(tmpRoot, `fmt-n${n}-${i}`);
          const marker = `fmt${n}-${i}`;
          cloneDir(fmtBaseDir, dir);
          safeWriteInside(dir, editRel, injectProseEdit(baseEditContent, marker));
          return { dir, cwd: docDir ? path.join(dir, docDir) : dir, marker };
        });
        const batchStart = performance.now();
        const jobs = await allOrSettle(
          specs.map(async ({ cwd }, jobIndex): Promise<JobMetric> => {
            const t0 = performance.now();
            await execFileAsync(
              'pdflatex',
              [
                `-fmt=${fmtFileBase}`,
                '-output-directory=build',
                `-jobname=${jobName}`,
                '-synctex=1',
                '-interaction=nonstopmode',
                mainBase,
              ],
              { cwd, maxBuffer: 32 * 1024 * 1024 },
            );
            const wallMs = performance.now() - t0;
            return { jobIndex, wallMs: round1(wallMs), texPasses: 1 };
          }),
        );
        const batchWallMs = performance.now() - batchStart;
        for (const spec of specs) verifyPdfContains(path.join(spec.cwd, 'build', `${jobName}.pdf`), spec.marker);
        results.push(summarize('pdflatex-fmt', n, batchWallMs, jobs));
        for (const { dir } of specs) fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    const report = {
      timestamp: new Date().toISOString(),
      host: {
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model || 'unknown',
        papilotPoolSlots: slots,
      },
      paper: {
        path: paper,
        docDir,
        main: mainBase,
        editedFile: editRel,
        engine: project.engine,
      },
      baseline: {
        coldCleanBuildMs: round1(coldWallMs),
        coldCleanPasses: coldPasses,
        fmtAvailable,
        fmtDumpMs: round1(fmtDumpMs),
      },
      results,
    };

    if (jsonPath) {
      fs.mkdirSync(path.dirname(path.resolve(jsonPath)), { recursive: true });
      fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
    }

    console.log('\n=== Concurrent LaTeX Compilation Benchmark ===');
    console.log(`Host: ${report.host.cpus} CPUs (${report.host.cpuModel}), Papilot SLOTS=${slots}`);
    console.log(`Paper: ${path.basename(paper)} (${project.engine}, edited ${editRel})`);
    console.log(`Cold clean build: ${(coldWallMs / 1000).toFixed(2)}s (${coldPasses} passes) | Preamble .fmt dump: ${fmtAvailable ? `${(fmtDumpMs / 1000).toFixed(2)}s` : 'n/a'}\n`);
    const header = [
      'Mode'.padEnd(20),
      'N'.padStart(3),
      'Pass'.padStart(5),
      'Batch(s)'.padStart(9),
      'Throughput'.padStart(12),
      'P50(s)'.padStart(8),
      'Max(s)'.padStart(8),
      'TeX(s)'.padStart(8),
      'Queue(s)'.padStart(9),
      'EL-Lag'.padStart(8),
    ].join('  ');
    console.log(header);
    console.log('-'.repeat(header.length));
    for (const r of results) {
      console.log(
        [
          r.mode.padEnd(20),
          String(r.concurrency).padStart(3),
          (r.meanPasses !== undefined ? r.meanPasses.toFixed(1) : '-').padStart(5),
          (r.batchWallMs / 1000).toFixed(2).padStart(9),
          `${r.throughputPerMin.toFixed(1)}/min`.padStart(12),
          (r.p50Ms / 1000).toFixed(2).padStart(8),
          (r.maxMs / 1000).toFixed(2).padStart(8),
          (r.meanTexRunMs !== undefined ? (r.meanTexRunMs / 1000).toFixed(2) : '-').padStart(8),
          (r.meanQueueAndPrepMs !== undefined ? (r.meanQueueAndPrepMs / 1000).toFixed(2) : '-').padStart(9),
          (r.eventLoopMaxLagMs !== undefined ? `${Math.round(r.eventLoopMaxLagMs)}ms` : '-').padStart(8),
        ].join('  '),
      );
    }
  } finally {
    lag.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await main();
