import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import { DATA, ENGINE } from './paths.ts';
import { SynctexIndex } from '../../engine/src/render/synctex.ts';
import { bibliographyText } from './bibliography-text.ts';
import { stateDir } from './state.ts';
import { Library, type LibraryInput } from './library.ts';
import { keyProposal } from './library-bibliography.ts';
import { ReviewSnapshots } from './review-snapshot.ts';
import { CitationSuggestions, sentenceIds } from './citation-support.ts';
import type { LibraryWorkCite } from '../shared.ts';
import { CitationChecks, citingReport, recordCitation, type CitationRecord } from './citations.ts';
import type { BibliographyReport, CitationSuggestion, CitingSentence, LibraryCitationLocation, LibraryReport, ReferenceCheck } from '../shared.ts';

// The paper's bibliography as it is on disk: every entry, where it is cited,
// what is wrong with it without looking anything up, and, when asked, what
// Crossref, DBLP and arXiv know of it. The review engine does the reading
// and the checking; this is where Papilot asks it for a whole paper.

type Input = { id: string; type: string; fields: Record<string, string> };
export interface ProseSentence { file: string; line: number; section: string | null; sentence: string }
export interface ReferenceCheckerLike {
  lookup(inputs: Input[], start?: boolean, retry?: boolean): { checks: Record<string, ReferenceCheck>; pending: number };
  idle?: () => Promise<void>;
}
interface Confirmations { of(inputs: Input[]): Record<string, number>; set(input: Input, on: boolean): void }
interface Engine {
  bibliographyReport(doc: { read(file: string): string | null; main: string; outline: unknown[]; sourceDir?: string }): Omit<BibliographyReport, 'checks' | 'pending' | 'confirmed'>;
  citingSentences(doc: { read(file: string): string | null; main: string; outline: unknown[]; sourceDir?: string }): Omit<CitingSentence, 'id' | 'findings'>[];
  uncitedSentences(doc: { read(file: string): string | null; main: string; outline: unknown[]; sourceDir?: string }): ProseSentence[];
  buildOutline(read: (file: string) => string | null, main: string, sourceDir?: string): { nodes: unknown[] };
  loadProject(root: string): { main: string; source_dir: string; format: string };
  checkInputs(references: unknown): Input[];
  entryInputs(entries: unknown[]): Input[];
  ReferenceChecker: new (file: string) => ReferenceCheckerLike;
  Confirmations: new (file: string) => Confirmations;
  Repo: new (root: string) => { gitDir(): string; textAsync(args: string[]): Promise<string> };
}
let loading: Promise<Engine> | undefined;
export function engine(): Promise<Engine> {
  const load = (file: string) => import(pathToFileURL(path.join(ENGINE, file)).href);
  loading ??= Promise.all(['src/core/bib.ts', 'src/core/outline.ts', 'src/core/config.ts', 'src/core/verify.ts', 'src/core/git.ts'].map(load))
    .then(modules => Object.assign({}, ...modules) as Engine);
  return loading;
}
// One checker for Papilot's process, so that the panel and the review of
// uncommitted changes share their results and their file.
let shared: ReferenceCheckerLike | undefined;
export async function checker(file = path.join(DATA, 'references.json')) {
  if (shared) return shared;
  // Global library scans parse in a worker. Reading existing verification
  // results on the server need not load the outline and bibliography parsers.
  const { ReferenceChecker } = await import(pathToFileURL(path.join(ENGINE, 'src/core/verify.ts')).href) as Engine;
  return shared ??= new ReferenceChecker(file);
}
// Confirmations live beside the review engine's state in the repository, so
// a task's review, the uncommitted changes and this panel agree.
const gitDirs = new Map<string, Promise<string>>();
// The panel polls while a check runs; the Git directory is looked up once.
async function gitDir(root: string) {
  const { Repo } = await engine();
  let dir = gitDirs.get(root);
  if (!dir) {
    const found = new Repo(root).textAsync(['rev-parse', '--absolute-git-dir']).then(folder => fs.promises.realpath(folder));
    found.catch(() => gitDirs.delete(root));
    gitDirs.set(root, dir = found);
  }
  return dir;
}
export async function confirmations(root: string) {
  const { Confirmations } = await engine();
  return new Confirmations(path.join(await stateDir(await gitDir(root)), 'references-confirmed.json'));
}
/** What the quick model suggested citing for sentences that cite nothing. */
export async function citationSuggestions(root: string) {
  return new CitationSuggestions(path.join(await stateDir(await gitDir(root)), 'citation-suggestions.json'));
}
/** Re-read the manuscript inside the bibliography lock, even if an edit
 * preserved its file size and timestamp. The entry may already exist. */
export async function verifySuggestion(root: string, workId: string, expected: NonNullable<LibraryWorkCite['suggestion']>, store: Library) {
  const suggestions = await citationSuggestions(root);
  const { uncited } = await report(root, false, new Map());
  const record = expected && suggestions.all()[expected.id], item = record?.suggestion;
  const id = store.works.live(workId);
  if (!id || !item?.workId || record.dismissed || store.works.resolve(item.workId) !== id ||
      item.pdf !== expected.pdf || store.works.pdf(id)?.hash !== item.pdf ||
      !sentenceIds(uncited).some(sentence => sentence.id === expected.id)) {
    throw Object.assign(new Error('This suggestion no longer applies. Refresh the paper’s references.'), { statusCode: 409, code: 'STALE_SUGGESTION' });
  }
}
/** The suggestions that stand: their sentence is in the paper and still
 * cites nothing, they were not dismissed, and their work keeps the same PDF. */
export async function currentSuggestions(root: string, uncited: ProseSentence[], pdfOf: (key: string) => string | null, store: Library, entries: LibraryInput[]): Promise<CitationSuggestion[]> {
  const stored = (await citationSuggestions(root)).all();
  const propose = keyProposal(new Map(entries.map(input => [input.key, input.id])));
  return sentenceIds(uncited).flatMap(({ id, ...sentence }) => {
    const record = stored[id];
    if (!record?.suggestion || record.dismissed) return [];
    const item = { id, ...sentence, ...record.suggestion };
    if (!item.workId) return pdfOf(item.key) === item.pdf ? [item] : [];
    const canonical = store.works.resolve(item.workId);
    const work = canonical && store.search.current(canonical, item.pdf);
    if (!work) return [];
    const cited = entries.find(entry => store.works.match(entry) === work.id);
    return [{ ...item, key: cited?.key ?? propose(work), workId: cited ? undefined : work.id }];
  });
}
/** What agents found of the paper's citations, beside its confirmations. */
export async function citationChecks(root: string) {
  return new CitationChecks(path.join(await stateDir(await gitDir(root)), 'citation-checks.json'));
}

// A file of the paper, read only from inside its folder. Each file read is
// noted with its size and time, so a later report can tell nothing changed.
function reader(root: string, seen: Map<string, string>, digests?: Map<string, string | null>) {
  const base = fs.realpathSync(root);
  // A report asks for the same file more than once. Keep its first result,
  // including absence, so the entries, stamp and digest describe one read.
  const files = new Map<string, string | null>();
  return (file: string) => {
    const cached = files.get(file);
    if (cached !== undefined) return cached;
    files.set(file, null);
    digests?.set(file, null);
    const target = path.resolve(base, file);
    if (target !== base && !target.startsWith(base + path.sep)) return null;
    try {
      const real = fs.realpathSync(target);
      if (real !== base && !real.startsWith(base + path.sep)) { seen.set(target, ''); return null; }
      const stat = fs.statSync(real);
      seen.set(target, stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : '');
      if (!stat.isFile()) return null;
      const bytes = fs.readFileSync(real);
      digests?.set(file, createHash('sha256').update(bytes).digest('hex'));
      const text = /\.(bib|ya?ml)$/i.test(file) ? bibliographyText(bytes) : bytes.toString('utf8');
      files.set(file, text);
      return text;
    } catch { seen.set(target, ''); return null; }
  };
}
const stamp = (target: string) => { try { const stat = fs.statSync(target); return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : ''; } catch { return ''; } };
// Parsing a long paper takes a few hundred milliseconds and the library polls
// while it works, so a paper is parsed again only when a file it read changed.
const reports = new Map<string, { main: string; sourceDir: string; preview?: string; seen: Map<string, string>; value: Promise<Awaited<ReturnType<typeof parse>>> }>();
async function report(root: string, bibliographyOnly = false, digests?: Map<string, string | null>, build?: CitationBuild) {
  const mods = await engine(), { main, source_dir: sourceDir } = mods.loadProject(root), kept = reports.get(root);
  if (!digests && kept && kept.preview === build?.key && kept.main === main && kept.sourceDir === sourceDir && [...kept.seen].every(([target, value]) => stamp(target) === value)) return kept.value;
  const seen = new Map<string, string>(), value = parse(mods, root, main, sourceDir, seen, bibliographyOnly, digests, build);
  reports.set(root, { main, sourceDir, preview: build?.key, seen, value });
  value.catch(() => { if (reports.get(root)?.value === value) reports.delete(root); });
  return value;
}
async function parse(mods: Engine, root: string, main: string, sourceDir: string, seen: Map<string, string>, bibliographyOnly: boolean, digests?: Map<string, string | null>, build?: CitationBuild) {
  const read = reader(root, seen, digests);
  const doc = { read, main, sourceDir, outline: bibliographyOnly ? [] : mods.buildOutline(read, main, sourceDir).nodes };
  const result = mods.bibliographyReport(doc);
  const locations = new Map<string, LibraryCitationLocation[]>();
  if (bibliographyOnly && result.entries.some(entry => entry.cited.length)) {
    let sentences: ReturnType<Engine['citingSentences']> = [];
    try {
      doc.outline = mods.buildOutline(read, main, sourceDir).nodes;
      sentences = mods.citingSentences(doc);
    } catch { /* An incomplete manuscript must not hide its bibliography. */ }
    // Only actual citations have a sentence. A bibliography entry or a
    // named \nocite alone must not look like a mention in the manuscript.
    for (const sentence of sentences) {
      for (const { key, line } of sentence.locations ?? []) {
        const places = locations.get(key) ?? [];
        places.push({ file: sentence.file, line, section: sentence.section });
        locations.set(key, places);
      }
    }
    if (build && build.main === main && build.sourceDir === sourceDir) {
      locatePages(build, root, seen, read, locations);
    }
  }
  return { result, inputs: mods.entryInputs(result.entries), locations, sentences: bibliographyOnly ? [] : mods.citingSentences(doc),
    uncited: bibliographyOnly ? [] : mods.uncitedSentences(doc) };
}

export interface CitationBuild { key: string; main: string; sourceDir: string; root: string; cwd?: string; pdf: string; pages: number }

// The library worker opens the source map once for the paper, even if
// hundreds of works share it. A source edit anywhere can shift later pages.
function locatePages(build: CitationBuild, root: string, seen: Map<string, string>, read: (file: string) => string | null, locations: Map<string, LibraryCitationLocation[]>) {
  let index: SynctexIndex | undefined;
  try {
    const base = fs.realpathSync(root), compiled = reader(build.root, new Map());
    const relative = (file: string) => path.posix.relative(build.sourceDir || '.', file);
    for (const target of [...seen.keys()]) {
      const file = path.relative(base, target).split(path.sep).join('/');
      const saved = read(file), built = compiled(relative(file));
      if (saved?.replace(/\r\n/g, '\n') !== built?.replace(/\r\n/g, '\n')) return;
    }
    index = new SynctexIndex(build.pdf, { root: build.root, cwd: build.cwd });
    const pages = new Map<string, number | undefined>();
    for (const places of locations.values()) for (const place of places) {
      const key = `${place.file}:${place.line}`;
      if (!pages.has(key)) {
        const input = path.join(build.root, relative(place.file));
        const hits = index.view(input, place.line);
        // SyncTeX may return the nearest printable line. Only trust a unique
        // page when a reverse lookup also identifies the exact source line.
        const page = hits[0]?.[0];
        const exact = page > 0 && page <= build.pages && hits.every(hit => hit[0] === page) &&
          hits.some(([, x, y]) => index!.edit(page, x, y).some(match =>
            match.line === place.line && path.relative(input, path.resolve(build.cwd ?? build.root, match.input)) === ''));
        pages.set(key, exact ? page : undefined);
      }
      const page = pages.get(key);
      if (page) place.page = page;
    }
  } catch { /* The source locations survive a missing or unreadable preview. */ }
  finally { index?.close(); }
}

export interface PaperBibliography { entries: LibraryInput[]; incomplete: boolean; locations?: Map<string, LibraryCitationLocation[]>; digests?: Map<string, string | null> }

// Deletion alone pays for a fresh parse and final byte comparison. Use
// the same root and symlink checks for both reads, including absent files.
export function bibliographyUnchanged(root: string, digests: Map<string, string | null>) {
  try {
    const actual = new Map<string, string | null>(), read = reader(root, new Map(), actual);
    for (const [file, expected] of digests) {
      read(file);
      if (actual.get(file) !== expected) return false;
    }
    return true;
  } catch { return false; }
}
/** Runs in the library worker. Only changed bibliographies cross the thread boundary. */
export async function changedBibliographies(roots: Set<string>, verify = false, builds?: Map<string, CitationBuild>) {
  const changed = new Map<string, PaperBibliography | null>();
  for (const root of reports.keys()) if (!roots.has(root)) reports.delete(root);
  for (const root of roots) {
    try {
      const previous = reports.get(root);
      const digests = verify ? new Map<string, string | null>() : undefined;
      const { inputs, result, locations } = await report(root, true, digests, builds?.get(root));
      if (previous === reports.get(root)) continue;
      const keys = new Map(result.entries.map(item => [item.id, item.key]));
      changed.set(root, {
        entries: inputs.map(input => ({ ...input, key: keys.get(input.id) ?? '' })), digests, locations,
        incomplete: Boolean(result.absent.length || result.entries.some(entry => entry.error)),
      });
    } catch {
      reports.delete(root);
      changed.set(root, { entries: [], incomplete: true });
    }
  }
  return changed;
}

export async function confirmEntry(root: string, id: string, on: boolean) {
  const { inputs } = await report(root), input = inputs.find(item => item.id === id);
  if (!input) throw Object.assign(new Error('This entry is no longer in the bibliography. Refresh the panel.'), { statusCode: 404 });
  (await confirmations(root)).set(input, on);
}

// One library for every paper, with its own PDF reader so that reading a
// long list of papers never holds up an AI review.
let sharedLibrary: { library: Library; snapshots: ReviewSnapshots } | undefined;
export function library(dir = path.join(DATA, 'library')) {
  if (!sharedLibrary) { const snapshots = new ReviewSnapshots(); sharedLibrary = { library: new Library(dir, { snapshots, localApi: fetch }), snapshots }; }
  return sharedLibrary.library;
}
export async function stopLibrary() {
  const stopping = sharedLibrary;
  sharedLibrary = undefined;
  await stopping?.library.search.stop();
  stopping?.library.stop();
  await stopping?.snapshots.stop();
}

export interface LibraryOptions { online: boolean; zotero: boolean; start?: boolean; entry?: string; retry?: boolean; poll?: boolean; checker?: ReferenceCheckerLike; projectId?: string }
/** The paper's entries with the online checks already made, which say
 * which work an entry without an identifier is. */
export async function libraryInputs(root: string, online: boolean, retry = false, entry?: string, onlyMissing?: Set<string>, referenceChecker?: ReferenceCheckerLike) {
  const { result, inputs, sentences, uncited } = await report(root);
  if (entry && !inputs.some(item => item.id === entry)) {
    throw Object.assign(new Error('This entry is no longer in the bibliography. Refresh the library.'), { statusCode: 404 });
  }
  const check = referenceChecker ?? await checker();
  if (online && entry) {
    const target = inputs.find(item => item.id === entry);
    if (target) check.lookup([target], true, retry);
  } else if (online && onlyMissing) {
    const subset = inputs.filter(item => onlyMissing.has(item.id));
    if (subset.length) check.lookup(subset, true, retry);
  }
  const looked = check.lookup(inputs, online && !entry && !onlyMissing, retry);
  const keys = new Map(result.entries.map(item => [item.id, item.key]));
  return { result, inputs, looked, check, sentences, uncited, entries: inputs.map(input => ({ ...input, key: keys.get(input.id) ?? '', check: looked.checks[input.id] })) as LibraryInput[] };
}

/** The paper's citing sentences with what agents found of each work they
 * cite, judged against the PDF the library has of it now. */
export async function citations(root: string, store = library()) {
  const checks = await citationChecks(root);
  const { sentences, entries, uncited } = await libraryInputs(root, false);
  const pdfOf = (key: string) => { const input = entries.find(entry => entry.key === key); return (input && store.pdfOf(input)?.hash) ?? null; };
  return { sentences: citingReport(sentences, checks.all(), pdfOf), entries, uncited, checks };
}
/** Forget what was found for a work a sentence cites, for the author who
 * judges it otherwise; returns the PDF it was found on. */
export async function forgetFinding(root: string, id: string, key: string, store = library()) {
  const { sentences, checks } = await citations(root, store);
  const sentence = sentences.find(item => item.id === id);
  if (!sentence) throw Object.assign(new Error('This sentence is no longer in the paper. Refresh the library.'), { statusCode: 404 });
  const previous = checks.get(sentence.sentence, key), pdf = previous?.pdf;
  if (previous?.author) throw Object.assign(new Error('Take back the author’s evidence first.'), { statusCode: 409 });
  checks.remove(sentence.sentence, key);
  // The PDF it was found on, so automatic checks leave the citation alone.
  return pdf ?? null;
}
/** Record what an agent found for a work one of the paper's sentences cites. */
export async function recordFinding(root: string, record: CitationRecord, store = library(), task?: string) {
  const { sentences, entries, checks } = await citations(root, store);
  return recordCitation(sentences, entries, store, checks, record, Date.now(), undefined, task);
}

/** The bibliography with every entry's PDF, starting online lookups only when
 * requested (start defaults to online). */
export async function libraryReport(root: string, options: LibraryOptions, store = library()): Promise<LibraryReport> {
  const start = options.start ?? options.online;
  const startOnline = Boolean(options.online && start);
  let onlyMissing: Set<string> | undefined;
  if (startOnline && !options.entry) {
    const initial = await libraryInputs(root, false, false, undefined, undefined, options.checker);
    onlyMissing = new Set(initial.entries.filter(item => !store.pdfOf(item)).map(item => item.id));
  }
  const { result, inputs, looked, check, entries, sentences, uncited } = await libraryInputs(root, startOnline, options.retry, options.entry, onlyMissing, options.checker);
  let checkedPromise: Promise<Record<string, ReferenceCheck>> | null = null;
  const waitForCheck = startOnline && check.idle
    ? () => (checkedPromise ??= check.idle!().then(() => check.lookup(inputs, false, false).checks))
    : undefined;
  if (options.zotero && !options.poll && entries.length) await store.refreshLocalZotero();
  const ids: string[] = [], before = store.works.identityRevision;
  for (let i = 0; i < entries.length; i += 100) {
    if (i) await setImmediate();
    ids.push(...store.works.ingest(entries.slice(i, i + 100), { kind: 'bibliography', projectId: options.projectId }));
  }
  if (entries.length > 100 && before !== store.works.identityRevision) {
    await store.works.reconsiderTitles(entries, ids, options.projectId);
  }
  const aliases = store.works.aliases();
  const workIds = new Map(entries.map(({ id }, i) => [id, aliases.get(ids[i]) ?? ids[i]]));
  const status = store.status(entries, { ...options, start, scope: path.resolve(root), waitForCheck, workIds });
  const found = { ...status, entries: Object.fromEntries(entries.map(({ id }) =>
    [id, { ...status.entries[id], workId: workIds.get(id)! }])) };
  const pdfOf = (key: string) => { const entry = result.entries.find(item => item.key === key); return (entry && found.entries[entry.id]?.pdf?.hash) ?? null; };
  return { ...result, ...looked, confirmed: (await confirmations(root)).of(inputs), library: found, citations: citingReport(sentences, (await citationChecks(root)).all(), pdfOf),
    suggestions: await currentSuggestions(root, uncited, pdfOf, store, entries), uncited: uncited.length && store.search.hasPdf() ? uncited.length : 0 };
}
