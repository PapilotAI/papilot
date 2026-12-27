import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import { execCommand, findExecutable } from '../../bin/agent-paths.mjs';
import type { HtmlReadingState } from '../shared.ts';
import { DATA } from './paths.ts';
import { documentFormat } from './paper-format.ts';
import { parse, serialize, type DefaultTreeAdapterMap } from 'parse5';
import { annotateHtmlAnchors, buildHtmlSourceIndex, sourceHasBodyText, sourceSectionTitles, type HtmlSourceIndex } from './html-anchors.ts';

// HTML reading mode: the LaTeX manuscript converted to HTML+MathML by
// latexml-oxide, so a phone can read it as flowing text instead of PDF
// pages. Conversion is asynchronous and cached by a fingerprint of the
// sources; the state route starts it when needed and reports progress,
// while the content and asset routes serve one finished conversion by key.

const TIMEOUT_MS = 600_000;
// A failed conversion is not retried on every poll; after this long the
// next state request tries again, so a transient failure (or a converter
// installed meanwhile) recovers without a source edit.
const FAILURE_RETRY_MS = 60_000;
// Finished conversions kept per document, newest first. The reader may
// still be showing an older one while a newer source converts.
const KEEP_BUILDS = 4;
// Text sources are hashed by content; everything else the converter might
// read (figures, data) is hashed by name, size and mtime. Hashing every
// binary on each poll would cost more than it saves, and a same-size,
// same-mtime swap of a figure is the accepted blind spot.
const CONTENT_EXTENSIONS = new Set(['.tex', '.bib', '.sty', '.cls', '.bst', '.bbl']);
// Figures are often generated and Git-ignored, yet the converter reads and
// copies them like any tracked one.
const FIGURE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.pdf', '.eps', '.ps', '.svg', '.gif', '.webp', '.bmp', '.tif', '.tiff']);
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const BUILD_ARTIFACT = /\.(?:aux|log|out|toc|lof|lot|fls|fdb_latexmk|synctex\.gz)$/i;
const KEY_PATTERN = /^[a-f0-9]{32}$/;
const ASSET_MIME: Record<string, string> = {
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
};

export interface Converter { command: string; args?: string[] }
type Resolved = { converter: Converter } | { error: string };

/** Finds latexml-oxide: PAPILOT_LATEXML_OXIDE first, then the converter
 *  bundled with Papilot Desktop (PAPILOT_BUNDLED_LATEXML_OXIDE_PATH, set by
 *  the desktop shell), then PATH. A configured path that does not resolve is
 *  reported, not silently replaced; a bundled path that is missing or not
 *  executable (for example a Windows binary seen from WSL) falls through to
 *  PATH instead of failing. */
export function resolveConverter(env: NodeJS.ProcessEnv = process.env): Resolved {
  const configured = env.PAPILOT_LATEXML_OXIDE?.trim();
  if (configured) {
    const found = findExecutable(configured, env);
    if (found) return { converter: { command: found } };
    return { error: `PAPILOT_LATEXML_OXIDE is set to "${configured}", which is not an executable file. Point it at the latexml-oxide binary, or unset it to use the bundled converter or search PATH.` };
  }
  const bundled = env.PAPILOT_BUNDLED_LATEXML_OXIDE_PATH?.trim();
  if (bundled) {
    const found = findExecutable(bundled, env);
    if (found) return { converter: { command: found } };
  }
  // On Windows the .exe names come first: searching the bare name appends
  // PATHEXT, which finds the same file under an upper-case extension.
  const names = process.platform === 'win32'
    ? ['latexml_oxide.exe', 'latexml-oxide.exe', 'latexml_oxide', 'latexml-oxide']
    : ['latexml_oxide', 'latexml-oxide', 'latexml_oxide.exe', 'latexml-oxide.exe'];
  for (const name of names) {
    const found = findExecutable(name, env);
    if (found) return { converter: { command: found } };
  }
  return { error: 'HTML reading needs the latexml-oxide converter, which was not found. Papilot Desktop bundles it on supported platforms; otherwise install latexml-oxide so `latexml_oxide` is on PATH, or set PAPILOT_LATEXML_OXIDE to its full path, then reopen the paper.' };
}

/** Whether an ignored figure-like file is something other than a figure:
 *  a dependency or tool directory, or the compiled paper itself, which a
 *  PDF build rewrites without changing anything the converter reads. */
function ignoredNoise(file: string, known: Set<string>, document?: string): boolean {
  const parts = file.split('/');
  if (parts.slice(0, -1).some(part => part.startsWith('.') || SKIP_DIRS.has(part))) return true;
  if (!/\.pdf$/i.test(file)) return false;
  if (/-eps-converted-to\.pdf$/i.test(file)) return true;
  const stem = file.slice(0, -4), name = parts[parts.length - 1].slice(0, -4);
  // main.pdf beside main.tex, or the converted document's PDF in an output directory.
  return known.has(`${stem}.tex`) || (document !== undefined && name === path.posix.basename(document).replace(/\.tex$/i, ''));
}

/** The files that can change the conversion: tracked files plus untracked
 *  ones Git does not ignore, so a new chapter or figure counts before it is
 *  committed. Falls back to walking the tree outside a Git repository. */
async function sourceFiles(root: string, document?: string): Promise<string[]> {
  try {
    const out = await execCommand('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { timeout: 30_000 });
    const files = out.split('\0').filter(Boolean);
    if (files.length) {
      // Ignored files are usually build output, but a generated .bbl, a
      // script-written table .tex or a plotted figure is a real conversion
      // input: include ignored text sources and figures so changing one
      // still refreshes the HTML.
      try {
        const ignored = await execCommand('git', ['-C', root, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { timeout: 30_000 });
        const known = new Set(files);
        for (const file of ignored.split('\0').filter(Boolean)) {
          const extension = path.extname(file).toLowerCase();
          if (CONTENT_EXTENSIONS.has(extension) || (FIGURE_EXTENSIONS.has(extension) && !ignoredNoise(file, known, document))) files.push(file);
        }
      } catch { /* the tracked set alone still fingerprints */ }
      // Build artifacts never feed the conversion; the converter's own
      // .latexml.log lands beside the source, and fingerprinting it would
      // retrigger conversion forever.
      return [...new Set(files)].filter(file => !BUILD_ARTIFACT.test(file)).sort();
    }
  } catch { /* not a Git repository, or no git: walk instead */ }
  const files: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), `${prefix}${entry.name}/`); }
      else if (entry.isFile() && !/\.(?:aux|log|out|toc|lof|lot|fls|fdb_latexmk|synctex\.gz)$/i.test(entry.name)) files.push(`${prefix}${entry.name}`);
    }
  };
  walk(root, '');
  return files.sort();
}

/** A fingerprint of everything the conversion reads. Stable while the
 *  sources are untouched; any content edit to a text source, and any
 *  add/remove/resize/retime of another file, changes it. */
export async function sourceFingerprint(root: string, document: string): Promise<string> {
  const hash = createHash('sha256');
  // The version also retires conversions an older completeness check let through.
  hash.update(`html-reading-v10\0document\0${document}\0`);
  for (const file of await sourceFiles(root, document)) {
    const absolute = path.join(root, file);
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(absolute); } catch { continue; }
    if (!stat.isFile()) continue;
    hash.update(`file\0${file}\0`);
    if (CONTENT_EXTENSIONS.has(path.extname(file).toLowerCase())) {
      hash.update(await fs.promises.readFile(absolute).catch(() => Buffer.alloc(0)));
    } else {
      hash.update(`${stat.size}\0${Math.trunc(stat.mtimeMs)}`);
    }
    hash.update('\0');
  }
  // 128 bits is plenty to name one paper's conversions in a URL.
  return hash.digest('hex').slice(0, 32);
}

/** Every source file's size and modification time. The converter reads the
 *  live paper, so a conversion is only known to be of one source revision
 *  when this is the same before and after it: an edit that was undone again
 *  restores the fingerprint but not the modification times. */
async function sourceStamp(root: string, document: string): Promise<string> {
  const hash = createHash('sha256');
  for (const file of await sourceFiles(root, document)) {
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(path.join(root, file)); } catch { continue; }
    if (stat.isFile()) hash.update(`${file}\0${stat.size}\0${stat.mtimeMs}\0`);
  }
  return hash.digest('hex');
}

/** The sources changed while they were being converted, so the result is
 *  of no single revision: neither a build nor a failure of the requested one. */
class Superseded extends Error {}

const DANGEROUS_URL = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i;
const ABSOLUTE_URL = /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/i;

/** Rewrites one relative reference to the asset route; anything absolute,
 *  a fragment, or a script URL is left for the caller to neutralize. */
function rewriteReference(value: string, assetUrl: (relpath: string) => string): string {
  const trimmed = value.trim();
  if (!trimmed || ABSOLUTE_URL.test(trimmed) || DANGEROUS_URL.test(trimmed)) return value;
  const [target, fragment] = trimmed.split('#', 2);
  const relpath = target.split('?', 1)[0];
  if (!relpath) return value;
  let decoded = relpath;
  try { decoded = decodeURIComponent(relpath); } catch { /* keep as written */ }
  const safeFragment = fragment?.replace(/["<>\s]/g, char => encodeURIComponent(char));
  return assetUrl(decoded.replace(/^\.\//, '')) + (safeFragment ? `#${safeFragment}` : '');
}

/** Makes converted HTML safe to serve from Papilot's own origin and points
 *  its relative css/image references at the asset route. The converter's
 *  output is derived from the author's sources, which may include raw HTML
 *  or links the author did not write, so scripts, event handlers and
 *  script URLs never reach the reader. */
const REMOVED_ELEMENTS = new Set(['script', 'iframe', 'object', 'embed', 'base', 'form', 'button', 'input', 'isindex', 'select', 'textarea']);
const URL_ATTRIBUTES = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster']);

// When the converter raw-loads a local ctex (pdftex engine + inputenc),
// stored arguments such as \abstracttitle{摘要} come back as UTF-8 bytes
// decoded as Latin-1 ("æè¦"), while body text converts cleanly. Repair
// that one shape in text nodes: a run of Latin-1 characters that is valid
// UTF-8 for CJK text. Anything else (real Latin-1 prose included) is left
// exactly as written.
const MOJIBAKE_RUN = /(?:[\u00c2-\u00df][\u0080-\u00bf]|[\u00e0-\u00ef][\u0080-\u00bf]{2}|[\u00f0-\u00f4][\u0080-\u00bf]{3})+/g;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/;

export function repairMojibake(text: string): string {
  return text.replace(MOJIBAKE_RUN, run => {
    const bytes = Buffer.from([...run].map(char => char.charCodeAt(0)));
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return CJK.test(decoded) ? decoded : run;
    } catch { return run; }
  });
}

const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
// A title that typesets as written, folded; empty when TeX may change it.
const plainLabel = (title: string) => /[\\${}~^_&%#]/.test(title) ? '' : fold(title);
// What a converter may put before a title when it does not tag the number.
const NUMBER_PREFIX = /^(?:appendix|section)?(?:\d+|[ivxlcdm]+|[a-z])?$/;
// Title-block and page furniture: text from command arguments (\author,
// \date, \keywords) or from the converter itself, never the body's prose.
const FRONT_MATTER = /\bltx_(?:authors|creator|dates|subtitle|keywords|classification|page_header|page_footer|page_logo)\b/;

/** Why converted HTML is not the whole manuscript, or null when it is: a
 *  body section per source heading, each plainly titled heading as often
 *  as the source has it, and something to read when the source has prose. */
function conversionGap(html: string, titles: string[], prose: boolean): string | null {
  const document = sanitizedDocument(html, value => value);
  type Node = DefaultTreeAdapterMap['node'];
  const visible = (node: Node) => !('tagName' in node) || (
    !['head', 'style', 'template', 'nav', 'noscript'].includes(node.tagName)
    && !node.attrs.some(attr => attr.name === 'hidden' || (attr.name === 'style'
      && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attr.value))));
  const heading = (node: Node) => 'tagName' in node && /^h[1-6]$/.test(node.tagName);
  const content = (skip: (node: Node) => boolean) => function has(node: Node): boolean {
    if (!visible(node) || heading(node) || skip(node)) return false;
    if ('value' in node) return Boolean(node.value.trim());
    if ('tagName' in node && node.tagName === 'img') return node.attrs.some(a => a.name === 'src' && a.value !== '#');
    return 'childNodes' in node && node.childNodes.some(has);
  };
  const body = content(() => false);
  // Authors, dates, keywords and the page footer survive a conversion that
  // dropped everything else, so they are not the source's prose.
  const ownText = content(node => 'tagName' in node
    && (node.tagName === 'footer' || node.attrs.some(a => a.name === 'class' && FRONT_MATTER.test(a.value))));
  // A heading's words, without the number the converter tagged.
  const text = (node: Node): string => 'value' in node ? node.value
    : 'tagName' in node && node.attrs.some(a => a.name === 'class' && /\bltx_tag\b/.test(a.value)) ? ''
    : 'childNodes' in node ? node.childNodes.map(text).join('') : '';
  const firstHeading = (node: Node): Node | undefined => {
    if (!visible(node)) return undefined;
    if (heading(node)) return node;
    if ('childNodes' in node) for (const child of node.childNodes) { const found = firstHeading(child); if (found) return found; }
    return undefined;
  };
  const labels = titles.map(plainLabel);
  const written = new Map<string, number>();
  for (const label of labels) if (label) written.set(label, (written.get(label) ?? 0) + 1);
  // An exact title takes precedence over interpreting its first word as
  // a number or appendix letter, with or without LaTeXML section wrappers.
  const matchingLabels = (title: string) => written.has(title) ? [title]
    : [...written.keys()].filter(label => title.endsWith(label) && NUMBER_PREFIX.test(title.slice(0, title.length - label.length)));
  const sections: string[] = [];
  let plain = 0, structured = false;
  const visit = (node: Node) => {
    if (!visible(node) || !('childNodes' in node)) return;
    if ('tagName' in node && node.attrs.some(a => a.name === 'class' && /\bltx_(section|appendix)\b/.test(a.value))) {
      structured = true;
      const title = firstHeading(node);
      if (body(node)) sections.push(title ? fold(text(title)) : '');
      return;
    }
    // Plain HTML has no section wrappers. Require the next source heading and body content before another heading.
    let pending = false;
    for (const child of node.childNodes) {
      if (!visible(child)) continue;
      if (heading(child)) pending = plain < titles.length && (!labels[plain] || matchingLabels(fold(text(child))).includes(labels[plain]!));
      else if (pending && body(child)) { plain++; pending = false; }
      visit(child);
    }
  };
  visit(document);
  const found = structured ? sections.length : plain;
  if (found < titles.length) return `${found} of ${titles.length} sections`;
  // Section wrappers alone can be the same section twice with another
  // missing. Titles are compared once the converter is seen to print them as
  // written; a title TeX may change can stand for any heading.
  // Each heading counts for one source title: its own words when a source
  // title is exactly that ("A Model" is not "Model" under appendix A),
  // otherwise one title it ends with after an untagged number.
  const shown = new Map<string, number>();
  const count = (label: string) => shown.set(label, (shown.get(label) ?? 0) + 1);
  const owed = (label: string) => written.get(label)! - (shown.get(label) ?? 0);
  const numbered: string[][] = [];
  for (const title of sections) {
    const fits = matchingLabels(title);
    if (fits.length === 1) count(fits[0]!);
    else if (fits.length) numbered.push(fits);
  }
  // Headings with the fewest readings choose first; each takes the title
  // still owed the most, the longest on a tie.
  for (const fits of numbered.sort((a, b) => a.length - b.length))
    count(fits.reduce((best, label) => owed(label) > owed(best) || (owed(label) === owed(best) && label.length > best.length) ? label : best));
  if (structured && shown.size) {
    const changeable = labels.filter(label => !label).length;
    const missing = labels.findIndex(label => label && owed(label) > 0), repeated = labels.findIndex(label => label && -owed(label) > changeable);
    if (missing >= 0) return `section "${titles[missing]}" is missing`;
    if (repeated >= 0) return `section "${titles[repeated]}" is repeated`;
  }
  return prose && !ownText(document) ? 'nothing to read in the body' : null;
}

export function sanitizeHtml(html: string, assetUrl: (relpath: string) => string, anchors?: HtmlSourceIndex): string {
  const document = sanitizedDocument(html, assetUrl);
  if (anchors) annotateHtmlAnchors(document, anchors);
  return serialize(document);
}

function sanitizedDocument(html: string, assetUrl: (relpath: string) => string) {
  const document = parse(html);
  const visit = (node: DefaultTreeAdapterMap['node']) => {
    if (!('childNodes' in node)) return;
    node.childNodes = node.childNodes.filter(child => {
      if (!('tagName' in child)) return true;
      if (REMOVED_ELEMENTS.has(child.tagName)) return false;
      // Any http-equiv meta can refresh-navigate the frame; charset and
      // viewport metas stay.
      if (child.tagName === 'meta' && child.attrs.some(attr => attr.name === 'http-equiv')) return false;
      return true;
    });
    for (const child of node.childNodes) {
      if (child.nodeName === '#text' && 'value' in child) child.value = repairMojibake(child.value);
      if ('tagName' in child) {
        // Anchor attributes are Papilot's own, injected below from the
        // source; a converter emitting them must not spoof a location.
        child.attrs = child.attrs.filter(attr => !/^on/i.test(attr.name) && !/^data-papilot-/i.test(attr.name));
        for (const attr of child.attrs) {
          if (URL_ATTRIBUTES.has(attr.name)) {
            attr.value = DANGEROUS_URL.test(attr.value) ? '#' : rewriteReference(attr.value, assetUrl);
          } else if (attr.name === 'srcset') {
            attr.value = attr.value.split(',').map(part => {
              const [url, ...rest] = part.trim().split(/\s+/);
              if (!url || DANGEROUS_URL.test(url)) return part;
              return [rewriteReference(url, assetUrl), ...rest].join(' ');
            }).join(', ');
          } else if (attr.name === 'style') {
            attr.value = rewriteCssUrls(attr.value, assetUrl);
          }
        }
        if (child.tagName === 'style') {
          for (const text of child.childNodes)
            if ('value' in text) text.value = rewriteCssUrls(text.value, assetUrl);
        }
      }
      visit(child);
    }
  };
  visit(document);
  return document;
}

/** Points relative url(...) references in a stylesheet at the asset route,
 *  since the stylesheet itself is served from there. */
export function rewriteCssUrls(css: string, assetUrl: (relpath: string) => string): string {
  return css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi, (whole, dq?: string, sq?: string, bare?: string) => {
    const value = (dq ?? sq ?? bare ?? '').trim();
    if (DANGEROUS_URL.test(value)) return 'url("")';
    const rewritten = rewriteReference(value, assetUrl);
    return rewritten === value ? whole : `url("${rewritten}")`;
  });
}

/** Resolves `relpath` inside a finished conversion's directory, or null
 *  when it escapes, names the bookkeeping file, or is not a file. */
export function assetFile(buildDir: string, relpath: string): string | null {
  const cleaned = relpath.trim().split(/[?#]/, 1)[0];
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || cleaned.startsWith('\\\\') || /^[a-z][a-z\d+.-]*:/i.test(cleaned)) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(cleaned); } catch { return null; }
  if (!decoded || decoded.includes('\0') || path.isAbsolute(decoded) || /^[a-z]:[\\/]/i.test(decoded)) return null;
  const resolved = path.resolve(buildDir, decoded.replace(/\\/g, '/'));
  const inside = path.relative(buildDir, resolved);
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return null;
  if (inside.toLowerCase() === 'meta.json') return null;
  try {
    // A symlink inside the cache must not lead out of it.
    const real = fs.realpathSync(resolved), realBase = fs.realpathSync(buildDir);
    const realInside = path.relative(realBase, real);
    if (!realInside || realInside === '..' || realInside.startsWith(`..${path.sep}`) || path.isAbsolute(realInside)) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}

interface BuildMeta { key: string; projectId: string; document: string; builtAt: number }
interface Job { key: string; wanted?: string; done: Promise<void> }
interface Failure { key: string; error: string; at: number }

const logTail = (text: string) => text.trim().slice(-2000);

export class HtmlReading {
  private readonly cacheRoot: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly converterOverride?: Converter;
  private readonly jobs = new Map<string, Job>();
  private readonly failures = new Map<string, Failure>();

  constructor(options: { cacheRoot?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; converter?: Converter } = {}) {
    this.cacheRoot = options.cacheRoot ?? path.join(DATA, 'html-reading');
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.converterOverride = options.converter;
  }

  private projectDir(projectId: string) {
    // Project ids are not guaranteed path-safe; the hash names the folder
    // and meta.json inside each build records the id it belongs to.
    return path.join(this.cacheRoot, createHash('sha256').update(projectId).digest('hex').slice(0, 16));
  }

  private builds(projectId: string, document: string): BuildMeta[] {
    const dir = this.projectDir(projectId);
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const found: BuildMeta[] = [];
    for (const name of names) {
      if (!KEY_PATTERN.test(name)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, name, 'meta.json'), 'utf8')) as BuildMeta;
        if (meta.key === name && meta.projectId === projectId && meta.document === document && fs.existsSync(path.join(dir, name, 'index.html'))) found.push(meta);
      } catch { /* an interrupted or foreign entry is not a build */ }
    }
    return found.sort((a, b) => b.builtAt - a.builtAt);
  }

  /** The reading state for a paper, starting a conversion when the sources
   *  have no finished one. Never waits for the conversion itself. */
  async state(projectId: string, root: string, document: string | undefined, retry = false): Promise<HtmlReadingState> {
    if (!document) return { status: 'unsupported', error: 'This paper has no root document to convert to HTML.' };
    if (documentFormat(root, document) !== 'latex')
      return { status: 'unsupported', document, error: 'HTML reading is only available for LaTeX papers.' };
    if (!fs.existsSync(path.join(root, document)))
      return { status: 'failed', document, error: `The root document ${document} was not found in the paper.` };

    const key = await sourceFingerprint(root, document);
    const builds = this.builds(projectId, document);
    const current = builds.find(build => build.key === key);
    if (current) return { status: 'ready', key, builtAt: current.builtAt, document };
    const stale = builds[0];
    const staleState = stale ? { key: stale.key, builtAt: stale.builtAt, stale: true } : {};

    const resolved = this.converterOverride ? { converter: this.converterOverride } : resolveConverter(this.env);
    if ('error' in resolved) return { status: 'unavailable', document, error: resolved.error, ...staleState };

    const slot = `${projectId}\0${document}`;
    const running = this.jobs.get(slot);
    if (running) {
      // Sources changed under a running conversion: remember the newer
      // fingerprint so it converts next instead of waiting for a poll
      // after this one finishes.
      if (running.key !== key) running.wanted = key;
      return { status: 'building', document, ...staleState };
    }
    const failure = this.failures.get(slot);
    if (!retry && failure?.key === key && Date.now() - failure.at < FAILURE_RETRY_MS)
      return { status: 'failed', document, error: failure.error, ...staleState };

    this.start(slot, projectId, root, document, key, resolved.converter);
    return { status: 'building', document, ...staleState };
  }

  private start(slot: string, projectId: string, root: string, document: string, key: string, converter: Converter) {
    const job: Job = { key, done: Promise.resolve() };
    let superseded = false;
    job.done = this.convert(projectId, root, document, key, converter)
      .then(() => { if (this.failures.get(slot)?.key === key) this.failures.delete(slot); })
      .catch((error: Error) => {
        // A conversion of sources that changed underneath it says nothing
        // about this fingerprint: holding its failure would block the
        // retry that follows.
        if (error instanceof Superseded) superseded = true;
        else this.failures.set(slot, { key, error: error.message, at: Date.now() });
      })
      .finally(() => {
        if (this.jobs.get(slot) === job) this.jobs.delete(slot);
        // The sources moved on while converting; convert what is current
        // now rather than leaving the reader on a stale copy.
        if (superseded || (job.wanted && job.wanted !== key && !this.builds(projectId, document).some(build => build.key === job.wanted)))
          void this.state(projectId, root, document).catch(() => undefined);
      });
    this.jobs.set(slot, job);
  }

  private async convert(projectId: string, root: string, document: string, key: string, converter: Converter) {
    const dir = this.projectDir(projectId);
    const destination = path.join(dir, key);
    if (fs.existsSync(path.join(destination, 'index.html'))) {
      // A directory without a matching meta.json is not a finished build
      // (builds() would never list it); clear it and convert for real
      // instead of reporting building forever.
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(destination, 'meta.json'), 'utf8')) as BuildMeta;
        if (meta.key === key && meta.projectId === projectId && meta.document === document) return;
      } catch { /* fall through to reconversion */ }
      await fs.promises.rm(destination, { recursive: true, force: true });
    }
    await fs.promises.mkdir(dir, { recursive: true });
    const staging = path.join(dir, `.tmp-${key}-${randomUUID()}`);
    await fs.promises.mkdir(staging, { recursive: true });
    let published = false;
    try {
      // The stamp is taken first and the fingerprint checked after it, so an
      // unchanged stamp at the end means every source held this
      // fingerprint's content for the whole conversion.
      const stamp = await sourceStamp(root, document);
      const unchanged = async () => await sourceStamp(root, document) === stamp;
      if (await sourceFingerprint(root, document) !== key) throw new Superseded();
      try {
        await this.run(root, document, staging, converter);
      } catch (error) {
        // Half-edited sources can fail or truncate a conversion too.
        if (!await unchanged()) throw new Superseded();
        throw error;
      }
      if (!await unchanged()) throw new Superseded();
      const meta: BuildMeta = { key, projectId, document, builtAt: Date.now() };
      await fs.promises.writeFile(path.join(staging, 'meta.json'), JSON.stringify(meta));
      try { await fs.promises.rename(staging, destination); published = true; }
      catch {
        // Another conversion of the same fingerprint landed first.
        if (!fs.existsSync(path.join(destination, 'index.html'))) throw new Error('Storing the converted HTML failed.');
      }
    } finally {
      if (!published) await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
    this.prune(projectId, document);
  }

  /** Runs the converter into `staging` and checks the result is the whole
   *  manuscript; throws with the reader-facing reason otherwise. */
  private async run(root: string, document: string, staging: string, converter: Converter) {
    try {
      await execCommand(converter.command, [...(converter.args ?? []), `./${document}`, `--dest=${path.join(staging, 'index.html')}`, `--log=${devNull}`],
        { cwd: root, env: this.env, timeout: this.timeoutMs, killSignal: 'SIGTERM' });
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string; timedOut?: boolean };
      const log = logTail([failure.stderr, failure.stdout].filter(Boolean).join('\n'));
      if (failure.timedOut) throw new Error(`Converting to HTML timed out after ${Math.round(this.timeoutMs / 1000)} seconds.${log ? `\n${log}` : ''}`);
      throw new Error(`Converting to HTML failed.${log ? `\n${log}` : ` ${failure.message}`}`);
    }
    if (!fs.existsSync(path.join(staging, 'index.html'))) throw new Error('The converter finished without producing HTML.');
    const rawHtml = await fs.promises.readFile(path.join(staging, 'index.html'), 'utf8').catch(() => '');
    const titles = sourceSectionTitles(root, document);
    const gap = rawHtml.trim() ? conversionGap(rawHtml, titles, sourceHasBodyText(root, document)) : `0 of ${titles.length} sections`;
    if (gap) throw new Error(`HTML conversion is incomplete (${gap}). Open the PDF to read the full document.`);
  }

  private prune(projectId: string, document: string) {
    for (const old of this.builds(projectId, document).slice(KEEP_BUILDS))
      fs.rmSync(path.join(this.projectDir(projectId), old.key), { recursive: true, force: true });
  }

  private buildDir(projectId: string, key: string): string | null {
    if (!KEY_PATTERN.test(key)) return null;
    const dir = path.join(this.projectDir(projectId), key);
    return fs.existsSync(path.join(dir, 'index.html')) ? dir : null;
  }

  private assetUrl(projectId: string, key: string) {
    return (relpath: string) =>
      `/api/projects/${encodeURIComponent(projectId)}/manuscript/html/asset?key=${key}&path=${encodeURIComponent(relpath)}`;
  }

  /** One finished conversion as a servable document, or null. With the
   *  paper's root, block elements carry source anchors matched against the
   *  current sources; anchoring failure never blocks reading. */
  async content(projectId: string, key: string, root?: string): Promise<{ html: string; anchored: boolean; sources?: string } | null> {
    const dir = this.buildDir(projectId, key);
    if (!dir) return null;
    const html = await fs.promises.readFile(path.join(dir, 'index.html'), 'utf8').catch(() => null);
    if (html === null) return null;
    let anchors: HtmlSourceIndex | undefined, sources: string | undefined;
    if (root) {
      try {
        const meta = JSON.parse(await fs.promises.readFile(path.join(dir, 'meta.json'), 'utf8')) as BuildMeta;
        if (meta.key === key && meta.projectId === projectId && meta.document) {
          // The sources as they are now, which the anchors below are
          // matched against: the document names them, so a note made on
          // it can be refused once they have changed (see sourcesCurrent).
          sources = await sourceFingerprint(root, meta.document);
          anchors = buildHtmlSourceIndex(root, meta.document);
        }
      } catch { /* unanchored reading beats no reading, but say so */ }
    }
    const clean = sanitizeHtml(html, this.assetUrl(projectId, key), anchors);
    const anchored = clean.includes('data-papilot-file');
    return { html: anchored && sources ? clean.replace(/<html(?=[\s>])/, `<html data-papilot-sources="${sources}"`) : clean, anchored, ...(sources ? { sources } : {}) };
  }

  /** Whether the sources a served document named (the ones its source
   *  anchors were matched against) are still the ones on disk. Lines read
   *  from a document served before an edit may now hold other text. */
  async sourcesCurrent(projectId: string, key: string, root: string, sources: string): Promise<boolean> {
    const document = this.documentOf(projectId, key);
    return document !== undefined && await sourceFingerprint(root, document) === sources;
  }

  /** The root document one finished conversion was built from, when the
   *  key names a conversion of this paper. A note made in HTML reading
   *  carries the conversion key when no PDF build exists to name, and its
   *  document is still known from here. */
  documentOf(projectId: string, key: string): string | undefined {
    const dir = this.buildDir(projectId, key);
    if (!dir) return undefined;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as BuildMeta;
      return meta.key === key && meta.projectId === projectId ? meta.document : undefined;
    } catch { return undefined; }
  }

  /** One asset of a finished conversion, or null. Stylesheets have their
   *  relative references pointed back at this route. */
  async asset(projectId: string, key: string, relpath: string): Promise<{ body: Buffer; mime: string } | null> {
    const dir = this.buildDir(projectId, key);
    if (!dir) return null;
    const file = assetFile(dir, relpath);
    if (!file) return null;
    // latexml-oxide writes one HTML document, served sanitized by the
    // content route; never serve raw HTML (or the index) as an asset.
    if (/\.html?$/i.test(file)) return null;
    const mime = ASSET_MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    let body = await fs.promises.readFile(file).catch(() => null);
    if (body === null) return null;
    if (mime.startsWith('text/css')) body = Buffer.from(rewriteCssUrls(body.toString('utf8'), this.assetUrl(projectId, key)));
    return { body, mime };
  }
}
