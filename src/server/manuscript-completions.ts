import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';
import { realPath } from './real-path.ts';
import { safeProjectPath } from './repository-files.ts';
import type {
  SourceCompletionBibEntry,
  SourceCompletionContext,
  SourceCompletionLabel,
  SourceCompletionMacro,
} from '../shared.ts';

// Lightweight read-only project scanner for LaTeX and Typst source completions:
// collects bibliography entries (.bib and Hayagriva .yml/.yaml), \label entries,
// custom macros, figure paths, and .tex paths while respecting repository
// containment, symlink guards, and Git ignore rules.

const execute = promisify(execFile);
const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const SKIP_FOLDERS = new Set(['.git', 'node_modules', '.papilot', '__pycache__', '.venv', 'venv', '_minted']);
const FIGURE_EXT = /\.(?:pdf|png|jpe?g|svg|eps|webp)$/i;
const TEX_EXT = /\.tex$/i;
const MACRO_EXT = /\.(?:tex|sty)$/i;
const BIB_EXT = /\.bib$/i;
const YAML_EXT = /\.ya?ml$/i;

interface BibField { name: string; value: string; resolved: string }
interface BibEntry { key: string; type: string; fields: BibField[] }
interface BibParser {
  parseBib(text: string, file?: string): BibEntry[];
  parseHayagriva(text: string): BibEntry[];
  isHayagrivaText(text: string): boolean;
}

let bibParser: Promise<BibParser> | undefined;
function loadBibParser(): Promise<BibParser> {
  bibParser ??= import(pathToFileURL(path.join(ENGINE, 'src/core/bib-parse.ts')).href) as Promise<BibParser>;
  return bibParser;
}

/** Strips TeX line comments (`%...`) while keeping line count and offsets intact. */
export function stripTexComments(text: string): string {
  return text.replace(/(^|[^\\])((?:\\\\)*)%[^\r\n]*/g, (match, before: string, slashes: string) =>
    before + slashes + ' '.repeat(match.length - before.length - slashes.length));
}

/** Extracts `\label{...}` declarations with 1-based line numbers from TeX source. */
export function extractTexLabels(text: string, file: string): SourceCompletionLabel[] {
  const clean = stripTexComments(text);
  const labels: SourceCompletionLabel[] = [];
  const seen = new Set<string>();
  const lines = clean.split(/\r?\n/);
  const pattern = /\\label\s*\{([^{}\r\n]+)\}/g;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    pattern.lastIndex = 0;
    for (let match; (match = pattern.exec(line)); ) {
      const label = match[1].trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      labels.push({ label, file, line: index + 1 });
    }
  }
  return labels;
}

/** Extracts custom macro definitions (`\newcommand`, `\renewcommand`, `\providecommand`,
 *  `\DeclareMathOperator`, `\def`) from TeX/sty source, skipping internal `@` macros. */
export function extractTexMacros(text: string): SourceCompletionMacro[] {
  const clean = stripTexComments(text);
  const macros: SourceCompletionMacro[] = [];
  const seen = new Set<string>();
  const add = (name: string, args?: number) => {
    if (!name || name.includes('@') || seen.has(name)) return;
    seen.add(name);
    macros.push(args && args > 0 ? { name, args } : { name });
  };

  const newcommand = /\\(?:re|provide)?newcommand\*?\s*(?:\{\s*(\\[A-Za-z@]+)\s*\}|(\\[A-Za-z@]+))\s*(?:\[\s*(\d+)\s*\])?/g;
  for (let match; (match = newcommand.exec(clean)); ) {
    const name = match[1] || match[2];
    const args = match[3] ? Number.parseInt(match[3], 10) : 0;
    add(name, Number.isFinite(args) ? args : 0);
  }

  const mathOp = /\\DeclareMathOperator\*?\s*\{\s*(\\[A-Za-z@]+)\s*\}/g;
  for (let match; (match = mathOp.exec(clean)); ) {
    add(match[1], 0);
  }

  const defPattern = /\\(?:[gex])?def\s*(\\[A-Za-z@]+)\s*((?:#\d)*)/g;
  for (let match; (match = defPattern.exec(clean)); ) {
    const params = match[2] ? match[2].match(/#\d/g)?.length ?? 0 : 0;
    add(match[1], params);
  }

  return macros;
}

function cleanBibValue(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
  return cleaned || undefined;
}

function formatBibAuthor(raw: string | undefined): string | undefined {
  const cleaned = cleanBibValue(raw);
  if (!cleaned) return undefined;
  const authors = cleaned.split(/\s+and\s+/i).map(part => part.trim()).filter(Boolean);
  if (!authors.length) return undefined;
  const surname = (name: string) => {
    const comma = name.indexOf(',');
    if (comma >= 0) return name.slice(0, comma).trim() || name;
    const words = name.split(/\s+/).filter(Boolean);
    return words[words.length - 1] || name;
  };
  if (authors.length === 1) return surname(authors[0]);
  if (authors.length === 2) return `${surname(authors[0])} & ${surname(authors[1])}`;
  return `${surname(authors[0])} et al.`;
}

function extractBibYear(fields: Map<string, string>): string | undefined {
  const raw = fields.get('year') ?? fields.get('date');
  if (!raw) return undefined;
  const match = /\b(\d{4})\b/.exec(raw);
  return match ? match[1] : cleanBibValue(raw);
}

function toBibEntries(entries: BibEntry[]): SourceCompletionBibEntry[] {
  const result: SourceCompletionBibEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = entry.key.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const fields = new Map(entry.fields.map(field => [field.name.toLowerCase(), field.resolved || field.value]));
    const title = cleanBibValue(fields.get('title'));
    const author = formatBibAuthor(fields.get('author') ?? fields.get('editor'));
    const year = extractBibYear(fields);
    result.push({
      key,
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      ...(year ? { year } : {}),
    });
  }
  return result;
}

type CachedFile = {
  stamp: string;
  labels?: SourceCompletionLabel[];
  macros?: SourceCompletionMacro[];
  bib?: SourceCompletionBibEntry[];
};
const fileCache = new Map<string, CachedFile>();
const MAX_CACHE_ENTRIES = 2000;

function remember(key: string, entry: CachedFile) {
  fileCache.set(key, entry);
  if (fileCache.size > MAX_CACHE_ENTRIES) {
    const oldest = fileCache.keys().next().value;
    if (oldest !== undefined) fileCache.delete(oldest);
  }
}

async function listSafeFiles(root: string): Promise<string[]> {
  let listed: string[];
  try {
    const { stdout } = await execute('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
    });
    listed = [...new Set(stdout.split('\0').filter(Boolean))].sort();
  } catch {
    listed = await walkFiles(root);
  }
  return listed;
}

async function walkFiles(root: string): Promise<string[]> {
  const realRoot = realPath(root);
  const found: string[] = [];
  const walk = async (dir: string, rel: string, depth: number) => {
    if (depth > 20 || found.length > 10_000) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (SKIP_FOLDERS.has(lower) || entry.isSymbolicLink()) continue;
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, nextRel, depth + 1);
      else if (entry.isFile()) found.push(nextRel);
    }
  };
  await walk(realRoot, '', 0);
  return found.sort();
}

async function readTextIfSafe(abs: string, size: number): Promise<string | null> {
  if (size > MAX_SCAN_BYTES) return null;
  let data: Buffer;
  try { data = await fs.promises.readFile(abs); } catch { return null; }
  if (data.includes(0)) return null;
  return data.toString('utf8');
}

/** Collects project-scoped LaTeX/Typst completion context from `root`. */
export async function sourceCompletions(root: string): Promise<SourceCompletionContext> {
  const candidates = await listSafeFiles(root);
  const figures: string[] = [];
  const texFiles: string[] = [];
  const bibliography: SourceCompletionBibEntry[] = [];
  const labels: SourceCompletionLabel[] = [];
  const macros: SourceCompletionMacro[] = [];
  const seenBib = new Set<string>();
  const seenLabel = new Set<string>();
  const seenMacro = new Set<string>();

  interface Target { rel: string; abs: string; stat: fs.Stats }
  const scanTargets: Target[] = [];

  for (let start = 0; start < candidates.length; start += 64) {
    const batch = candidates.slice(start, start + 64);
    const resolved = await Promise.all(batch.map(async rel => {
      const isFig = FIGURE_EXT.test(rel);
      const isTex = TEX_EXT.test(rel);
      const isMacro = MACRO_EXT.test(rel);
      const isBib = BIB_EXT.test(rel);
      const isYaml = YAML_EXT.test(rel);
      if (!isFig && !isTex && !isMacro && !isBib && !isYaml) return null;
      let safe: { abs: string; rel: string };
      try { safe = safeProjectPath(root, rel); } catch { return null; }
      const stat = await fs.promises.stat(safe.abs).catch(() => undefined);
      if (!stat?.isFile()) return null;
      return { rel: safe.rel, abs: safe.abs, stat, isFig, isTex, needsRead: isMacro || isBib || isYaml };
    }));
    for (const item of resolved) {
      if (!item) continue;
      if (item.isFig) figures.push(item.rel);
      if (item.isTex) texFiles.push(item.rel);
      if (item.needsRead) scanTargets.push({ rel: item.rel, abs: item.abs, stat: item.stat });
    }
  }

  let parser: BibParser | undefined;
  const needBibParser = scanTargets.some(target => BIB_EXT.test(target.rel) || YAML_EXT.test(target.rel));
  if (needBibParser) {
    try { parser = await loadBibParser(); } catch { parser = undefined; }
  }

  for (let start = 0; start < scanTargets.length; start += 32) {
    const batch = scanTargets.slice(start, start + 32);
    const scanned = await Promise.all(batch.map(async target => {
      const cacheKey = `${root}\0${target.rel}`;
      const stamp = `${target.stat.mtimeMs}:${target.stat.size}`;
      const cached = fileCache.get(cacheKey);
      if (cached?.stamp === stamp) return { target, cached };
      const text = await readTextIfSafe(target.abs, target.stat.size);
      const next: CachedFile = { stamp };
      if (text !== null) {
        if (TEX_EXT.test(target.rel)) {
          next.labels = extractTexLabels(text, target.rel);
          next.macros = extractTexMacros(text);
        } else if (MACRO_EXT.test(target.rel)) {
          next.macros = extractTexMacros(text);
        } else if (BIB_EXT.test(target.rel) && parser) {
          next.bib = toBibEntries(parser.parseBib(text, target.rel));
        } else if (YAML_EXT.test(target.rel) && parser && parser.isHayagrivaText(text)) {
          next.bib = toBibEntries(parser.parseHayagriva(text));
        }
      }
      remember(cacheKey, next);
      return { target, cached: next };
    }));

    for (const { cached } of scanned) {
      if (cached.bib) {
        for (const entry of cached.bib) {
          if (seenBib.has(entry.key)) continue;
          seenBib.add(entry.key);
          bibliography.push(entry);
        }
      }
      if (cached.labels) {
        for (const item of cached.labels) {
          if (seenLabel.has(item.label)) continue;
          seenLabel.add(item.label);
          labels.push(item);
        }
      }
      if (cached.macros) {
        for (const item of cached.macros) {
          if (seenMacro.has(item.name)) continue;
          seenMacro.add(item.name);
          macros.push(item);
        }
      }
    }
  }

  return { bibliography, labels, macros, figures, texFiles };
}
